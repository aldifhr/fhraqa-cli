import { newId, nowIso } from "../utils/id.js";
import {
  LocalAIProvider,
  asArray,
  asNumber,
  asRecord,
  asString,
  classifyStepKind,
  extractQuotedValue,
  inferAssertionType,
  titleCase,
} from "./localProvider.js";
import type { PageSnapshot } from "../browser/types.js";
import type {
  AICompletionRequest,
  AIProvider,
  PlannerRequest,
  TestPlanner,
  TestScenario,
  TestStep,
} from "./types.js";

const STEP_KINDS = new Set(["action", "assertion", "wait", "note"]);
const ASSERTION_TYPES = new Set([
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

const JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["goal", "name", "tags", "steps"],
  properties: {
    goal: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    steps: {
      type: "array",
      items: {
        type: "object",
        required: ["kind", "instruction"],
        properties: {
          kind: { type: "string", enum: [...STEP_KINDS] },
          instruction: { type: "string" },
          action: { type: "string" },
          target: { type: "string" },
          value: { type: "string" },
          assertion: { type: "string", enum: [...ASSERTION_TYPES] },
          expected: { type: "string" },
          ms: { type: "number" },
        },
      },
    },
  },
};

function snapshotSummary(snapshot: PageSnapshot | undefined): string {
  if (!snapshot) return "no snapshot available";
  return `URL ${snapshot.url}; title "${snapshot.title}"; ${snapshot.elements?.length ?? 0} element(s); ${snapshot.frames} frame(s)`;
}

function fallbackSteps(goal: string): TestStep[] {
  return [
    {
      kind: "note",
      instruction: `Explore the application to ${goal}`,
      text: goal,
    } as TestStep,
    {
      kind: "assertion",
      instruction: `Assert that ${goal} produces the expected result`,
      assertion: "textVisible",
      expected: extractQuotedValue(goal) ?? "expected result",
    } as TestStep,
  ];
}

function normalizeSteps(raw: unknown, goal: string, maxSteps: number): TestStep[] {
  const items = asArray(raw)
    .map((value) => asRecord(value))
    .filter((value): value is Record<string, unknown> => value !== null);
  const steps: TestStep[] = [];

  for (let index = 0; index < items.length && steps.length < maxSteps; index += 1) {
    const item = items[index];
    const instruction =
      asString(item.instruction) ||
      asString(item.text) ||
      asString(item.description) ||
      `Step ${index + 1}`;
    const requestedKind = asString(item.kind).toLowerCase();
    const kind = STEP_KINDS.has(requestedKind) ? (requestedKind as TestStep["kind"]) : classifyStepKind(instruction);
    const metadata = asRecord(item.metadata) ?? undefined;

    if (kind === "action") {
      const step: Record<string, unknown> = { kind: "action", instruction };
      if (asString(item.action)) step.action = asString(item.action);
      if (asString(item.target)) step.target = asString(item.target);
      if (asString(item.value)) step.value = asString(item.value);
      if (asString(item.key)) step.key = asString(item.key);
      if (metadata) step.metadata = metadata;
      if (item.optional === true) step.optional = true;
      steps.push(step as unknown as TestStep);
    } else if (kind === "assertion") {
      const step: Record<string, unknown> = { kind: "assertion", instruction };
      const assertion = asString(item.assertion);
      step.assertion = ASSERTION_TYPES.has(assertion) ? assertion : inferAssertionType(instruction);
      const expected = asString(item.expected) || extractQuotedValue(instruction);
      if (expected) step.expected = expected;
      if (asString(item.target)) step.target = asString(item.target);
      if (metadata) step.metadata = metadata;
      if (item.optional === true) step.optional = true;
      steps.push(step as unknown as TestStep);
    } else if (kind === "wait") {
      const step: Record<string, unknown> = { kind: "wait", instruction };
      const ms = asNumber(item.ms, NaN);
      step.ms = Number.isFinite(ms) ? ms : 500;
      if (asString(item.condition)) step.condition = asString(item.condition);
      if (metadata) step.metadata = metadata;
      if (item.optional === true) step.optional = true;
      steps.push(step as unknown as TestStep);
    } else {
      const step: Record<string, unknown> = { kind: "note", instruction };
      step.text = asString(item.text) || instruction;
      if (metadata) step.metadata = metadata;
      if (item.optional === true) step.optional = true;
      steps.push(step as unknown as TestStep);
    }
  }

  if (!steps.some((step) => step.kind === "assertion")) {
    steps.push({
      kind: "assertion",
      instruction: `Assert that ${goal} produces the expected result`,
      assertion: "textVisible",
      expected: extractQuotedValue(goal) ?? "expected result",
    } as TestStep);
  }
  if (steps.length === 0) steps.push(...fallbackSteps(goal));
  return steps.slice(0, maxSteps);
}

/** Converts natural-language requests into validated test scenarios. */
export class HeuristicPlanner implements TestPlanner {
  private readonly provider: AIProvider;

  constructor(provider: AIProvider) {
    this.provider = provider;
  }

  /** The exact request sent to the model; also used by `ai generate --prompt-only`. */
  buildCompletionRequest(request: PlannerRequest): AICompletionRequest {
    const baseUrl = request.context?.baseUrl;
    const maxSteps = Math.min(Math.max(request.maxSteps ?? 20, 1), 20);
    const hints: string[] = request.context?.hints ?? [];
    return {
      task: "plan",
      system:
        "You are a QA test planner. Convert the user's natural-language task into a JSON test scenario. " +
        "Return goal, name, description, tags, and a steps array. Each step has a kind (action, assertion, wait or note), " +
        "an instruction, and optionally action, target, value, assertion, expected or ms. " +
        "Always include at least one assertion step and keep steps short and independently executable.",
      prompt: [
        `Task: ${request.task}`,
        `Base URL: ${baseUrl ?? "(not specified)"}`,
        `Snapshot summary: ${snapshotSummary(request.context?.snapshot)}`,
        ...hints.map((hint) => `Context hint: ${hint}`),
        `Max steps: ${maxSteps}`,
        "Return JSON with goal, name, description, tags and steps.",
      ].join("\n"),
      jsonSchema: JSON_SCHEMA,
      temperature: 0.2,
      hints: {
        baseUrl,
        maxSteps,
        hints,
        snapshotSummary: snapshotSummary(request.context?.snapshot),
      },
    };
  }

  /**
   * Normalize raw model output into a validated scenario. Exposed so
   * `ai generate --from-response` can accept a reply produced elsewhere.
   */
  fromModelOutput(output: unknown, task: string, maxSteps = 20): TestScenario {
    const record = asRecord(output) ?? {};
    const goal = asString(record.goal) || task;
    const createdAt = asString(record.createdAt) || nowIso();
    const tags = [...new Set(asArray(record.tags).map((tag) => asString(tag)).filter(Boolean))];
    const rawSteps = record.steps !== undefined ? record.steps : fallbackSteps(goal);
    const metadata = asRecord(record.metadata);
    const limit = Math.min(Math.max(maxSteps, 1), 20);

    return {
      id: asString(record.id) || newId("scenario"),
      name: titleCase(asString(record.name) || goal, 60),
      description: asString(record.description) || `Generated from the natural-language task: ${goal}`,
      goal,
      tags,
      steps: normalizeSteps(rawSteps, goal, limit),
      source: "natural-language",
      createdAt,
      ...(metadata ? { metadata } : {}),
    };
  }

  async plan(request: PlannerRequest): Promise<TestScenario> {
    const completionRequest = this.buildCompletionRequest(request);
    let output: unknown;
    try {
      output = await this.provider.completeJson<unknown>(completionRequest);
    } catch {
      // A remote provider may be configured but unreachable; stay offline-capable.
      output = await new LocalAIProvider(this.provider.model).completeJson<unknown>(completionRequest);
    }
    return this.fromModelOutput(output, request.task, request.maxSteps);
  }
}
