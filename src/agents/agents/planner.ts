import { z } from "zod";
import { HeuristicPlanner } from "../../ai/planner.js";
import type { AIProvider } from "../../ai/types.js";
import { FhraqaError } from "../../utils/errors.js";
import { nowIso } from "../../utils/id.js";
import {
  buildResult,
  collectEvidence,
  formatIssues,
  makeLog,
} from "../registry.js";
import type { Agent, AgentContext, AgentResult } from "../types.js";

export interface PlannerAgentInput {
  task: string;
  baseUrl?: string;
  maxSteps?: number;
}

export const plannerStepSchema = z.object({
  kind: z.enum(["action", "assertion", "wait", "note"]),
  instruction: z.string().min(1),
  action: z.string().optional(),
  target: z.string().optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  assertion: z.string().optional(),
  expected: z.string().optional(),
  ms: z.number().optional(),
  text: z.string().optional(),
  optional: z.boolean().optional(),
});

export const plannerOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  goal: z.string(),
  tags: z.array(z.string()),
  steps: z.array(plannerStepSchema).min(2),
  source: z.literal("natural-language"),
  createdAt: z.string(),
});

export type PlannerAgentOutput = z.infer<typeof plannerOutputSchema>;

export const plannerInputSchema = z.object({
  task: z.string().min(1),
  baseUrl: z.string().optional(),
  maxSteps: z.number().int().positive().optional(),
});

/** Converts a natural-language task into a validated, executable scenario. */
export class PlannerAgent implements Agent<PlannerAgentInput, PlannerAgentOutput> {
  readonly id = "planner" as const;
  readonly version = "1.0.0";
  readonly capabilities = ["plan.create", "plan.validate"] as const;
  readonly inputSchema = plannerInputSchema;
  readonly outputSchema = plannerOutputSchema;

  constructor(private readonly provider?: AIProvider) {}

  async run(input: PlannerAgentInput, context: AgentContext): Promise<AgentResult<PlannerAgentOutput>> {
    const startedAt = nowIso();
    const validated = this.inputSchema.safeParse(input);
    if (!validated.success) {
      throw new FhraqaError(`PlannerAgent input validation failed: ${formatIssues(validated.error.issues)}`, {
        code: "AGENT_INPUT_VALIDATION_ERROR",
      });
    }
    const value = validated.data;
    const provider = this.provider;
    const planner = new HeuristicPlanner(
      provider ?? {
        name: "local",
        model: "fhraqa-local-1",
        isConfigured: () => true,
        completeJson: async () => {
          throw new FhraqaError("No provider configured for the planner agent.", {
            code: "AGENT_PROVIDER_MISSING",
          });
        },
      },
    );

    const scenario = await planner.plan({
      task: value.task,
      context: {
        ...(value.baseUrl ?? context.baseUrl ? { baseUrl: value.baseUrl ?? context.baseUrl } : {}),
        ...(context.snapshot ? { snapshot: context.snapshot } : {}),
      },
      ...(value.maxSteps ? { maxSteps: value.maxSteps } : {}),
    });

    const output = this.outputSchema.parse({
      id: scenario.id,
      name: scenario.name,
      description: scenario.description ?? `Generated from: ${scenario.goal}`,
      goal: scenario.goal,
      tags: scenario.tags,
      steps: scenario.steps,
      source: "natural-language",
      createdAt: scenario.createdAt,
    });

    const log = [
      makeLog("info", `PlannerAgent produced ${output.steps.length} step(s) for "${value.task}".`, {
        assertions: output.steps.filter((step) => step.kind === "assertion").length,
      }),
      makeLog("info", "Scenario output schema-validated.", { provider: provider?.name ?? "local" }),
    ];
    const evidence = await collectEvidence(context, {
      extra: [
        {
          kind: "reasoning",
          summary: `Planned ${output.steps.length} step(s); ${output.steps.filter((s) => s.kind === "assertion").length} assertion(s).`,
        },
      ],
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
