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

export interface BugInvestigationInput {
  finding: string;
  url: string;
  consoleErrors?: string[];
  failedRequests?: string[];
}

export interface BugInvestigationOutput {
  confirmed: boolean;
  reproduction: string[];
  evidence: string[];
  severity: "low" | "medium" | "high" | "critical";
  summary: string;
}

export const bugInvestigationInputSchema = z.object({
  finding: z.string().min(1),
  url: z.string(),
  consoleErrors: z.array(z.string()).optional(),
  failedRequests: z.array(z.string()).optional(),
});

export const bugInvestigationOutputSchema = z.object({
  confirmed: z.boolean(),
  reproduction: z.array(z.string()),
  evidence: z.array(z.string()),
  severity: z.enum(["low", "medium", "high", "critical"]),
  summary: z.string(),
});

/**
 * Analyses a suspicious behaviour, gathers evidence and produces reproduction
 * steps. Confirmation requires corroborating evidence from the live context;
 * a hunch alone is never reported as a confirmed bug.
 */
export class BugInvestigationAgent implements Agent<BugInvestigationInput, BugInvestigationOutput> {
  readonly id = "bugInvestigation" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["bug.investigate", "bug.reproduce", "bug.severity"] as const;
  readonly inputSchema = bugInvestigationInputSchema;
  readonly outputSchema = bugInvestigationOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: BugInvestigationInput, context: AgentContext): Promise<AgentResult<BugInvestigationOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`BugInvestigationAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const consoleErrors = value.consoleErrors ?? [];
    const failedRequests = value.failedRequests ?? [];
    const corroborating = consoleErrors.length + failedRequests.length;
    const pageContext = snapshotSummary(context);

    const reproduction = [
      `Open ${value.url} in a clean browser context.`,
      `Reproduce the reported behaviour: ${value.finding}`,
      "Observe the page and the browser console while performing the action.",
      corroborating > 0
        ? `Confirm the observed error: ${[...consoleErrors, ...failedRequests][0]?.slice(0, 160) ?? "error present"}.`
        : "Record the visible outcome (no console or network error was captured).",
    ];

    const deterministic: BugInvestigationOutput = {
      confirmed: corroborating > 0,
      reproduction,
      evidence: [
        `url: ${value.url}`,
        `finding: ${value.finding}`,
        `console errors: ${consoleErrors.length}`,
        `failed requests: ${failedRequests.length}`,
        pageContext,
      ],
      severity: failedRequests.length > 0 ? "high" : consoleErrors.length > 0 ? "medium" : "low",
      summary:
        corroborating > 0
          ? `Corroborated by ${corroborating} console/network error(s) while observing "${value.finding}".`
          : `Not yet confirmed: "${value.finding}" was reported but no console or network error corroborates it.`,
    };

    const request: AICompletionRequest = {
      task: "bug",
      system:
        "You are a bug investigation agent. Confirm only what evidence supports, list ordered reproduction steps, " +
        "assign severity and summarise. Return JSON only.",
      prompt: `Finding: ${value.finding}\nURL: ${value.url}\nConsole errors: ${consoleErrors.join(" | ") || "(none)"}\nFailed requests: ${failedRequests.join(" | ") || "(none)"}\n${pageContext}`,
      temperature: 0,
      hints: {
        finding: value.finding,
        url: value.url,
        consoleErrors,
        failedRequests,
        snapshotSummary: pageContext,
      },
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request);
    // Provider output may add steps, but it can never fabricate a confirmation
    // without corroborating evidence.
    const output: BugInvestigationOutput = {
      ...resolved.output,
      confirmed: deterministic.confirmed && resolved.output.confirmed,
      evidence: [...new Set([...deterministic.evidence, ...resolved.output.evidence])],
    };

    const log = [
      makeLog("info", `BugInvestigationAgent ${output.confirmed ? "confirmed" : "did not confirm"} the finding.`, {
        severity: output.severity,
        corroborating,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context, { memoryKinds: ["failure", "behavior"] });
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
