import { basename, dirname, extname } from "node:path";
import { createJiti } from "jiti";
import type {
  ActionStep,
  AssertionStep,
  NoteStep,
  TestScenario,
  TestStep,
  WaitStep,
} from "../ai/types.js";
import { YamlDefinitionParser, toScenario } from "../definitions/parser.js";
import { toErrorMessage } from "../utils/errors.js";
import { listFiles, readText, relativePath } from "../utils/fs.js";
import { newId, nowIso } from "../utils/id.js";
import { log } from "../utils/logger.js";
import type { ScenarioSource, TestParser } from "./types.js";
import { inferAssertion } from "./assertions.js";

const STEP_KINDS = new Set(["action", "assertion", "wait", "note"]);
const ASSERTION_NAMES = new Set([
  "urlContains",
  "urlNotContains",
  "urlEquals",
  "textVisible",
  "textNotVisible",
  "elementVisible",
  "elementHidden",
  "elementExists",
  "titleContains",
  "custom",
]);
const ALLOWED_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".json", ".yaml", ".yml"]);
const DEFAULT_PATTERN = "**/*.{ts,js,mjs,json,yaml,yml}";

export interface FileTestParserOptions {
  testsDir?: string;
  pattern?: string;
}

type ParseAllOptions = { dir?: string; pattern?: string; baseDir?: string };

/** A step with a few extra, harmless identity fields added during import. */
type CoercedStep = TestStep & { id?: string; createdAt?: string; source?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Add `mjs` to extension brace groups such as `{ts,js,json}`. */
function withMjs(pattern: string): string {
  return pattern.replace(/\{([^}]+)\}/g, (_match, inner: string) => {
    const parts = inner.split(",").map((part) => part.trim()).filter(Boolean);
    if ((parts.includes("ts") || parts.includes("js")) && !parts.includes("mjs")) {
      parts.push("mjs");
    }
    return `{${parts.join(",")}}`;
  });
}

/** Convert a simplified glob (`**`, `*`, `?`, `{a,b}`) into an anchored regex. */
function globSource(pattern: string): string {
  const source = pattern.replace(/\\/g, "/");
  let out = "";
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "*") {
      if (source[i + 1] === "*") {
        while (source[i + 1] === "*") i += 1;
        if (source[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "{") {
      const end = source.indexOf("}", i);
      if (end === -1) {
        out += "\\{";
      } else {
        const parts = source
          .slice(i + 1, end)
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        // Alternatives are globs too: `{**/*.test.yaml,**/*.json}` must expand.
        out += parts.length > 0 ? `(?:${parts.map(globSource).join("|")})` : "";
        i = end;
      }
    } else {
      out += escapeRegex(char);
    }
  }
  return out;
}

function globToRegex(pattern: string): RegExp {
  return new RegExp(`^${globSource(withMjs(pattern))}$`);
}

function splitKeyValue(line: string): { key: string; value: string } | null {
  const match = /^([^:]+):(?:\s+(.*))?$/.exec(line);
  if (!match) return null;
  const key = match[1].trim().replace(/^["']|["']$/g, "");
  if (!key) return null;
  return { key, value: (match[2] ?? "").trim() };
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value.length >= 2 && ((value.startsWith("[") && value.endsWith("]")))) {
    const inner = value.slice(1, -1).trim();
    return inner ? inner.split(",").map((part) => parseScalar(part)) : [];
  }
  if (value.length >= 2 && value.startsWith("{") && value.endsWith("}")) {
    const inner = value.slice(1, -1).trim();
    const object: Record<string, unknown> = {};
    if (inner) {
      for (const part of inner.split(",")) {
        const pair = splitKeyValue(part.trim());
        if (pair) object[pair.key] = parseScalar(pair.value);
      }
    }
    return object;
  }
  if (value.length >= 2 && /^(["']).*\1$/.test(value)) return value.slice(1, -1);
  const lowered = value.toLowerCase();
  if (lowered === "true") return true;
  if (lowered === "false") return false;
  if (lowered === "null" || lowered === "~" || lowered === "undefined") return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

interface YamlLine {
  indent: number;
  text: string;
}

/**
 * Minimal indentation-based YAML reader. Supports mappings, lists, nested
 * blocks, inline arrays/objects and scalar values — enough for test files.
 */
function parseYamlDocument(text: string): unknown {
  const lines: YamlLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") continue;
    lines.push({ indent: raw.length - raw.replace(/^\s+/, "").length, text: trimmed });
  }
  if (lines.length === 0) return null;

  const parseMapping = (start: number, indent: number): [Record<string, unknown>, number] => {
    const object: Record<string, unknown> = {};
    let i = start;
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith("- ")) {
      const pair = splitKeyValue(lines[i].text);
      if (!pair) { i += 1; continue; }
      i += 1;
      if (pair.value === "") {
        if (i < lines.length && lines[i].indent > indent) {
          const [child, next] = parseNode(i, lines[i].indent);
          object[pair.key] = child;
          i = next;
        } else {
          object[pair.key] = null;
        }
      } else {
        object[pair.key] = parseScalar(pair.value);
      }
    }
    return [object, i];
  };

  const parseNode = (start: number, indent: number): [unknown, number] => {
    if (start >= lines.length || lines[start].indent < indent) return [null, start];
    if (lines[start].text.startsWith("- ") || lines[start].text === "-") {
      const list: unknown[] = [];
      let i = start;
      while (i < lines.length && lines[i].indent === indent &&
             (lines[i].text.startsWith("- ") || lines[i].text === "-")) {
        const rest = lines[i].text === "-" ? "" : lines[i].text.slice(2).trim();
        i += 1;
        if (!rest) {
          if (i < lines.length && lines[i].indent > indent) {
            const [child, next] = parseNode(i, lines[i].indent);
            list.push(child);
            i = next;
          } else {
            list.push(null);
          }
          continue;
        }
        const pair = splitKeyValue(rest);
        if (!pair) {
          list.push(parseScalar(rest));
          continue;
        }
        const item: Record<string, unknown> = {};
        item[pair.key] = pair.value === "" ? null : parseScalar(pair.value);
        if (i < lines.length && lines[i].indent > indent && !lines[i].text.startsWith("- ")) {
          const [child, next] = parseMapping(i, lines[i].indent);
          Object.assign(item, child);
          i = next;
        }
        list.push(item);
      }
      return [list, i];
    }
    return parseMapping(start, indent);
  };

  const [value] = parseNode(0, lines[0].indent);
  return value;
}

function isScenarioLike(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  return Array.isArray(value.steps) || typeof value.goal === "string" || typeof value.name === "string";
}

/** Recursively unwrap module exports into candidate scenario objects. */
function unwrap(value: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 5 || value === null || value === undefined) return [];
  if (typeof value === "function") {
    try {
      return unwrap(value(), depth + 1);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    const result: Record<string, unknown>[] = [];
    for (const item of value) result.push(...unwrap(item, depth + 1));
    return result;
  }
  if (!isRecord(value)) return [];

  if (Array.isArray(value.scenarios)) return unwrap(value.scenarios, depth + 1);
  if (isRecord(value.test)) return unwrap(value.test, depth + 1);
  if ("default" in value) {
    const inner = unwrap(value.default, depth + 1);
    if (inner.length > 0) return inner;
  }
  if (isScenarioLike(value)) return [value];

  const result: Record<string, unknown>[] = [];
  for (const [key, nested] of Object.entries(value)) {
    if (key === "default" || key === "scenarios" || key === "test") continue;
    if (typeof nested === "function" || Array.isArray(nested) || isScenarioLike(nested)) {
      result.push(...unwrap(nested, depth + 1));
    }
  }
  return result;
}

function normalizeKind(raw: unknown, instruction: string): TestStep["kind"] {
  if (typeof raw === "string" && STEP_KINDS.has(raw)) return raw as TestStep["kind"];
  const text = instruction.toLowerCase();
  if (/\b(wait|pause|sleep|delay)\b|\d+\s*(ms|s|sec|secs|second|seconds)\b/.test(text)) return "wait";
  if (/\b(note|comment|observe|memo|remark)\b/.test(text)) return "note";
  if (/\b(assert|expect|verify|check|should|must|contains?|visible|hidden|equals?|exists?)\b/.test(text)) {
    return "assertion";
  }
  return "action";
}

function parseDuration(raw: unknown, instruction: string): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, raw);
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  const ms = /(\d+)\s*(ms|milliseconds?)\b/i.exec(instruction);
  if (ms) return Number(ms[1]);
  const seconds = /(\d+)\s*s(?:ec(?:ond)?s?)?\b/i.exec(instruction);
  if (seconds) return Number(seconds[1]) * 1000;
  return undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function coerceStep(raw: unknown, index: number): CoercedStep {
  const object = isRecord(raw) ? raw : {};
  const instruction =
    stringField(object.instruction) ??
    stringField(object.text) ??
    stringField(object.description) ??
    `Step ${index + 1}`;
  const kind = normalizeKind(object.kind, instruction);
  const identity = {
    id: stringField(object.id) ?? newId("step"),
    createdAt: stringField(object.createdAt) ?? nowIso(),
    source: stringField(object.source) ?? "imported",
    optional: object.optional === true,
    metadata: isRecord(object.metadata) ? object.metadata : undefined,
  };

  if (kind === "action") {
    const action: ActionStep & typeof identity = {
      ...identity,
      kind: "action",
      instruction,
      ...(stringField(object.action) ? { action: stringField(object.action) } : {}),
      ...(stringField(object.target) ? { target: stringField(object.target) } : {}),
      ...(stringField(object.value) ? { value: stringField(object.value) } : {}),
      ...(stringField(object.key) ? { key: stringField(object.key) } : {}),
    };
    return action as CoercedStep;
  }

  if (kind === "assertion") {
    const provided = stringField(object.assertion);
    const assertionStep: AssertionStep & typeof identity = {
      ...identity,
      kind: "assertion",
      instruction,
      ...(provided && ASSERTION_NAMES.has(provided)
        ? { assertion: provided as AssertionStep["assertion"] }
        : {}),
      ...(stringField(object.target) ? { target: stringField(object.target) } : {}),
      ...(stringField(object.expected) ? { expected: stringField(object.expected) } : {}),
    };
    const inferred = inferAssertion(assertionStep);
    if (!assertionStep.assertion && inferred) {
      assertionStep.assertion = inferred as AssertionStep["assertion"];
    }
    return assertionStep as CoercedStep;
  }

  if (kind === "wait") {
    const wait: WaitStep & typeof identity = {
      ...identity,
      kind: "wait",
      instruction,
      ...(parseDuration(object.ms, instruction) !== undefined
        ? { ms: parseDuration(object.ms, instruction) }
        : {}),
      ...(stringField(object.condition) ? { condition: stringField(object.condition) } : {}),
    };
    return wait as CoercedStep;
  }

  const note: NoteStep & typeof identity = {
    ...identity,
    kind: "note",
    instruction,
    ...(stringField(object.text) ? { text: stringField(object.text) } : {}),
  };
  return note as CoercedStep;
}

function deriveSuite(path: string | undefined, baseDir: string): string | undefined {
  if (!path) return undefined;
  const parent = dirname(path);
  const relative = relativePath(baseDir, parent).replace(/\\/g, "/");
  if (relative && relative !== "." && !relative.startsWith("..")) {
    return relative.split("/").filter(Boolean).pop() ?? undefined;
  }
  const fallback = basename(parent);
  return fallback && fallback !== "." ? fallback : undefined;
}

export class FileTestParser implements TestParser {
  readonly errors: string[] = [];

  private readonly testsDir: string;
  private readonly pattern: string;
  private readonly jiti: ReturnType<typeof createJiti>;

  constructor(options: FileTestParserOptions = {}) {
    this.testsDir = options.testsDir ?? process.cwd();
    this.pattern = options.pattern ?? DEFAULT_PATTERN;
    this.jiti = createJiti(import.meta.url, { interopDefault: true });
  }

  /** Alias kept for callers that refer to the most recent parsing errors. */
  get lastErrors(): string[] {
    return this.errors;
  }

  async parseAll(options: ParseAllOptions = {}): Promise<ScenarioSource[]> {
    this.errors.length = 0;
    const dir = options.dir ?? this.testsDir;
    const pattern = options.pattern ?? this.pattern;
    const baseDir = options.baseDir ?? this.testsDir;
    const matcher = globToRegex(pattern);

    const files = listFiles(dir)
      .filter((file) => ALLOWED_EXTENSIONS.has(extname(file).toLowerCase()))
      .filter((file) => matcher.test(relativePath(baseDir, file).replace(/\\/g, "/")))
      .sort((a, b) => a.localeCompare(b));

    const sources: ScenarioSource[] = [];
    for (const file of files) {
      sources.push(...await this.parseFile(file, baseDir));
    }
    return sources.sort((a, b) =>
      (a.path ?? "").localeCompare(b.path ?? "") || a.id.localeCompare(b.id),
    );
  }

  async parseFile(path: string, baseDir?: string): Promise<ScenarioSource[]> {
    const root = baseDir ?? this.testsDir;
    try {
      const extension = extname(path).toLowerCase();
      let module: unknown;
      if (extension === ".json") {
        const text = readText(path);
        if (text === null) throw new Error("Unable to read file");
        module = JSON.parse(text) as unknown;
      } else if (extension === ".yaml" || extension === ".yml") {
        // YAML definitions use the shared definition format (modules, env
        // interpolation, element specs, separate assertions), so delegate to
        // the same parser used by `fhraqa lint` instead of reinterpreting it.
        const definitions = new YamlDefinitionParser({ baseDir: root });
        const result = await definitions.parseFile(path);
        for (const issue of result.issues) {
          if (issue.severity === "error") this.addError(`${path}: [${issue.code}] ${issue.message}`);
        }
        return result.sources
          .map((source) => ({
            id: source.id,
            scenario: toScenario(source.definition, path),
            path,
            ...(source.suite ?? source.definition.suite
              ? { suite: source.suite ?? source.definition.suite }
              : {}),
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
      } else if (extension === ".ts" || extension === ".js" || extension === ".mjs") {
        module = await this.jiti.import(path, { default: true });
      } else {
        throw new Error(`Unsupported test file extension: ${extension || "(none)"}`);
      }
      return this.normalize(module, path, root);
    } catch (error) {
      this.addError(`${path}: ${toErrorMessage(error)}`);
      log.debug(`Skipping test file ${path}: ${toErrorMessage(error)}`);
      return [];
    }
  }

  parseModule(module: unknown, path?: string): ScenarioSource[] {
    try {
      return this.normalize(module, path, this.testsDir);
    } catch (error) {
      this.addError(`${path ?? "module"}: ${toErrorMessage(error)}`);
      return [];
    }
  }

  private normalize(module: unknown, path: string | undefined, baseDir: string): ScenarioSource[] {
    const candidates = unwrap(module);
    const suite = deriveSuite(path, baseDir);
    const sources: ScenarioSource[] = [];
    candidates.forEach((candidate, index) => {
      if (!isScenarioLike(candidate)) return;
      sources.push({
        id: stringField(candidate.id) ?? newId("test"),
        scenario: this.toScenario(candidate, index),
        ...(path ? { path } : {}),
        ...(suite ? { suite } : {}),
      });
    });
    return sources;
  }

  private toScenario(raw: Record<string, unknown>, index: number): TestScenario {
    const name =
      stringField(raw.name) ??
      stringField(raw.description) ??
      stringField(raw.goal) ??
      `Imported scenario ${index + 1}`;
    const goal = stringField(raw.goal) ?? name;
    const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
    const scenario: TestScenario = {
      id: stringField(raw.id) ?? newId("test"),
      name,
      goal,
      ...(stringField(raw.description) ? { description: stringField(raw.description) } : {}),
      tags: Array.isArray(raw.tags)
        ? raw.tags.filter((tag): tag is string => typeof tag === "string")
        : [],
      steps: rawSteps.map((step, stepIndex) => coerceStep(step, stepIndex) as TestStep),
      source: "imported",
      createdAt: stringField(raw.createdAt) ?? nowIso(),
      ...(isRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
    };
    return scenario;
  }

  private addError(message: string): void {
    this.errors.push(message);
  }
}

export default FileTestParser;
