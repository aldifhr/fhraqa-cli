import type { ElementDescriptor } from "../browser/types.js";
import type { AICompletionRequest, AIProvider, TestStep } from "./types.js";

/** Split text into lowercase word tokens. Pure and deterministic. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(Boolean);
}

const MINOR_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "but",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

/** Produce a short, readable title from arbitrary task text. */
export function titleCase(text: string, maxChars = 60): string {
  const cleaned = text
    .replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "")
    .replace(/^(?:task|goal|instruction|scenario|description)\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.;:,]+$/, "");
  const words = cleaned.split(" ").filter(Boolean);
  if (words.length === 0) return "Untitled scenario";
  const titled = words.map((word, index) => {
    const lower = word.toLowerCase();
    if (index > 0 && MINOR_WORDS.has(lower)) return lower;
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  });
  let result = titled.join(" ");
  if (result.length > maxChars) {
    result = result.slice(0, maxChars);
    const lastSpace = result.lastIndexOf(" ");
    if (lastSpace > 20) result = result.slice(0, lastSpace);
    result = result.replace(/[\s,.;:]+$/, "") + "…";
  }
  return result;
}

/**
 * Score how well an instruction matches a candidate string. Exact token
 * overlaps count fully, partial (substring) overlaps count at 35%, and a full
 * phrase match adds a bonus. Result is always clamped to 0..1.
 */
export function scoreMatch(instruction: string, candidate: string): number {
  const instructionTokens = [...new Set(tokenize(instruction))];
  const candidateTokens = [...new Set(tokenize(candidate))];
  if (instructionTokens.length === 0 || candidateTokens.length === 0) return 0;

  const candidateSet = new Set(candidateTokens);
  let exact = 0;
  let partial = 0;
  for (const token of instructionTokens) {
    if (candidateSet.has(token)) {
      exact += 1;
      continue;
    }
    if (candidateTokens.some((other) => other.length > 2 && other.includes(token))) {
      partial += 1;
    }
  }

  const phrase = instruction.toLowerCase().trim();
  const haystack = candidate.toLowerCase().trim();
  const phraseBonus = phrase.length > 2 && haystack.includes(phrase) ? 0.25 : 0;
  const raw = exact / instructionTokens.length + (partial / instructionTokens.length) * 0.35 + phraseBonus;
  return clamp(raw, 0, 1);
}

export function clamp(value: number, min = 0, max = 1): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** All human-readable text attached to an element, used for matching. */
export function elementSearchText(element: ElementDescriptor): string {
  const parts: string[] = [element.name ?? "", element.text ?? "", element.role ?? "", element.tag ?? ""];
  for (const [key, value] of Object.entries(element.attributes ?? {})) {
    parts.push(key, value);
  }
  return parts.filter(Boolean).join(" ");
}

const FIELD_WORDS = ["email", "password", "username", "search", "phone", "url", "number", "name"];
const CONTAINER_TAGS = new Set(["html", "body", "main", "div", "section", "form"]);

/**
 * Score an instruction against one element.
 *
 * Beyond raw token overlap this rewards specificity: matching an editable
 * field's type/placeholder beats matching the whole-page text of a container,
 * so "fill the email field" selects `input[type=email]`, not `<html>`.
 */
export function scoreElement(instruction: string, element: ElementDescriptor): number {
  const text = elementSearchText(element);
  const words = new Set(tokenize(instruction));
  const role = (element.role ?? "").toLowerCase();
  const tag = (element.tag ?? "").toLowerCase();
  const type = (element.attributes?.type ?? "").toLowerCase();
  const placeholder = (element.attributes?.placeholder ?? "").toLowerCase();
  const context = `${role} ${tag} ${type}`;

  let score = scoreMatch(instruction, text) * 0.7;

  const mentionsClick = ["click", "tap", "submit", "press", "choose", "select"].some((word) => words.has(word));
  const mentionsLink = ["link", "navigate", "href", "go"].some((word) => words.has(word));
  const mentionsInput = ["fill", "type", "enter", "input", "text", ...FIELD_WORDS].some((word) => words.has(word));

  if (mentionsClick && /(button|submit|menuitem|option|tab)/.test(context)) score += 0.25;
  if (mentionsLink && /(link|^a$|anchor)/.test(context)) score += 0.2;
  if (mentionsInput && /(textbox|input|textarea|searchbox|combobox)/.test(context)) score += 0.25;

  // Field-type evidence is the strongest signal for form filling.
  for (const field of FIELD_WORDS) {
    if (!words.has(field)) continue;
    if (type === field) score += 0.25;
    else if (placeholder.includes(field)) score += 0.2;
    else if (context.includes(field)) score += 0.15;
  }

  // Attribute hits (placeholder, id, name, aria-label) are precise matches.
  const attributes = [
    element.attributes?.placeholder,
    element.attributes?.id,
    element.attributes?.name,
    element.attributes?.["aria-label"],
    element.attributes?.["data-testid"],
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const attributeHits = [...words].filter((word) => word.length > 2 && attributes.includes(word));
  score += Math.min(0.15, attributeHits.length * 0.05);

  // A huge container matches many words by accident; treat it as weak evidence.
  if (CONTAINER_TAGS.has(tag) && (element.text ?? "").length > 300) score -= 0.15;
  if (mentionsInput && CONTAINER_TAGS.has(tag)) score -= 0.1;

  if (words.has("checkbox") && context.includes("checkbox")) score += 0.15;
  if (element.focused) score += 0.03;
  if (!element.visible) score -= 0.45;
  if (!element.enabled) score -= 0.3;
  return clamp(score);
}

/** Infer the browser action name from an instruction. */
export function inferActionName(instruction: string): string {
  const text = instruction.trim();
  const url = extractUrl(text);
  const words = tokenize(text);
  if (url || words.includes("navigate") || words.includes("open") || (words.includes("go") && words.includes("to"))) {
    return "navigate";
  }
  if (words.includes("uncheck")) return "uncheck";
  if (words.includes("check") && !words.includes("checkbox")) return "check";
  if (words.includes("hover")) return "hover";
  if (words.includes("scroll")) return "scroll";
  if (words.includes("select") || words.includes("choose") || words.includes("dropdown")) return "select";
  if (words.includes("type")) return "type";
  if (words.includes("fill") || words.includes("enter") || words.includes("input")) return "fill";
  if (words.includes("press") && words.some((word) => ["enter", "escape", "tab", "space", "control", "shift", "alt", "key"].includes(word))) {
    return "press";
  }
  if (words.some((word) => ["click", "tap", "submit", "press"].includes(word))) return "click";
  return "click";
}

/** Extract the first http(s) URL, or a relative path when explicitly referenced. */
export function extractUrl(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s"'<>)]+/i);
  if (match) return match[0].replace(/[.,;:]+$/, "");
  const relative = text.match(/\b(?:\/[\w-]+)+\b/);
  if (relative && /(?:navigate|go to|open|visit)/i.test(text)) return relative[0];
  return undefined;
}

/** Extract a quoted (or "with"/"to"/"into") value from an instruction. */
export function extractQuotedValue(instruction: string): string | undefined {
  const quoted = instruction.match(/["'`]([^"'`]{1,200})["'`]/);
  if (quoted) return quoted[1];
  const prefixed = instruction.match(/\b(?:with|to|into|value|using)\s+(["'`]?)([^\s"',]+)\1/i);
  return prefixed?.[2];
}

export type InferredAssertion =
  | "urlContains"
  | "urlNotContains"
  | "urlEquals"
  | "textVisible"
  | "textNotVisible"
  | "elementVisible"
  | "elementHidden"
  | "elementExists"
  | "titleContains"
  | "custom";

/** Infer an assertion type from natural-language instruction text. */
export function inferAssertionType(instruction: string): InferredAssertion {
  const text = instruction.toLowerCase();
  if (/url|location|address|redirect/.test(text)) {
    if (/(?:no longer|not|doesn'?t|never)\s+(?:contains?|include|matches?|be)/.test(text) || /leaves?|left the/.test(text)) {
      return "urlNotContains";
    }
    return /(?:equals|exactly|is exactly)/.test(text) ? "urlEquals" : "urlContains";
  }
  if (/page title|title contains|title is/.test(text)) return "titleContains";
  if (/(not visible|not displayed|hidden|does not show|doesn't show|absent)/.test(text)) return "elementHidden";
  if (/(not present|does not contain|doesn't contain|no text)/.test(text)) return "textNotVisible";
  if (/(exist|present|found|be there)/.test(text)) return "elementExists";
  if (/(visible|displayed|shown|appear|see)/.test(text)) return "elementVisible";
  if (/(text|message|label|contains)/.test(text)) return "textVisible";
  return "textVisible";
}

/** Classify a step-like sentence as an action, assertion or wait. */
export function classifyStepKind(text: string): "action" | "assertion" | "wait" {
  const value = text.toLowerCase();
  if (/\b(wait|pause|sleep|delay)\b/.test(value)) return "wait";
  if (/\b(verify|assert|check|expect|confirm|ensure|validate|should see|must see)\b/.test(value)) return "assertion";
  if (/\b(click|type|fill|enter|select|scroll|hover|press|navigate|go to|submit|open|choose|upload|drag)\b/.test(value)) {
    return "action";
  }
  return "action";
}

const TAG_PATTERNS: Array<[string, RegExp]> = [
  ["login", /\b(log\s*-?\s*in|sign\s*-?\s*in|signin|login)\b/i],
  ["auth", /\b(auth|credential|password|token|session|oauth)\b/i],
  ["registration", /\b(register|sign\s*up|create account)\b/i],
  ["checkout", /\b(checkout|cart|payment|purchase|order|billing)\b/i],
  ["search", /\b(search|filter|find results)\b/i],
  ["navigation", /\b(navigat|go to|link|redirect|menu|route)\b/i],
  ["form", /\b(form|fill|input|field|submit|textarea)\b/i],
  ["validation", /\b(valid|invalid|required|error message|constraint)\b/i],
  ["accessibility", /\b(accessib|a11y|alt text|keyboard|screen reader)\b/i],
];

/** Derive stable tags from keywords in task text. */
export function deriveTags(text: string): string[] {
  const tags: string[] = ["natural-language"];
  for (const [tag, pattern] of TAG_PATTERNS) {
    if (pattern.test(text) && !tags.includes(tag)) tags.push(tag);
  }
  if (/\b(verify|assert|test|validate)\b/i.test(text) && !tags.includes("verification")) {
    tags.push("verification");
  }
  return tags;
}

/** Split a provider prompt into task lines, ignoring context/metadata lines. */
export function extractTaskLines(prompt: string): string[] {
  const lines: string[] = [];
  for (const rawLine of prompt.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^(?:base\s*url|snapshot|hints?|context hint|context|max\s*steps|return|json\s*schema|schema|output|examples?)\b\s*:/i.test(line)) {
      continue;
    }
    line = line.replace(/^(?:task|goal|instruction|instructions|scenario|description)\s*:\s*/i, "");
    line = line.replace(/^(?:\d+[.)]|[-*•])\s+/, "");
    line = line.replace(/\s+/g, " ").trim();
    if (line.length < 3 || /^[{[]/.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

function expectedFromInstruction(instruction: string): string {
  const quoted = extractQuotedValue(instruction);
  if (quoted) return quoted;
  const cleaned = instruction
    .replace(/^(?:verify|assert|check|expect|confirm|ensure|validate|should see|must see)\s+/i, "")
    .replace(/^(?:that|the|a|an)\s+/i, "")
    .replace(/[.!?;:]+$/, "")
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 6);
  return words.length > 0 ? words.join(" ") : "expected result";
}

function actionStep(
  instruction: string,
  extra: { action?: string; target?: string; value?: string } = {},
): TestStep {
  const step: Record<string, unknown> = { kind: "action", instruction };
  const action = extra.action ?? inferActionName(instruction);
  if (action) step.action = action;
  if (extra.target) step.target = extra.target;
  if (extra.value !== undefined) step.value = extra.value;
  return step as unknown as TestStep;
}

function assertionStep(instruction: string, expected?: string, assertion?: string): TestStep {
  const step: Record<string, unknown> = {
    kind: "assertion",
    instruction,
    assertion: assertion ?? inferAssertionType(instruction),
  };
  const value = expected ?? expectedFromInstruction(instruction);
  if (value) step.expected = value;
  return step as unknown as TestStep;
}

function waitStep(instruction: string): TestStep {
  const match = instruction.match(/\b(\d+)\s*(ms|milliseconds?|s|seconds?)\b/i);
  let ms = 500;
  if (match) {
    const amount = Number(match[1]);
    ms = /^s/i.test(match[2]) ? amount * 1000 : amount;
  }
  return { kind: "wait", instruction, ms, condition: instruction } as TestStep;
}

/** Pull an email address out of a natural-language task, if present. */
export function extractEmail(text: string): string | undefined {
  return /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/.exec(text)?.[0];
}

/** Pull a password value out of phrases like `password: admin` or `password is "x"`. */
export function extractPassword(text: string): string | undefined {
  const match = /\bpassword\s*(?:[:=]|\bis\b|\bof\b)?\s*["']?([^\s"',;]+)/i.exec(text);
  const value = match?.[1];
  if (!value || /^(field|input|box|and|then)$/i.test(value)) return undefined;
  return value;
}

function buildPlan(request: AICompletionRequest): Record<string, unknown> {
  const hints = asRecord(request.hints) ?? {};
  const lines = extractTaskLines(request.prompt);
  const taskText = lines[0] ?? request.prompt.trim() ?? "";
  const goal = taskText || "Explore the application";
  const baseUrl = asString(hints.baseUrl) || extractUrl(goal) || "";
  const maxSteps = Math.min(Math.max(asNumber(hints.maxSteps, 20), 1), 20);
  const steps: TestStep[] = [];
  const isLogin = /\b(log\s*-?\s*in|sign\s*-?\s*in|signin|login|authenticate)\b/i.test(goal);

  if (isLogin) {
    // Prefer credentials supplied in the task over generic placeholders.
    const email = extractEmail(goal) ?? "user@example.com";
    const password = extractPassword(goal) ?? "password";
    steps.push(
      actionStep(baseUrl ? `Navigate to ${baseUrl}` : "Navigate to the sign-in page", {
        action: "navigate",
        target: baseUrl || "/login",
      }),
      actionStep(`Fill the email field with "${email}"`, {
        action: "fill",
        target: "email",
        value: email,
      }),
      actionStep(`Fill the password field with "${password}"`, {
        action: "fill",
        target: "password",
        value: password,
      }),
      actionStep("Click the submit button", { action: "click", target: "submit" }),
      {
        kind: "wait",
        instruction: "Wait 1500ms for the page to settle after signing in",
        ms: 1500,
        condition: "post-login render",
      } as TestStep,
      // An SPA can stay on the same URL after sign-in, so assert that the
      // sign-in URL is gone rather than guessing a post-login route.
      assertionStep('Assert the URL no longer contains "/login" after signing in', "/login", "urlNotContains"),
      {
        ...assertionStep('Assert a signed-in indicator is visible after signing in', "Sign out", "textVisible"),
        optional: true,
      } as unknown as TestStep,
      {
        ...assertionStep('Assert a dashboard heading is visible after signing in', "Dashboard", "textVisible"),
        optional: true,
      } as unknown as TestStep,
    );
    if (asArray(hints.hints).length > 0) {
      steps.push({
        ...assertionStep('Assert the "Welcome" message is visible after signing in', "Welcome", "textVisible"),
        optional: true,
      } as unknown as TestStep);
    }
  } else {
    const segments = lines.length > 1 ? lines : goal.split(/(?<=[.!?;])\s+/).map((part) => part.trim()).filter(Boolean);
    for (const segment of segments.length > 0 ? segments : [goal]) {
      const kind = classifyStepKind(segment);
      if (kind === "wait") steps.push(waitStep(segment));
      else if (kind === "assertion") steps.push(assertionStep(segment));
      else {
        const url = extractUrl(segment);
        steps.push(
          actionStep(segment, {
            action: url ? "navigate" : undefined,
            target: url,
          }),
        );
      }
    }
    const hasAction = steps.some((step) => step.kind === "action");
    const hasAssertion = steps.some((step) => step.kind === "assertion");
    if (!hasAction) {
      steps.unshift(
        actionStep(baseUrl ? `Navigate to ${baseUrl}` : "Navigate to the application", {
          action: "navigate",
          target: baseUrl || "/",
        }),
      );
    }
    if (!hasAssertion) {
      steps.push(assertionStep(`Assert that ${goal} produces the expected result`));
    }
  }

  const ensureAssertion = (list: TestStep[]): TestStep[] => {
    if (list.some((step) => step.kind === "assertion")) return list;
    return [
      ...list,
      assertionStep(`Assert that ${goal} produces the expected result`, expectedFromInstruction(goal)),
    ];
  };
  const capped = ensureAssertion(steps).slice(0, maxSteps);

  return {
    goal,
    name: titleCase(goal, 60),
    description: `Generated offline from the natural-language task: ${goal}`,
    tags: deriveTags(goal),
    steps: ensureAssertion(capped),
  };
}

function buildResolve(request: AICompletionRequest): Record<string, unknown> {
  const hints = asRecord(request.hints) ?? {};
  const candidates = asArray(hints.candidates)
    .map((value) => asRecord(value))
    .filter((value): value is Record<string, unknown> => value !== null);
  const elements = candidates as unknown as ElementDescriptor[];
  const scored = elements
    .map((element, index) => ({ element, index, score: scoreElement(request.prompt, element) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const best = scored[0];
  return {
    ref: best?.element.ref,
    selector: best?.element.selector ?? best?.element.ref,
    confidence: best?.score ?? 0,
    reasoning: best
      ? `Matched "${request.prompt}" against ${elements.length} element(s); best candidate ${best.element.ref} scored ${best.score.toFixed(2)}.`
      : `No element candidates were available for "${request.prompt}".`,
    candidates: scored.slice(0, 5).map((item) => item.element),
  };
}

function buildAct(request: AICompletionRequest): Record<string, unknown> {
  const action = inferActionName(request.prompt);
  const value = extractQuotedValue(request.prompt);
  const url = extractUrl(request.prompt);
  const args: Record<string, unknown> = {};
  if (url ?? request.prompt.match(/["'`]([^"'`]+)["'`]/)?.[1]) args.target = url ?? request.prompt.match(/["'`]([^"'`]+)["'`]/)?.[1];
  if (value) args.value = value;
  if (action === "press" && value) args.key = value;
  return {
    action,
    args,
    reasoning: `Inferred the "${action}" action from "${request.prompt}" using keyword heuristics.`,
    confidence: 0.82,
  };
}

function buildAssert(request: AICompletionRequest): Record<string, unknown> {
  const hints = asRecord(request.hints) ?? {};
  const snapshot = asRecord(hints.snapshot);
  const expected = asString(hints.expected) || extractQuotedValue(request.prompt) || expectedFromInstruction(request.prompt);
  const actual = asString(hints.actual) || asString(snapshot?.url) || asString(snapshot?.title) || "";
  const evidence = asArray(hints.evidence).map((item) => asString(item)).filter(Boolean);
  if (evidence.length === 0 && actual) evidence.push(actual);
  const passed = Boolean(actual && expected && actual.toLowerCase().includes(expected.toLowerCase()));
  return {
    passed,
    actual,
    expected,
    reasoning: passed
      ? `The expected value "${expected}" was found in the observed value.`
      : `The expected value "${expected}" was not confirmed in the observed value.`,
    evidence,
  };
}

function buildInvestigate(request: AICompletionRequest): Record<string, unknown> {
  const hints = asRecord(request.hints) ?? {};
  const error = asString(hints.error) || request.prompt;
  const snapshot = asRecord(hints.snapshot);
  const lower = error.toLowerCase();
  const causes: string[] = [];
  const fixes: string[] = [];
  if (/timeout|timed out/.test(lower)) {
    causes.push("The page or element took too long to respond; the page may be slow or the locator too weak.");
    fixes.push("Increase the timeout or wait for a stable element before retrying.");
  }
  if (/detach|stale|no longer attached/.test(lower)) {
    causes.push("The DOM changed between the snapshot and the action, making the element stale.");
    fixes.push("Take a fresh snapshot and re-resolve the element before acting.");
  }
  if (/strict|violation|multiple elements|ambiguous/.test(lower)) {
    causes.push("The selector matched more than one element (strict mode violation).");
    fixes.push("Use a more specific selector or a unique accessible name.");
  }
  if (/net::err|network|econnrefused|failed to fetch/.test(lower)) {
    causes.push("The browser could not reach the server (network error).");
    fixes.push("Check that the application is running and the base URL is correct.");
  }
  if (/401|403|unauthoriz|forbidden/.test(lower)) {
    causes.push("Authentication is missing or expired.");
    fixes.push("Sign in again or refresh the session credentials.");
  }
  if (causes.length === 0) {
    causes.push("The action failed unexpectedly under the current page state.");
    fixes.push("Inspect the snapshot and error details, then adjust the step.");
  }
  const evidence: string[] = [error.slice(0, 300)];
  if (snapshot?.url) evidence.push(`URL: ${asString(snapshot.url)}`);
  if (snapshot?.title) evidence.push(`Title: ${asString(snapshot.title)}`);
  return {
    summary: `Failure analysed locally: ${error.slice(0, 160)}`,
    likelyCauses: causes,
    evidence,
    recommendedFixes: fixes,
  };
}

function buildExplore(request: AICompletionRequest): Record<string, unknown> {
  const hints = asRecord(request.hints) ?? {};
  const findings = asArray(hints.findings).map((value) => asRecord(value)).filter((value): value is Record<string, unknown> => value !== null);
  const pages = asArray(hints.pages).length;
  return {
    summary: `Explored ${pages} page(s) for "${request.prompt}". ${findings.length} finding(s) recorded.`,
    findings,
  };
}

/** Deterministic, fully offline AI provider driven by task keywords and hints. */
export class LocalAIProvider implements AIProvider {
  readonly name = "local";
  readonly model: string;

  constructor(model = "fhraqa-local-1") {
    this.model = model;
  }

  isConfigured(): boolean {
    return true;
  }

  async completeJson<T>(request: AICompletionRequest): Promise<T> {
    let result: Record<string, unknown>;
    switch (request.task) {
      case "plan":
        result = buildPlan(request);
        break;
      case "resolve":
        result = buildResolve(request);
        break;
      case "act":
        result = buildAct(request);
        break;
      case "assert":
        result = buildAssert(request);
        break;
      case "investigate":
        result = buildInvestigate(request);
        break;
      case "recover": {
        const resolved = buildResolve(request);
        result = {
          selector: resolved.selector,
          ref: resolved.ref,
          confidence: resolved.confidence,
          reasoning: `Locally recovered a locator for "${request.prompt}".`,
        };
        break;
      }
      case "explore":
        result = buildExplore(request);
        break;
      default:
        result = { result: request.prompt };
    }
    return result as unknown as T;
  }
}
