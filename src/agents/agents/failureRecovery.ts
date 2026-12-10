import { z } from "zod";
import { scoreElement } from "../../ai/localProvider.js";
import type { AICompletionRequest, AIProvider } from "../../ai/types.js";
import { FhraqaError } from "../../utils/errors.js";
import { nowIso } from "../../utils/id.js";
import {
  buildResult,
  collectEvidence,
  formatIssues,
  isRecord,
  makeLog,
  resolveOutput,
  snapshotSummary,
} from "../registry.js";
import type { Agent, AgentContext, AgentResult } from "../types.js";

export interface FailureRecoveryInput {
  intent: string;
  failedSelector?: string;
  classification: string;
}

export interface FailureRecoveryOutput {
  selector?: string;
  ref?: string;
  confidence: number;
  reasoning: string;
  strategy: string;
  preserveExpectation: true;
}

export const failureRecoveryInputSchema = z.object({
  intent: z.string().min(1),
  failedSelector: z.string().optional(),
  classification: z.string().min(1),
});

export const failureRecoveryOutputSchema = z.object({
  selector: z.string().optional(),
  ref: z.string().optional(),
  confidence: z.number(),
  reasoning: z.string(),
  strategy: z.string(),
  preserveExpectation: z.literal(true),
});

const NON_RECOVERABLE = new Set(["application-defect", "assertion-failure"]);
const round = (value: number): number => Math.round(value * 100) / 100;

/** Proposes replacement locators only for recoverable, locator-shaped failures. */
export class FailureRecoveryAgent implements Agent<FailureRecoveryInput, FailureRecoveryOutput> {
  readonly id = "failureRecovery" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["recovery.locator", "recovery.refuse", "recovery.expectation-preservation"] as const;
  readonly inputSchema = failureRecoveryInputSchema;
  readonly outputSchema = failureRecoveryOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: FailureRecoveryInput, context: AgentContext): Promise<AgentResult<FailureRecoveryOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`FailureRecoveryAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;

    if (NON_RECOVERABLE.has(value.classification)) {
      const output: FailureRecoveryOutput = {
        confidence: 0,
        reasoning: `Recovery refused for classification "${value.classification}"; changing a locator cannot fix an application defect or an assertion mismatch.`,
        strategy: "refuse",
        preserveExpectation: true,
      };
      const evidence = await collectEvidence(context, { memoryKinds: ["failure"] });
      return buildResult({
        agent: this.id,
        version: this.version,
        output,
        evidence,
        log: [
          makeLog("warn", `FailureRecoveryAgent refused recovery for "${value.classification}".`, {
            classification: value.classification,
            strategy: "refuse",
          }),
          makeLog("info", "Deterministic refusal output schema-validated; provider was not consulted.", {
            usedProvider: false,
          }),
        ],
        startedAt,
      });
    }

    const elements = context.snapshot?.elements ?? [];
    const failedWords = (value.failedSelector ?? "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[^a-zA-Z0-9\s-]/g, " ")
      .replace(/[-_]+/g, " ")
      .trim();
    const query = [value.intent, failedWords].filter(Boolean).join(" ").trim();
    const scored = elements
      .map((element, index) => ({ element, index, score: scoreElement(query, element) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
    const best = scored[0];

    const deterministic: FailureRecoveryOutput = {
      confidence: round(best?.score ?? 0),
      reasoning: best
        ? `Re-scored ${elements.length} element(s) for "${query}"; candidate ${best.element.ref} scored ${round(best.score).toFixed(2)}.`
        : `No replacement locator was found for "${query}".`,
      strategy: best ? "rescore-snapshot" : "none",
      preserveExpectation: true,
    };
    if (best && best.score > 0) {
      deterministic.selector = best.element.selector ?? best.element.ref;
      deterministic.ref = best.element.ref;
    }

    if (context.memory && (!best || best.score < 0.2)) {
      try {
        const cached = await context.memory.getCachedLocator(
          query,
          context.snapshot?.url ?? context.baseUrl ?? "no-snapshot",
        );
        if (cached && isRecord(cached.value) && typeof cached.value.selector === "string") {
          deterministic.selector = cached.value.selector;
          deterministic.confidence = round(
            typeof cached.value.confidence === "number" ? cached.value.confidence : cached.confidence,
          );
          deterministic.strategy = "memory-cache";
          deterministic.reasoning += ` Reused cached locator v${cached.version}.`;
        }
      } catch {
        // Memory is optional; the snapshot remains authoritative.
      }
    }

    const request: AICompletionRequest = {
      task: "recover",
      system:
        "You are a failure recovery agent. Suggest only a replacement locator. " +
        "Never change or weaken the original assertion. Return JSON only.",
      prompt: `Intent: ${value.intent}\nFailed selector: ${value.failedSelector ?? "(none)"}\nClassification: ${value.classification}\n${snapshotSummary(context)}`,
      temperature: 0,
      hints: {
        instruction: query,
        candidates: elements,
        failedSelector: value.failedSelector,
        snapshotSummary: snapshotSummary(context),
      },
    };

    const adapt = (response: unknown, fallback: FailureRecoveryOutput): unknown => {
      if (!isRecord(response)) return fallback;
      const adapted: Record<string, unknown> = { ...fallback, ...response };
      adapted.preserveExpectation = true;
      adapted.confidence = round(typeof adapted.confidence === "number" ? adapted.confidence : 0);
      return adapted;
    };
    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request, adapt);
    const output = resolved.output;
    output.preserveExpectation = true;

    const log = [
      makeLog("info", `FailureRecoveryAgent used strategy "${output.strategy}" with confidence ${output.confidence}.`, {
        classification: value.classification,
        strategy: output.strategy,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context, { memoryKinds: ["recovery", "locator"] });
    return buildResult({
      agent: this.id,
      version: this.version,
      output,
      evidence,
      log,
      startedAt,
    });
  }
}
