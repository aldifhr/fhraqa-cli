import { isAbsolute, relative, resolve, sep } from "node:path";
import type { FhraqaConfig } from "@fhraqa/config";
import YAML from "yaml";
import { z } from "zod";
import type { ActionStep, AssertionStep, TestScenario, TestStep } from "../ai/types.js";
import { listFiles, readText } from "../utils/fs.js";
import type {
  DefinitionAssertion,
  DefinitionIssue,
  DefinitionParser,
  DefinitionParseResult,
  DefinitionSource,
  DefinitionStep,
  ElementSpec,
  TestDefinition,
} from "./types.js";

const scalarValue = z.union([z.string(), z.number(), z.boolean()]);
const envReference = /\$\{([A-Z0-9_]+)\}/g;

export const elementSpecSchema = z.object({
  role: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  label: z.string().optional(),
  css: z.string().optional(),
  xpath: z.string().optional(),
  placeholder: z.string().optional(),
});

export const definitionStepSchema = z.object({
  action: z.string().default(""),
  instruction: z.string().optional(),
  description: z.string().optional(),
  target: z.string().optional(),
  element: elementSpecSchema.optional(),
  value: scalarValue.optional(),
  key: z.string().optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().optional(),
  note: z.string().optional(),
  timeout: z.number().optional(),
  optional: z.boolean().optional(),
});

export const definitionAssertionSchema = z.object({
  type: z.string().min(1),
  expected: scalarValue.optional(),
  value: scalarValue.optional(),
  element: elementSpecSchema.optional(),
  description: z.string().optional(),
  optional: z.boolean().optional(),
  soft: z.boolean().optional(),
});

export const definitionSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  suite: z.string().optional(),
  tags: z.array(z.string()).default([]),
  modules: z.array(z.string()).default([]),
  dependencies: z.array(z.string()).default([]),
  preconditions: z.array(z.union([definitionStepSchema, z.string()])).default([]),
  steps: z.array(definitionStepSchema).default([]),
  assertions: z.array(definitionAssertionSchema).default([]),
  metadata: z.record(z.unknown()).optional(),
});

type ParsedStep = z.infer<typeof definitionStepSchema>;
type ParsedAssertion = z.infer<typeof definitionAssertionSchema>;
type ParsedDefinition = z.infer<typeof definitionSchema>;

/** Internal step shape: DefinitionStep plus natural-language authoring fields. */
export type StepWithInstruction = DefinitionStep & { instruction?: string; description?: string };

export interface YamlDefinitionSource extends DefinitionSource {
  /** The TestScenario form of `definition`, ready for the existing engine. */
  scenario: TestScenario;
}

interface ParseState {
  issues: DefinitionIssue[];
  files: Set<string>;
  cache: Map<string, YamlDefinitionSource | null>;
}

const assertionTypes = {
  url: "urlContains",
  urlContains: "urlContains",
  urlNotContains: "urlNotContains",
  urlEquals: "urlEquals",
  visible: "elementVisible",
  hidden: "elementHidden",
  text: "textVisible",
  textVisible: "textVisible",
  textNotVisible: "textNotVisible",
  title: "titleContains",
  titleContains: "titleContains",
  element: "elementExists",
  elementExists: "elementExists",
  elementVisible: "elementVisible",
  elementHidden: "elementHidden",
  network: "custom",
  custom: "custom",
} as const satisfies Record<string, NonNullable<AssertionStep["assertion"]>>;

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Simplified glob supporting `**`, `*` and `{a,b}` alternatives. */
function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "{") {
      const end = pattern.indexOf("}", index + 1);
      if (end > index) {
        const alternatives = pattern.slice(index + 1, end).split(",").map(escapeRegExp);
        source += `(?:${alternatives.join("|")})`;
        index = end;
      } else {
        source += "\\{";
      }
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`);
}

function lineOf(text: string, needle: string): number | undefined {
  const index = text.split(/\r?\n/).findIndex((line) => line.includes(needle));
  return index >= 0 ? index + 1 : undefined;
}

function zodLine(text: string, path: Array<string | number>): number | undefined {
  for (const key of [...path].reverse()) {
    if (typeof key !== "string") continue;
    const line = lineOf(text, `${key}:`);
    if (line !== undefined) return line;
  }
  return undefined;
}

function errorLine(error: unknown): number | undefined {
  if (error && typeof error === "object" && "linePos" in error) {
    const linePos = (error as { linePos?: Array<{ line: number }> }).linePos;
    if (linePos?.length) return linePos[0]?.line;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function describeElement(element?: ElementSpec): string | undefined {
  if (!element) return undefined;
  return element.name ?? element.label ?? element.text ?? element.placeholder ?? element.role ?? element.css ?? element.xpath;
}

function targetPhrase(target?: string, element?: ElementSpec): string {
  if (element) {
    const label = describeElement(element) ?? "element";
    const role = element.role ?? "field";
    return `the ${role} named "${label}"`;
  }
  return target ?? "the element";
}

function toDefinitionStep(step: ParsedStep): StepWithInstruction {
  return {
    action: step.action,
    ...(step.instruction !== undefined ? { instruction: step.instruction } : {}),
    ...(step.description !== undefined ? { description: step.description } : {}),
    ...(step.target !== undefined ? { target: step.target } : {}),
    ...(step.element !== undefined ? { element: step.element } : {}),
    value: asString(step.value),
    ...(step.key !== undefined ? { key: step.key } : {}),
    ...(step.direction !== undefined ? { direction: step.direction } : {}),
    ...(step.amount !== undefined ? { amount: step.amount } : {}),
    ...(step.note !== undefined ? { note: step.note } : {}),
    ...(step.timeout !== undefined ? { timeout: step.timeout } : {}),
    ...(step.optional !== undefined ? { optional: step.optional } : {}),
  };
}

function toDefinitionAssertion(assertion: ParsedAssertion): DefinitionAssertion {
  return {
    type: assertion.type as DefinitionAssertion["type"],
    expected: asString(assertion.expected),
    value: asString(assertion.value),
    ...(assertion.element !== undefined ? { element: assertion.element } : {}),
    ...(assertion.description !== undefined ? { description: assertion.description } : {}),
    ...(assertion.optional !== undefined ? { optional: assertion.optional } : {}),
  };
}

/** Render an authoring step as a readable instruction for the engine. */
function renderInstruction(step: StepWithInstruction): string {
  const action = (step.action ?? "").trim().toLowerCase();
  if (!action) {
    return step.instruction ?? step.description ?? step.note ?? step.target ?? "perform an action";
  }
  const target = targetPhrase(step.target, step.element);
  const value = step.value;
  switch (action) {
    case "navigate":
    case "goto":
    case "go":
      return `navigate to ${step.target ?? describeElement(step.element) ?? "/"}`;
    case "fill":
    case "type":
    case "input":
      return `fill ${target}${value !== undefined ? ` with "${value}"` : ""}`;
    case "select":
      return `select ${value !== undefined ? `"${value}" ` : ""}in ${target}`;
    case "click":
      return `click ${target}`;
    case "dblclick":
      return `double-click ${target}`;
    case "hover":
      return `hover over ${target}`;
    case "scroll":
      return `scroll ${step.direction ?? "down"}${step.amount !== undefined ? ` by ${step.amount}` : ""}`;
    case "press":
      return `press "${step.key ?? value ?? "key"}"`;
    case "check":
    case "uncheck":
      return `${action} ${target}`;
    case "screenshot":
      return `take a screenshot${step.target ? ` of ${step.target}` : ""}`;
    case "wait":
      return step.timeout !== undefined ? `wait ${step.timeout}ms` : `wait for ${target}`;
    case "evaluate":
      return `evaluate ${step.target ?? "script"}`;
    case "note":
      return `note: ${step.note ?? step.target ?? ""}`;
    default:
      return `${action} ${target}${value !== undefined ? ` with "${value}"` : ""}`;
  }
}

function renderAssertion(assertion: DefinitionAssertion): string {
  const target = describeElement(assertion.element) ?? assertion.description ?? "the page";
  const expected = assertion.expected ?? "";
  switch (assertion.type as string) {
    case "url":
    case "urlContains":
      return `URL contains "${expected}"`;
    case "urlNotContains":
      return `URL does not contain "${expected}"`;
    case "urlEquals":
      return `URL equals "${expected}"`;
    case "visible":
    case "elementVisible":
      return `${target} is visible`;
    case "hidden":
    case "elementHidden":
      return `${target} is hidden`;
    case "text":
    case "textVisible":
      return `${target} contains "${expected}"`;
    case "textNotVisible":
      return `${target} does not contain "${expected}"`;
    case "title":
    case "titleContains":
      return `title contains "${expected}"`;
    case "element":
    case "elementExists":
      return `${target} exists`;
    case "network":
      return `network request matches "${expected}"`;
    default:
      return assertion.description ?? `${assertion.type} assertion`;
  }
}

/** Convert a YAML-native TestDefinition into the existing TestScenario shape. */
export function toScenario(definition: TestDefinition, path?: string): TestScenario {
  const steps: TestStep[] = [];

  for (const step of definition.steps) {
    const authored = step as StepWithInstruction;
    const actionStep: ActionStep = {
      kind: "action",
      instruction: renderInstruction(authored),
      ...(step.action ? { action: step.action } : {}),
      ...(step.target !== undefined
        ? { target: step.target }
        : describeElement(step.element) !== undefined
          ? { target: describeElement(step.element) }
          : {}),
      ...(step.value !== undefined ? { value: step.value } : {}),
      ...(step.key !== undefined ? { key: step.key } : {}),
      ...(step.optional !== undefined ? { optional: step.optional } : {}),
      metadata: {
        ...(step.timeout !== undefined ? { timeout: step.timeout } : {}),
        ...(step.amount !== undefined ? { amount: step.amount } : {}),
        ...(step.direction !== undefined ? { direction: step.direction } : {}),
        ...(step.element !== undefined ? { element: step.element } : {}),
        ...(step.note !== undefined ? { note: step.note } : {}),
        ...(authored.instruction !== undefined ? { instruction: authored.instruction } : {}),
      },
    };
    steps.push(actionStep);
  }

  for (const assertion of definition.assertions) {
    const assertionStep: AssertionStep = {
      kind: "assertion",
      instruction: renderAssertion(assertion),
      assertion: assertionTypes[assertion.type] ?? "custom",
      ...(describeElement(assertion.element) !== undefined
        ? { target: describeElement(assertion.element) }
        : assertion.description !== undefined
          ? { target: assertion.description }
          : {}),
      ...(assertion.expected !== undefined ? { expected: assertion.expected } : {}),
      ...(assertion.optional !== undefined ? { optional: assertion.optional } : {}),
      ...(assertion.soft !== undefined ? { soft: assertion.soft } : {}),
      metadata: {
        ...(assertion.description !== undefined ? { description: assertion.description } : {}),
        ...(assertion.value !== undefined ? { value: assertion.value } : {}),
      },
    };
    steps.push(assertionStep);
  }

  return {
    id: definition.id,
    name: definition.name || definition.id,
    ...(definition.description !== undefined ? { description: definition.description } : {}),
    goal: definition.description ?? definition.name ?? definition.id,
    tags: definition.tags ?? [],
    steps,
    source: "imported",
    createdAt: new Date().toISOString(),
    metadata: {
      ...(definition.metadata ?? {}),
      ...(path !== undefined ? { path } : {}),
      ...(definition.version !== undefined ? { version: definition.version } : {}),
      ...(definition.suite !== undefined ? { suite: definition.suite } : {}),
      dependencies: definition.dependencies ?? [],
      preconditions: definition.preconditions ?? [],
      modules: definition.modules ?? [],
    },
  };
}

export class YamlDefinitionParser implements DefinitionParser {
  private readonly baseDir: string;
  private readonly config?: FhraqaConfig;

  constructor(options: { baseDir?: string; config?: FhraqaConfig } = {}) {
    this.baseDir = resolve(options.baseDir ?? process.cwd());
    this.config = options.config;
  }

  async parseFile(path: string): Promise<DefinitionParseResult> {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(this.baseDir, path);
    const state = this.createState();
    const source = this.parseInternal(absolute, new Set<string>(), state);
    return {
      sources: source ? [source] : [],
      issues: state.issues,
      files: [...state.files].sort(),
    };
  }

  async parseAll(options: { dir?: string; include?: string[]; exclude?: string[] } = {}): Promise<DefinitionParseResult> {
    const scanDir = resolve(this.baseDir, options.dir ?? this.config?.tests.dir ?? ".");
    const include = options.include ?? this.config?.tests.include ?? ["**/*.test.yaml", "**/*.module.yaml"];
    const exclude = options.exclude ?? this.config?.tests.exclude ?? ["**/node_modules/**"];
    const includePatterns = include.map(globToRegExp);
    const excludePatterns = exclude.map(globToRegExp);
    const state = this.createState();
    const sources: YamlDefinitionSource[] = [];

    for (const file of listFiles(scanDir, true).sort()) {
      const relativePath = toPosix(relative(scanDir, file));
      if (includePatterns.length > 0 && !includePatterns.some((pattern) => pattern.test(relativePath))) continue;
      if (excludePatterns.some((pattern) => pattern.test(relativePath))) continue;

      const source = this.parseInternal(file, new Set<string>(), state);
      if (!source) continue;
      // Module files are building blocks, not standalone scenarios, unless authored as tests.
      if (/\.module\.ya?ml$/i.test(file) && (!source.definition.id || source.definition.steps.length === 0)) {
        continue;
      }
      sources.push(source);
    }

    sources.sort((a, b) => (a.path ?? "").localeCompare(b.path ?? ""));
    return { sources, issues: state.issues, files: [...state.files].sort() };
  }

  private createState(): ParseState {
    return { issues: [], files: new Set<string>(), cache: new Map<string, YamlDefinitionSource | null>() };
  }

  private displayPath(absolute: string): string {
    return toPosix(relative(this.baseDir, absolute)) || absolute;
  }

  private interpolateDefinition(
    document: ParsedDefinition,
    display: string,
    text: string,
    issues: DefinitionIssue[],
  ): void {
    const apply = (field: "value" | "target" | "expected", holder: Record<string, unknown>, context: string): void => {
      const raw = holder[field];
      if (typeof raw !== "string" || !envReference.test(raw)) return;
      envReference.lastIndex = 0;
      const missing = new Set<string>();
      const resolved = raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) => {
        const replacement = process.env[name];
        if (replacement === undefined) {
          missing.add(name);
          return `\${${name}}`;
        }
        return replacement;
      });
      if (missing.size > 0) {
        for (const name of missing) {
          issues.push({
            path: display,
            line: lineOf(text, name) ?? lineOf(text, field),
            severity: "warning",
            code: "UNRESOLVED_ENV",
            message: `Environment variable ${name} is not set for ${context}.`,
            hint: "Set the variable or replace the placeholder with a literal value.",
          });
        }
        holder[field] = undefined;
      } else {
        holder[field] = resolved;
      }
    };

    const steps: ParsedStep[] = [
      ...document.steps,
      ...document.preconditions.filter((item): item is ParsedStep => typeof item !== "string"),
    ];
    for (const step of steps) {
      const holder = step as unknown as Record<string, unknown>;
      apply("value", holder, "step value");
      apply("target", holder, "step target");
    }
    for (const assertion of document.assertions) {
      apply("expected", assertion as unknown as Record<string, unknown>, "assertion expected");
    }
  }

  private parseInternal(absolute: string, visited: Set<string>, state: ParseState): YamlDefinitionSource | null {
    const key = toPosix(resolve(absolute));
    if (visited.has(key)) return null;
    if (state.cache.has(key)) return state.cache.get(key) ?? null;
    visited.add(key);

    const display = this.displayPath(absolute);
    state.files.add(display);
    const text = readText(absolute);
    if (text === null) {
      state.issues.push({
        path: display,
        severity: "error",
        code: "FILE_NOT_FOUND",
        message: "Definition file could not be read.",
        hint: "Check that the path exists and is readable.",
      });
      visited.delete(key);
      state.cache.set(key, null);
      return null;
    }

    let raw: unknown;
    try {
      raw = YAML.parse(text);
    } catch (error) {
      state.issues.push({
        path: display,
        line: errorLine(error),
        severity: "error",
        code: "YAML_SYNTAX",
        message: `Invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Check indentation and quoting.",
      });
      visited.delete(key);
      state.cache.set(key, null);
      return null;
    }

    const parsed = definitionSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        state.issues.push({
          path: display,
          line: zodLine(text, issue.path),
          severity: "error",
          code: "INVALID_DEFINITION",
          message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          hint: "Compare the file with the documented YAML definition format.",
        });
      }
      visited.delete(key);
      state.cache.set(key, null);
      return null;
    }

    const document = parsed.data;
    this.interpolateDefinition(document, display, text, state.issues);

    const importedSteps: StepWithInstruction[] = [];
    const importedAssertions: DefinitionAssertion[] = [];
    const imports: string[] = [];
    for (const reference of document.modules) {
      const modulePath = resolve(resolve(absolute, ".."), reference);
      const moduleSource = this.parseInternal(modulePath, visited, state);
      if (!moduleSource) continue;
      importedSteps.push(...(moduleSource.definition.steps as StepWithInstruction[]));
      importedAssertions.push(...moduleSource.definition.assertions);
      imports.push(this.displayPath(modulePath));
    }
    visited.delete(key);

    const definition: TestDefinition = {
      id: document.id ?? "",
      name: document.name ?? "",
      ...(document.description !== undefined ? { description: document.description } : {}),
      ...(document.version !== undefined ? { version: document.version } : {}),
      ...(document.suite !== undefined ? { suite: document.suite } : {}),
      tags: document.tags,
      modules: document.modules.map((reference) => this.displayPath(resolve(resolve(absolute, ".."), reference))),
      dependencies: document.dependencies,
      preconditions: document.preconditions.map((item) => (typeof item === "string" ? item : toDefinitionStep(item))),
      steps: [...importedSteps, ...document.steps.map(toDefinitionStep)],
      assertions: [...importedAssertions, ...document.assertions.map(toDefinitionAssertion)],
      metadata: { ...(document.metadata ?? {}) },
    };

    const source: YamlDefinitionSource = {
      id: definition.id,
      path: display,
      definition,
      ...(definition.suite !== undefined ? { suite: definition.suite } : {}),
      imports,
      scenario: toScenario(definition, display),
    };
    state.cache.set(key, source);
    return source;
  }
}
