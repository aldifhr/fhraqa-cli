import { FhraqaError, toErrorMessage } from "../utils/errors.js";
import { newId, nowIso } from "../utils/id.js";
import { formatIssues, isRecord, makeLog } from "./registry.js";
import type {
  Agent,
  AgentContext,
  AgentId,
  AgentOrchestrator,
  AgentRegistry,
  AgentRequest,
  AgentResult,
  WorkflowResult,
  WorkflowStep,
} from "./types.js";

interface RouteInfo {
  workflow: boolean;
  step?: number;
  dependsOn?: number[];
  reason?: string;
}

/**
 * Explicit orchestration: the caller names an agent or a workflow. No keyword,
 * text, regex or heuristic is ever used to decide which agent runs.
 */
export class ExplicitAgentOrchestrator implements AgentOrchestrator {
  readonly registry: AgentRegistry;

  constructor(registry: AgentRegistry) {
    this.registry = registry;
  }

  async execute(request: AgentRequest): Promise<WorkflowResult> {
    const hasAgent = request.agent !== undefined;
    const hasWorkflow = request.workflow !== undefined;
    if (hasAgent === hasWorkflow) {
      throw new FhraqaError(
        "Exactly one of 'agent' or 'workflow' must be provided. Routing is explicit and is never inferred from text.",
        { code: "AGENT_ROUTING_ERROR" },
      );
    }

    const startedAt = nowIso();
    const steps: WorkflowResult["steps"] = [];

    if (hasAgent) {
      const id = request.agent as AgentId;
      try {
        const result = await this.dispatch(id, request.input, request.context);
        steps.push({ index: 0, agent: id, result });
      } catch (error) {
        steps.push({ index: 0, agent: id, error: toErrorMessage(error) });
      }
    } else {
      const workflow = (request.workflow ?? []) as WorkflowStep[];
      const outputs: Array<unknown | undefined> = [];
      const succeeded: boolean[] = [];
      let aborted = false;

      for (let index = 0; index < workflow.length; index += 1) {
        const step = workflow[index];
        if (aborted) {
          steps.push({ index, label: step.label, agent: step.agent, skipped: true });
          succeeded[index] = false;
          continue;
        }

        const dependsOn = step.dependsOn ?? [];
        for (const dependency of dependsOn) {
          if (!Number.isInteger(dependency) || dependency < 0 || dependency >= index) {
            throw new FhraqaError(
              `Workflow step ${index} ('${step.agent}') has invalid dependsOn index ${dependency}; dependencies must reference earlier steps.`,
              { code: "WORKFLOW_DEPENDENCY_ERROR" },
            );
          }
        }

        if (dependsOn.some((dependency) => succeeded[dependency] !== true)) {
          steps.push({
            index,
            label: step.label,
            agent: step.agent,
            skipped: true,
            ...(step.optional ? {} : { error: `A dependency of step ${index} did not succeed.` }),
          });
          succeeded[index] = false;
          if (!step.optional) aborted = true;
          continue;
        }

        let input = step.input;
        if (dependsOn.length > 0) {
          const previous = dependsOn.map((dependency) => outputs[dependency] ?? null);
          input = isRecord(input) ? { ...input, previous } : { input, previous };
        }

        const agent = this.registry.get(step.agent);
        if (!agent) {
          const message = `Unknown agent '${step.agent}' in workflow step ${index}.`;
          steps.push({
            index,
            label: step.label,
            agent: step.agent,
            error: message,
            ...(step.optional ? { skipped: true } : {}),
          });
          succeeded[index] = false;
          if (!step.optional) aborted = true;
          continue;
        }

        try {
          const result = await this.runAgent(agent, step.agent, input, request.context, {
            workflow: true,
            step: index,
            dependsOn,
            reason: request.reason,
          });
          result.log.push(
            makeLog(
              "info",
              `Workflow step ${index} declared dependencies [${dependsOn.join(", ")}]; prior outputs were passed only under 'previous'.`,
              { step: index, dependsOn, label: step.label, optional: step.optional === true },
            ),
          );
          steps.push({ index, label: step.label, agent: step.agent, result });
          outputs[index] = result.output;
          succeeded[index] = true;
        } catch (error) {
          const message = toErrorMessage(error);
          steps.push({
            index,
            label: step.label,
            agent: step.agent,
            error: message,
            ...(step.optional ? { skipped: true } : {}),
          });
          succeeded[index] = false;
          if (!step.optional) aborted = true;
        }
      }
    }

    const finishedAt = nowIso();
    return {
      id: newId("workflow"),
      startedAt,
      finishedAt,
      steps,
      ok: !steps.some((step) => step.error !== undefined && step.skipped !== true),
    };
  }

  async dispatch<I, O>(id: AgentId, input: I, context: AgentContext): Promise<AgentResult<O>> {
    const agent = this.registry.get(id);
    if (!agent) {
      throw new FhraqaError(`Unknown agent '${id}'. Register it before dispatching.`, {
        code: "AGENT_NOT_FOUND",
      });
    }
    const result = await this.runAgent(agent, id, input, context, { workflow: false, reason: undefined });
    return result as AgentResult<O>;
  }

  private async runAgent(
    agent: Agent<unknown, unknown>,
    id: AgentId,
    input: unknown,
    context: AgentContext,
    route: RouteInfo,
  ): Promise<AgentResult<unknown>> {
    const inputValidation = agent.inputSchema.safeParse(input);
    if (!inputValidation.success) {
      throw new FhraqaError(
        `Agent '${id}' input validation failed: ${formatIssues(inputValidation.error.issues)}`,
        { code: "AGENT_INPUT_VALIDATION_ERROR" },
      );
    }

    const result = await agent.run(inputValidation.data, context);
    const outputValidation = agent.outputSchema.safeParse(result.output);
    if (!outputValidation.success) {
      throw new FhraqaError(
        `Agent '${id}' output validation failed: ${formatIssues(outputValidation.error.issues)}`,
        { code: "AGENT_OUTPUT_VALIDATION_ERROR" },
      );
    }

    const validated: AgentResult<unknown> = { ...result, output: outputValidation.data };
    validated.log.push(
      makeLog(
        "info",
        `Routing decision: explicitly selected agent '${id}'${route.workflow ? ` for workflow step ${route.step}` : ""}; no keyword or text matching was used.`,
        {
          agent: id,
          workflow: route.workflow,
          step: route.step,
          dependsOn: route.dependsOn ?? [],
          reason: route.reason,
        },
      ),
    );
    validated.log.push(
      makeLog("info", `Validation outcome: input and output passed schema validation for agent '${id}'.`, {
        inputValid: true,
        outputValid: true,
        version: agent.version,
      }),
    );
    return validated;
  }
}
