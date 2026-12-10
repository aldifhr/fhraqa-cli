import { z } from "zod";
import type { AICompletionRequest, AIProvider } from "../../ai/types.js";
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

export type FailureCategory =
  | "application-defect"
  | "assertion-failure"
  | "locator-failure"
  | "network-failure"
  | "browser-failure"
  | "infrastructure-failure"
  | "timeout"
  | "test-instability";

export interface FailureClassificationInput {
  error: string;
  stepKind?: string;
  snapshotSummary?: string;
}

export interface FailureClassificationOutput {
  category: FailureCategory;
  confidence: number;
  reasoning: string;
  recoverable: boolean;
}

export const failureClassificationInputSchema = z.object({
  error: z.string().min(1),
  stepKind: z.string().optional(),
  snapshotSummary: z.string().optional(),
});

export const failureClassificationOutputSchema = z.object({
  category: z.enum([
    "application-defect",
    "assertion-failure",
    "locator-failure",
    "network-failure",
    "browser-failure",
    "infrastructure-failure",
    "timeout",
    "test-instability",
  ]),
  confidence: z.number(),
  reasoning: z.string(),
  recoverable: z.boolean(),
});

interface ClassificationRule {
  pattern: RegExp;
  category: FailureCategory;
  confidence: number;
  recoverable: boolean;
  reason: string;
}

const NON_ASSERTION_FAILURE = /locator|selector|timeout|timed out|network|net::|browser|crash|stale|detach|403|404|500/i;

/** Ordered rules; the first match wins so classification stays deterministic. */
const RULES: ClassificationRule[] = [
  {
    pattern: /\bassert(?:ion)?\b|expected .* (?:to be|to equal|but got)|verification failed|mismatch|should (?:be|have)/i,
    category: "assertion-failure",
    confidence: 0.95,
    recoverable: false,
    reason: "The error describes a mismatch between expected and observed state.",
  },
  {
    pattern: /uncaught|exception|typeerror|referenceerror|javascript error|console error|\b500\b|internal server error/i,
    category: "application-defect",
    confidence: 0.9,
    recoverable: false,
    reason: "The error indicates a defect in the application rather than the test.",
  },
  {
    pattern: /locator|selector|strict mode|not found|no element|detached|stale|ambiguous|ref@|cannot find/i,
    category: "locator-failure",
    confidence: 0.88,
    recoverable: true,
    reason: "The target element could not be resolved reliably.",
  },
  {
    pattern: /net::|network|econnrefused|enotfound|failed to fetch|socket|dns/i,
    category: "network-failure",
    confidence: 0.86,
    recoverable: true,
    reason: "The browser could not complete a network request.",
  },
  {
    pattern: /browser|page crashed|target closed|context closed|playwright|webdriver/i,
    category: "browser-failure",
    confidence: 0.82,
    recoverable: false,
    reason: "The browser session itself failed.",
  },
  {
    pattern: /grid|hub|docker|certificate|connection refused|proxy|registry/i,
    category: "infrastructure-failure",
    confidence: 0.8,
    recoverable: false,
    reason: "The failure originates in test infrastructure.",
  },
  {
    pattern: /timeout|timed out|deadline|exceeded/i,
    category: "timeout",
    confidence: 0.85,
    recoverable: true,
    reason: "An operation exceeded its allotted time.",
  },
];

/** Classifies a failure without ever marking an assertion failure recoverable. */
export class FailureClassificationAgent implements Agent<FailureClassificationInput, FailureClassificationOutput> {
  readonly id = "failureClassification" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["failure.classify", "failure.recoverability"] as const;
  readonly inputSchema = failureClassificationInputSchema;
  readonly outputSchema = failureClassificationOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: FailureClassificationInput, context: AgentContext): Promise<AgentResult<FailureClassificationOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`FailureClassificationAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const error = value.error.trim();
    const lower = error.toLowerCase();
    const snapshotText = value.snapshotSummary ?? snapshotSummary(context);

    let deterministic: FailureClassificationOutput;
    if (value.stepKind === "assertion" && !NON_ASSERTION_FAILURE.test(error)) {
      deterministic = {
        category: "assertion-failure",
        confidence: 0.95,
        reasoning: `Step kind is assertion and the error "${error.slice(0, 120)}" indicates an assertion mismatch.`,
        recoverable: false,
      };
    } else {
      const match = RULES.find((rule) => rule.pattern.test(error));
      if (match) {
        deterministic = {
          category: match.category,
          confidence: match.confidence,
          reasoning: `${match.reason} Error: "${error.slice(0, 120)}".`,
          recoverable: match.recoverable,
        };
      } else if (/console error|exception/i.test(snapshotText)) {
        deterministic = {
          category: "application-defect",
          confidence: 0.6,
          reasoning: "No direct classification matched, but the page snapshot reports an application error.",
          recoverable: false,
        };
      } else {
        deterministic = {
          category: "test-instability",
          confidence: 0.5,
          reasoning: `No specific failure pattern matched "${error.slice(0, 120)}"; treated as test instability.`,
          recoverable: true,
        };
      }
    }

    if (deterministic.category === "assertion-failure") deterministic.recoverable = false;

    const request: AICompletionRequest = {
      task: "classify",
      system:
        "You are a failure classification agent. Categorise the error using only the supplied categories. " +
        "Never mark an assertion failure as recoverable. Return JSON only.",
      prompt: `Error: ${error}\nStep kind: ${value.stepKind ?? "(unknown)"}\n${snapshotText}`,
      temperature: 0,
      hints: {
        error,
        stepKind: value.stepKind,
        snapshotSummary: snapshotText,
      },
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request);
    const output = resolved.output;
    // Safety invariant: an assertion failure can never be recoverable, even if a provider disagrees.
    if (output.category === "assertion-failure") output.recoverable = false;

    const log = [
      makeLog("info", `FailureClassificationAgent categorised the error as ${output.category}.`, {
        category: output.category,
        recoverable: output.recoverable,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context, { memoryKinds: ["failure"] });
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
