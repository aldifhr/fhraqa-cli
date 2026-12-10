import { z } from "zod";
import { SnapshotAssertionEvaluator } from "../../ai/assertionEvaluator.js";
import type { AICompletionRequest, AIProvider, AssertionStep } from "../../ai/types.js";
import type { BrowserPage } from "../../browser/types.js";
import { FhraqaError } from "../../utils/errors.js";
import { nowIso } from "../../utils/id.js";
import {
  buildResult,
  collectEvidence,
  formatIssues,
  makeLog,
  resolveOutput,
  snapshotSummary,
} from "../registry.js";
import type { Agent, AgentContext, AgentResult } from "../types.js";

export interface AssertionInput {
  instruction: string;
  type?: string;
  expected?: string;
}

export interface AssertionOutput {
  passed: boolean;
  actual: string;
  expected?: string;
  reasoning: string;
  evidence: string[];
}

export const assertionInputSchema = z.object({
  instruction: z.string().min(1),
  type: z.string().optional(),
  expected: z.string().optional(),
});

export const assertionOutputSchema = z.object({
  passed: z.boolean(),
  actual: z.string(),
  expected: z.string().optional(),
  reasoning: z.string(),
  evidence: z.array(z.string()),
});

/** Evaluates a single assertion against the current page snapshot. */
export class AssertionAgent implements Agent<AssertionInput, AssertionOutput> {
  readonly id = "assertion" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["assertion.evaluate", "assertion.evidence"] as const;
  readonly inputSchema = assertionInputSchema;
  readonly outputSchema = assertionOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: AssertionInput, context: AgentContext): Promise<AgentResult<AssertionOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`AssertionAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const snapshot = context.snapshot;

    let deterministic: AssertionOutput;
    if (snapshot) {
      const step: AssertionStep = {
        kind: "assertion",
        instruction: value.instruction,
        ...(value.type ? { assertion: value.type as AssertionStep["assertion"] } : {}),
        ...(value.expected ? { expected: value.expected } : {}),
      };
      // The evaluator only reads the snapshot; the page argument is intentionally unused.
      const outcome = await new SnapshotAssertionEvaluator().evaluate({} as BrowserPage, step, snapshot);
      deterministic = {
        passed: outcome.passed,
        actual: outcome.actual,
        ...(outcome.expected !== undefined ? { expected: outcome.expected } : {}),
        reasoning: outcome.reasoning,
        evidence: outcome.evidence,
      };
    } else {
      deterministic = {
        passed: false,
        actual: "",
        ...(value.expected ? { expected: value.expected } : {}),
        reasoning: "No page snapshot was available, so the assertion could not be confirmed.",
        evidence: [],
      };
    }

    const request: AICompletionRequest = {
      task: "assert",
      system:
        "You are an assertion agent. Decide whether the expected state is present. " +
        "Return only JSON matching the provided schema and never invent page evidence.",
      prompt: `Instruction: ${value.instruction}\nExpected: ${value.expected ?? "(infer)"}\n${snapshotSummary(context)}`,
      temperature: 0,
      hints: {
        expected: value.expected,
        snapshot: snapshotSummary(context),
        actual: deterministic.actual,
        evidence: deterministic.evidence,
      },
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request);
    const log = [
      makeLog("info", `AssertionAgent evaluated "${value.instruction}" against the snapshot: ${deterministic.passed ? "passed" : "failed"}.`, {
        type: value.type ?? "inferred",
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context, {
      extra: resolved.output.evidence.map((summary) => ({ kind: "reasoning" as const, summary })),
    });
    return buildResult({
      agent: this.id,
      version: this.version,
      output: resolved.output,
      evidence,
      log,
      startedAt,
    });
  }
}
