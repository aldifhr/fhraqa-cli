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

export interface VisualAssertionInput {
  baseline?: string;
  current: string;
  instruction: string;
}

export interface VisualDifference {
  area: string;
  description: string;
  significant: boolean;
}

export interface VisualAssertionOutput {
  regression: boolean;
  severity: "none" | "low" | "medium" | "high";
  differences: VisualDifference[];
  reasoning: string;
}

export const visualAssertionInputSchema = z.object({
  baseline: z.string().optional(),
  current: z.string(),
  instruction: z.string().min(1),
});

export const visualDifferenceSchema = z.object({
  area: z.string(),
  description: z.string(),
  significant: z.boolean(),
});

export const visualAssertionOutputSchema = z.object({
  regression: z.boolean(),
  severity: z.enum(["none", "low", "medium", "high"]),
  differences: z.array(visualDifferenceSchema),
  reasoning: z.string(),
});

interface NoisePattern {
  pattern: RegExp;
  label: string;
}

/** Rendering artefacts that must never be reported as regressions. */
const NOISE_PATTERNS: NoisePattern[] = [
  { pattern: /\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?)?\b/gi, label: "timestamp" },
  { pattern: /\b\d{1,2}:\d{2}(?::\d{2})?\b/g, label: "timestamp" },
  { pattern: /\b(?:antialias(?:ing)?|subpixel|font[- ]?rendering|hinting)\b/gi, label: "antialiasing" },
  { pattern: /\b(?:cursor|caret|text[- ]cursor|blink(?:ing)?)\b/gi, label: "cursor" },
];

function withFlags(pattern: RegExp, flags: string): RegExp {
  return new RegExp(pattern.source, flags);
}

function noiseLabels(text: string): string[] {
  const found: string[] = [];
  for (const { pattern, label } of NOISE_PATTERNS) {
    const matcher = withFlags(pattern, pattern.flags.replace(/g/g, ""));
    if (matcher.test(text) && !found.includes(label)) found.push(label);
  }
  return found;
}

function normalizeVisual(text: string): string {
  let normalized = text;
  for (const { pattern, label } of NOISE_PATTERNS) {
    normalized = normalized.replace(withFlags(pattern, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`), `[${label}]`);
  }
  return normalized.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Compares visual descriptions while discarding known rendering noise. */
export class VisualAssertionAgent implements Agent<VisualAssertionInput, VisualAssertionOutput> {
  readonly id = "visualAssertion" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["visual.compare", "visual.noise-classification"] as const;
  readonly inputSchema = visualAssertionInputSchema;
  readonly outputSchema = visualAssertionOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: VisualAssertionInput, context: AgentContext): Promise<AgentResult<VisualAssertionOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`VisualAssertionAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const labels: string[] = [];
    for (const source of [value.baseline ?? "", value.current, value.instruction]) {
      for (const label of noiseLabels(source)) {
        if (!labels.includes(label)) labels.push(label);
      }
    }

    const differences: VisualDifference[] = labels.map((label) => ({
      area: "rendering-noise",
      description: `${label} detected; classified as insignificant rendering noise.`,
      significant: false,
    }));

    let regression = false;
    let severity: VisualAssertionOutput["severity"] = "none";
    if (!value.baseline) {
      differences.push({
        area: "baseline",
        description: "No baseline was provided; the visual comparison was skipped.",
        significant: false,
      });
    } else {
      const baseline = normalizeVisual(value.baseline);
      const current = normalizeVisual(value.current);
      if (baseline !== current) {
        regression = true;
        severity = "medium";
        differences.push({
          area: "content",
          description: "The current view differs from the baseline after rendering noise was normalised.",
          significant: true,
        });
        if (Math.abs(baseline.length - current.length) > 40) {
          severity = "high";
          differences.push({
            area: "layout",
            description: "The current view differs substantially in size from the baseline.",
            significant: true,
          });
        }
      }
    }

    const deterministic: VisualAssertionOutput = {
      regression,
      severity,
      differences,
      reasoning: !value.baseline
        ? `No baseline was supplied for "${value.instruction}"; no regression was reported.`
        : regression
          ? `A significant visual difference was found for "${value.instruction}"; ${labels.length} noise artefact(s) were ignored.`
          : `The current view matches the baseline for "${value.instruction}" after ignoring ${labels.length} noise artefact(s).`,
    };

    const request: AICompletionRequest = {
      task: "visual",
      system:
        "You are a visual assertion agent. Report only significant visual regressions. " +
        "Treat font antialiasing, timestamps and cursors as insignificant rendering noise. Return JSON only.",
      prompt: `Instruction: ${value.instruction}\nBaseline: ${value.baseline ?? "(none)"}\nCurrent: ${value.current}\n${snapshotSummary(context)}`,
      temperature: 0,
      hints: {
        baseline: value.baseline,
        current: value.current,
        instruction: value.instruction,
        noiseLabels: labels,
      },
    };

    const resolved = await resolveOutput(this.outputSchema, deterministic, this.provider, request);
    const log = [
      makeLog("info", `VisualAssertionAgent compared the current view with ${value.baseline ? "a baseline" : "no baseline"}: regression=${deterministic.regression}.`, {
        severity: deterministic.severity,
        noiseLabels: labels,
      }),
      makeLog("info", `Provider ${resolved.usedProvider ? "response was" : "was not"} used; ${resolved.validation}.`, {
        usedProvider: resolved.usedProvider,
      }),
    ];
    const evidence = await collectEvidence(context, {
      extra: [
        { kind: "screenshot", summary: `Current view: ${value.current}` },
        ...(value.baseline ? [{ kind: "reasoning" as const, summary: `Baseline: ${value.baseline}` }] : []),
      ],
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
