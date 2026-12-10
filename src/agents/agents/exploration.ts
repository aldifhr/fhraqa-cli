import { z } from "zod";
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

export interface ExplorationInput {
  url: string;
  task: string;
  maxSteps?: number;
}

export interface ExplorationFinding {
  severity: string;
  title: string;
  detail: string;
  url: string;
}

export interface ExplorationOutput {
  summary: string;
  urls: string[];
  findings: ExplorationFinding[];
}

export const explorationInputSchema = z.object({
  url: z.string().min(1),
  task: z.string().min(1),
  maxSteps: z.number().int().positive().optional(),
});

export const explorationFindingSchema = z.object({
  severity: z.string(),
  title: z.string(),
  detail: z.string(),
  url: z.string(),
});

export const explorationOutputSchema = z.object({
  summary: z.string(),
  urls: z.array(z.string()),
  findings: z.array(explorationFindingSchema),
});

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Summarises observations already gathered during a browser exploration. */
export class ExplorationAgent implements Agent<ExplorationInput, ExplorationOutput> {
  readonly id = "exploration" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["exploration.summarise", "exploration.findings"] as const;
  readonly inputSchema = explorationInputSchema;
  readonly outputSchema = explorationOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: ExplorationInput, context: AgentContext): Promise<AgentResult<ExplorationOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`ExplorationAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const limit = Math.min(Math.max(value.maxSteps ?? 10, 1), 40);

    const urls = [value.url, context.snapshot?.url ?? ""]
      .map((url) => url.trim())
      .filter((url, index, all) => url.length > 0 && all.indexOf(url) === index);

    const findings: ExplorationFinding[] = [];
    for (const entry of context.consoleEntries ?? []) {
      const record = isRecord(entry) ? entry : {};
      if (asString(record.type).toLowerCase() !== "error") continue;
      findings.push({
        severity: "medium",
        title: "Console error",
        detail: asString(record.text, "Empty console error entry."),
        url: value.url,
      });
    }
    for (const entry of context.networkEntries ?? []) {
      const record = isRecord(entry) ? entry : {};
      const status = Number(record.status ?? 0);
      if (!Number.isFinite(status) || status < 400) continue;
      findings.push({
        severity: status >= 500 ? "high" : "medium",
        title: `HTTP ${status} response`,
        detail: `${asString(record.method, "GET")} ${asString(record.url, value.url)} returned ${status}.`,
        url: asString(record.url, value.url),
      });
    }
    for (const element of context.snapshot?.elements ?? []) {
      if (!element.visible) continue;
      const tag = (element.tag ?? "").toLowerCase();
      if (tag === "img" && !asString(element.attributes?.alt).trim()) {
        findings.push({
          severity: "low",
          title: `Image without alternative text: ${element.ref}`,
          detail: `Image ${element.ref} has no alt attribute, so screen readers cannot describe it.`,
          url: value.url,
        });
      } else if ((tag === "button" || element.role === "button") && !asString(element.name).trim() && !asString(element.text).trim()) {
        findings.push({
          severity: "medium",
          title: `Button without an accessible name: ${element.ref}`,
          detail: `Button ${element.ref} exposes no name or accessible label.`,
          url: value.url,
        });
      }
    }

    const capped = findings.slice(0, limit);
    const deterministic: ExplorationOutput = {
      summary: `Explored ${urls.length} page(s) for "${value.task}" and recorded ${capped.length} finding(s).`,
      urls,
      findings: capped,
    };

    const request: AICompletionRequest = {
      task: "explore",
      system:
        "You are an exploration agent. Summarise the supplied observations without inventing pages or findings. Return JSON only.",
      prompt: `Task: ${value.task}\nURL: ${value.url}\n${snapshotSummary(context)}`,
      temperature: 0.2,
      hints: {
        pages: urls.map((url) => ({ url })),
        findings: capped,
        maxSteps: limit,
      },
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request);
    const output = resolved.output;
    const log = [
      makeLog("info", `ExplorationAgent recorded ${capped.length} finding(s) across ${urls.length} page(s).`, {
        url: value.url,
        maxSteps: limit,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context, {
      memoryKinds: ["context", "navigation"],
      extra: output.findings.map((finding) => ({ kind: "reasoning" as const, summary: `${finding.severity}: ${finding.title}` })),
    });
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
