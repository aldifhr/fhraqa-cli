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

export interface LocatorInput {
  instruction: string;
  targetHint?: string;
}

export interface LocatorCandidate {
  ref?: string;
  selector?: string;
  name?: string;
  role?: string;
  confidence: number;
}

export interface LocatorOutput {
  ref?: string;
  selector?: string;
  confidence: number;
  candidates: LocatorCandidate[];
  reasoning: string;
}

export const locatorInputSchema = z.object({
  instruction: z.string().min(1),
  targetHint: z.string().optional(),
});

export const locatorCandidateSchema = z.object({
  ref: z.string().optional(),
  selector: z.string().optional(),
  name: z.string().optional(),
  role: z.string().optional(),
  confidence: z.number(),
});

export const locatorOutputSchema = z.object({
  ref: z.string().optional(),
  selector: z.string().optional(),
  confidence: z.number(),
  candidates: z.array(locatorCandidateSchema),
  reasoning: z.string(),
});

const round = (value: number): number => Math.round(value * 100) / 100;

/** Resolves natural-language element instructions against a page snapshot. */
export class LocatorAgent implements Agent<LocatorInput, LocatorOutput> {
  readonly id = "locator" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["locator.resolve", "locator.rank", "locator.cache"] as const;
  readonly inputSchema = locatorInputSchema;
  readonly outputSchema = locatorOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: LocatorInput, context: AgentContext): Promise<AgentResult<LocatorOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`LocatorAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const elements = context.snapshot?.elements ?? [];
    const query = [value.instruction, value.targetHint].filter(Boolean).join(" ").trim();
    const scored = elements
      .map((element, index) => ({ element, index, score: scoreElement(query, element) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);

    const deterministic: LocatorOutput = {
      ...(scored[0]?.element.ref ? { ref: scored[0].element.ref } : {}),
      ...(scored[0] ? { selector: scored[0].element.selector ?? scored[0].element.ref } : {}),
      confidence: round(scored[0]?.score ?? 0),
      candidates: scored.slice(0, 5).map((item) => ({
        ...(item.element.ref ? { ref: item.element.ref } : {}),
        ...(item.element.selector ? { selector: item.element.selector } : {}),
        ...(item.element.name ? { name: item.element.name } : {}),
        ...(item.element.role ? { role: item.element.role } : {}),
        confidence: round(item.score),
      })),
      reasoning: scored[0]
        ? `Ranked ${elements.length} element(s) for "${query}"; best match ${scored[0].element.ref} scored ${round(scored[0].score).toFixed(2)}.`
        : `No element candidates were available for "${query}".`,
    };

    if (context.memory) {
      try {
        const snapshotRef = context.snapshot?.url ?? context.baseUrl ?? "no-snapshot";
        const cached = await context.memory.getCachedLocator(query, snapshotRef);
        if (cached && isRecord(cached.value)) {
          const cachedSelector = typeof cached.value.selector === "string" ? cached.value.selector : undefined;
          const cachedConfidence =
            typeof cached.value.confidence === "number" ? cached.value.confidence : cached.confidence;
          if (cachedSelector && cachedConfidence >= deterministic.confidence) {
            deterministic.selector = cachedSelector;
            deterministic.confidence = round(cachedConfidence);
            deterministic.reasoning += ` Reused cached locator v${cached.version}.`;
          }
        }
      } catch {
        // Memory is an optimisation; scoring remains authoritative.
      }
    }

    const request: AICompletionRequest = {
      task: "resolve",
      system:
        "You are a locator agent. Choose the element that best matches the instruction. " +
        "Return only JSON matching the provided schema.",
      prompt: `Instruction: ${value.instruction}\nTarget hint: ${value.targetHint ?? "(none)"}\n${snapshotSummary(context)}`,
      temperature: 0,
      hints: {
        instruction: value.instruction,
        targetHint: value.targetHint,
        candidates: elements,
        snapshotSummary: snapshotSummary(context),
      },
    };

    const adapt = (response: unknown, fallback: LocatorOutput): unknown => {
      if (!isRecord(response)) return fallback;
      const adapted: Record<string, unknown> = { ...fallback, ...response };
      if (Array.isArray(response.candidates)) {
        adapted.candidates = response.candidates.map((candidate, index) => {
          if (!isRecord(candidate)) return candidate;
          return {
            ref: typeof candidate.ref === "string" ? candidate.ref : undefined,
            selector: typeof candidate.selector === "string" ? candidate.selector : undefined,
            name: typeof candidate.name === "string" ? candidate.name : undefined,
            role: typeof candidate.role === "string" ? candidate.role : undefined,
            confidence:
              typeof candidate.confidence === "number" ? round(candidate.confidence) : round(1 / (index + 1)),
          };
        });
      }
      if (typeof adapted.confidence === "number") adapted.confidence = round(adapted.confidence);
      return adapted;
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request, adapt);
    const log = [
      makeLog("info", `LocatorAgent ranked ${elements.length} element(s) for "${query}".`, {
        instruction: value.instruction,
        candidates: deterministic.candidates.length,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];

    const evidence = await collectEvidence(context, { memoryKinds: ["locator", "context"] });
    const result = buildResult({
      agent: this.id,
      version: this.version,
      output: resolved.output,
      evidence,
      log,
      startedAt,
    });

    if (context.memory && resolved.output.selector && resolved.output.confidence > 0) {
      try {
        await context.memory.cacheLocator(
          query,
          context.snapshot?.url ?? context.baseUrl ?? "no-snapshot",
          resolved.output.selector,
          resolved.output.confidence,
          [
            `instruction: ${value.instruction}`,
            `confidence: ${resolved.output.confidence}`,
            ...evidence.map((item) => item.summary),
          ],
        );
      } catch {
        // Caching is best effort and must never fail a resolution.
      }
    }
    return result;
  }
}
