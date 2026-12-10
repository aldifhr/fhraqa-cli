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
} from "../registry.js";
import type { Agent, AgentContext, AgentResult } from "../types.js";

export interface DataExtractionInput {
  /** Field name -> plain-language description of what to extract. */
  schema: Record<string, string>;
  instruction: string;
}

export interface DataExtractionOutput {
  data: Record<string, unknown>;
  validated: boolean;
  issues: string[];
}

export const dataExtractionInputSchema = z.object({
  schema: z.record(z.string()),
  instruction: z.string().min(1),
});

export const dataExtractionOutputSchema = z.object({
  data: z.record(z.unknown()),
  validated: z.boolean(),
  issues: z.array(z.string()),
});

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

/**
 * Extracts structured data from the observed page snapshot and validates the
 * result against the requested schema. Values are only taken from the live
 * snapshot; missing fields are reported as issues rather than invented.
 */
export class DataExtractionAgent implements Agent<DataExtractionInput, DataExtractionOutput> {
  readonly id = "dataExtraction" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["data.extract", "data.validate"] as const;
  readonly inputSchema = dataExtractionInputSchema;
  readonly outputSchema = dataExtractionOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: DataExtractionInput, context: AgentContext): Promise<AgentResult<DataExtractionOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`DataExtractionAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const elements = context.snapshot?.elements ?? [];
    const data: Record<string, unknown> = {};
    const issues: string[] = [];

    for (const [field, description] of Object.entries(value.schema)) {
      const wanted = tokens(`${field} ${description}`);
      let best: { text: string; score: number } | null = null;
      for (const element of elements) {
        const haystack = [element.name, element.text, element.role, element.tag, element.attributes.placeholder]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        const score = wanted.filter((token) => haystack.includes(token)).length;
        if (score > 0 && (!best || score > best.score)) {
          best = { text: element.text ?? element.name ?? element.attributes.value ?? "", score };
        }
      }
      if (best && best.text.trim()) data[field] = best.text.trim();
      else issues.push(`No value found for "${field}" (${description}).`);
    }

    const deterministic: DataExtractionOutput = {
      data,
      validated: issues.length === 0,
      issues,
    };

    const request: AICompletionRequest = {
      task: "extract",
      system:
        "You are a data extraction agent. Extract only values present in the supplied page context. " +
        "Never invent values; report missing fields as issues. Return JSON only.",
      prompt: `Instruction: ${value.instruction}\nSchema: ${JSON.stringify(value.schema)}\nURL: ${context.snapshot?.url ?? "unknown"}\nElements: ${elements
        .slice(0, 40)
        .map((element) => `${element.role ?? element.tag} "${element.name ?? element.text ?? ""}"`)
        .join("; ")}`,
      temperature: 0,
      hints: { schema: value.schema, instruction: value.instruction, url: context.snapshot?.url },
    };

    const adapt = (response: unknown, fallback: DataExtractionOutput): unknown => {
      if (!isRecord(response) || !isRecord(response.data)) return fallback;
      return {
        data: { ...fallback.data, ...response.data },
        validated: response.validated === true && fallback.issues.length === 0,
        issues: Array.isArray(response.issues)
          ? response.issues.filter((issue): issue is string => typeof issue === "string")
          : fallback.issues,
      };
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request, adapt);
    const output = resolved.output;

    const log = [
      makeLog("info", `DataExtractionAgent extracted ${Object.keys(output.data).length}/${Object.keys(value.schema).length} field(s).`, {
        validated: output.validated,
        issues: output.issues.length,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context);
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
