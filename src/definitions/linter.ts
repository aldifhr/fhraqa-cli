import pc from "picocolors";
import type {
  DefinitionAssertion,
  DefinitionIssue,
  DefinitionParseResult,
  DefinitionSource,
  DefinitionStep,
  ElementSpec,
} from "./types.js";
import type { StepWithInstruction } from "./parser.js";

const ALLOWED_ACTIONS = new Set([
  "navigate",
  "click",
  "dblclick",
  "fill",
  "type",
  "select",
  "scroll",
  "hover",
  "press",
  "check",
  "uncheck",
  "screenshot",
  "wait",
  "evaluate",
  "upload",
  "download",
  "mock",
  "unmock",
  "saveAuth",
  "loadAuth",
  "goBack",
  "goForward",
  "refresh",
  "cookie",
  "header",
  "localStorage",
  "dialog",
  "waitForUrl",
  "checkPageContains",
  "checkPageDoesNotContain",
  "rightClick",
  "focus",
  "blur",
  "keyDown",
  "keyUp",
  "note",
]);

const ALLOWED_ASSERTIONS = new Set([
  "url",
  "urlContains",
  "urlNotContains",
  "urlEquals",
  "visible",
  "hidden",
  "text",
  "textVisible",
  "textNotVisible",
  "title",
  "titleContains",
  "element",
  "elementExists",
  "elementVisible",
  "elementHidden",
  "network",
  "custom",
]);

const SECRET_LITERAL = /password|passwd|secret|token|api[_-]?key|credential|private[_-]?key/i;
const SEVERITY_RANK: Record<DefinitionIssue["severity"], number> = { error: 0, warning: 1, info: 2 };

function issued(path: string, code: string, message: string, hint?: string): DefinitionIssue {
  return { path, severity: "error", code, message, ...(hint ? { hint } : {}) };
}

function warned(path: string, code: string, message: string, hint?: string): DefinitionIssue {
  return { path, severity: "warning", code, message, ...(hint ? { hint } : {}) };
}

function describeElement(element?: ElementSpec): string {
  if (!element) return "";
  return element.name ?? element.label ?? element.text ?? element.placeholder ?? element.role ?? element.css ?? element.xpath ?? "";
}

function stepContext(step: StepWithInstruction): string {
  return [step.key, step.target, describeElement(step.element), step.note].filter(Boolean).join(" ");
}

function scanEnvReferences(value: unknown, found: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\$\{([A-Z0-9_]+)\}/g)) {
      if (match[1]) found.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanEnvReferences(item, found);
    return;
  }
  if (value && typeof value === "object") {
    for (const nested of Object.values(value)) scanEnvReferences(nested, found);
  }
}

function detectCycles(sources: DefinitionSource[]): DefinitionIssue[] {
  const byPath = new Map<string, DefinitionSource>();
  for (const source of sources) {
    if (source.path) byPath.set(source.path, source);
  }

  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const issues: DefinitionIssue[] = [];

  const visit = (node: string): void => {
    if (state.get(node) === 2) return;
    if (state.get(node) === 1) {
      const start = stack.indexOf(node);
      const cycle = [...stack.slice(start), node];
      issues.push(
        issued(
          node,
          "MODULE_CYCLE",
          `Module import cycle: ${cycle.join(" -> ")}`,
          "Remove the circular reference from the modules list.",
        ),
      );
      return;
    }
    state.set(node, 1);
    stack.push(node);
    for (const module of byPath.get(node)?.definition.modules ?? []) visit(module);
    stack.pop();
    state.set(node, 2);
  };

  for (const source of sources) {
    if (source.path) visit(source.path);
  }
  return issues;
}

/** Collect structural and safety issues across all parsed YAML definitions. */
export function lintDefinitions(result: DefinitionParseResult): DefinitionIssue[] {
  const issues: DefinitionIssue[] = [...result.issues];
  const sources = result.sources;
  const knownIds = new Set(sources.map((source) => source.id).filter(Boolean));
  const ids = new Map<string, DefinitionSource[]>();
  for (const source of sources) {
    if (!source.definition.id) continue;
    ids.set(source.definition.id, [...(ids.get(source.definition.id) ?? []), source]);
  }

  for (const [id, group] of ids) {
    if (group.length < 2) continue;
    for (const source of group) {
      issues.push(
        issued(
          source.path ?? source.id,
          "DUPLICATE_ID",
          `Test id "${id}" is defined ${group.length} times.`,
          "Give each definition a unique id.",
        ),
      );
    }
  }

  for (const source of sources) {
    const path = source.path ?? source.id ?? "(unknown)";
    const definition = source.definition;

    if (!definition.id) {
      issues.push(issued(path, "MISSING_ID", "Definition is missing an id.", "Add a unique `id:` field."));
    }
    if (!definition.name) {
      issues.push(issued(path, "MISSING_NAME", "Definition is missing a name.", "Add a readable `name:` field."));
    }

    const steps: StepWithInstruction[] = [
      ...definition.steps,
      ...(definition.preconditions ?? []).filter((item): item is DefinitionStep => typeof item !== "string"),
    ].map((step) => step as StepWithInstruction);

    for (const step of steps) {
      const action = (step.action ?? "").trim().toLowerCase();
      if (!action) {
        if (!step.instruction) {
          issues.push(
            issued(path, "MISSING_ACTION", "A step has neither an `action` nor an `instruction`.", "Add one of the two fields."),
          );
        }
        continue;
      }
      if (!ALLOWED_ACTIONS.has(action)) {
        issues.push(
          issued(
            path,
            "UNKNOWN_ACTION",
            `Unknown step action "${step.action}".`,
            `Use one of: ${[...ALLOWED_ACTIONS].join(", ")}.`,
          ),
        );
      }
    }

    for (const assertion of definition.assertions) {
      if (!ALLOWED_ASSERTIONS.has(assertion.type)) {
        issues.push(
          issued(
            path,
            "INVALID_ASSERTION",
            `Invalid assertion type "${assertion.type}".`,
            `Use one of: ${[...ALLOWED_ASSERTIONS].join(", ")}.`,
          ),
        );
      }
    }

    const envRefs = new Set<string>();
    scanEnvReferences(
      steps.map((step) => ({ value: step.value, target: step.target, key: step.key, instruction: step.instruction })),
      envRefs,
    );
    scanEnvReferences(
      definition.assertions.map((assertion: DefinitionAssertion) => ({
        expected: assertion.expected,
        value: assertion.value,
        description: assertion.description,
      })),
      envRefs,
    );
    for (const name of envRefs) {
      issues.push(
        warned(
          path,
          "UNRESOLVED_ENV",
          `Environment variable ${name} is referenced but was not resolved.`,
          "Set the variable before running the test.",
        ),
      );
    }

    for (const step of definition.steps) {
      const value = step.value;
      if (!value || value.includes("${")) continue;
      const context = stepContext(step as StepWithInstruction);
      if (SECRET_LITERAL.test(value) || SECRET_LITERAL.test(context)) {
        issues.push(
          warned(
            path,
            "HARDCODED_SECRET",
            `A secret-like literal appears in a step value for "${context || "step"}".`,
            "Store the secret in an environment variable and reference it with ${NAME}.",
          ),
        );
      }
    }

    for (const dependency of definition.dependencies ?? []) {
      if (!knownIds.has(dependency)) {
        issues.push(
          issued(
            path,
            "MISSING_DEPENDENCY",
            `Dependency "${dependency}" does not match any known definition id.`,
            "Fix the id or remove the dependency.",
          ),
        );
      }
    }
  }

  const cycleKeys = new Set(result.issues.filter((issue) => issue.code === "MODULE_CYCLE").map((issue) => issue.path));
  for (const cycle of detectCycles(sources)) {
    if (!cycleKeys.has(cycle.path)) issues.push(cycle);
  }

  return issues.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (a.path ?? "").localeCompare(b.path ?? "") ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.code.localeCompare(b.code),
  );
}

/** Render issues as friendly plain text. */
export function formatIssues(issues: DefinitionIssue[], options: { color?: boolean } = {}): string {
  if (issues.length === 0) return "No issues found.";
  const useColor = options.color === true;

  const label = (severity: DefinitionIssue["severity"]): string => {
    const text = severity === "error" ? "ERROR" : severity === "warning" ? "WARN " : "INFO ";
    if (!useColor) return text;
    if (severity === "error") return pc.red(text);
    if (severity === "warning") return pc.yellow(text);
    return pc.cyan(text);
  };

  return issues
    .map((issue) => {
      const location = `${issue.path}${issue.line !== undefined ? `:${issue.line}` : ""}`;
      const line = `${label(issue.severity)}  ${location}  [${issue.code}] ${issue.message}`;
      if (!issue.hint) return line;
      const hint = `Hint: ${issue.hint}`;
      return `${line}\n          ${useColor ? pc.gray(hint) : hint}`;
    })
    .join("\n");
}
