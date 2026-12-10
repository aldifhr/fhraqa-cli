import type { FhraqaConfig } from "@fhraqa/config";
import type { AIMemory } from "../ai/memory.js";
import type { AIProvider } from "../ai/types.js";
import { LocatorAgent } from "./agents/locator.js";
import { AssertionAgent } from "./agents/assertion.js";
import { VisualAssertionAgent } from "./agents/visualAssertion.js";
import { ExplorationAgent } from "./agents/exploration.js";
import { FailureClassificationAgent } from "./agents/failureClassification.js";
import { FailureRecoveryAgent } from "./agents/failureRecovery.js";
import { BugInvestigationAgent } from "./agents/bugInvestigation.js";
import { DataExtractionAgent } from "./agents/dataExtraction.js";
import { PlannerAgent } from "./agents/planner.js";
import { ExplicitAgentOrchestrator } from "./orchestrator.js";
import { DefaultAgentRegistry } from "./registry.js";
import { AIMemory as MemoryClass } from "../ai/memory.js";

export { LocatorAgent } from "./agents/locator.js";
export { AssertionAgent } from "./agents/assertion.js";
export { VisualAssertionAgent } from "./agents/visualAssertion.js";
export { ExplorationAgent } from "./agents/exploration.js";
export { FailureClassificationAgent } from "./agents/failureClassification.js";
export { FailureRecoveryAgent } from "./agents/failureRecovery.js";
export { BugInvestigationAgent } from "./agents/bugInvestigation.js";
export { DataExtractionAgent } from "./agents/dataExtraction.js";
export { PlannerAgent } from "./agents/planner.js";
export { ExplicitAgentOrchestrator } from "./orchestrator.js";
export { DefaultAgentRegistry } from "./registry.js";

export interface CreateAgentRuntimeOptions {
  config: FhraqaConfig;
  provider?: AIProvider;
  memory?: AIMemory;
}

/**
 * Assemble the specialized agents. Agents are independent and never route to
 * each other; only the orchestrator composes them, and only explicitly.
 */
export function createAgentRuntime(options: CreateAgentRuntimeOptions) {
  const registry = new DefaultAgentRegistry();
  const provider = options.provider;
  const memory =
    options.memory ??
    new MemoryClass(options.config.project.name, ".fhraqa/memory");

  registry.register(new LocatorAgent(provider));
  registry.register(new AssertionAgent(provider));
  registry.register(new VisualAssertionAgent(provider));
  registry.register(new ExplorationAgent(provider));
  registry.register(new FailureClassificationAgent(provider));
  registry.register(new FailureRecoveryAgent(provider));
  registry.register(new BugInvestigationAgent(provider));
  registry.register(new DataExtractionAgent(provider));
  registry.register(new PlannerAgent(provider));

  const orchestrator = new ExplicitAgentOrchestrator(registry);

  return {
    registry,
    orchestrator,
    memory,
    agents: registry.list().map((agent) => `${agent.id}@${agent.version}`),
  };
}

export type AgentRuntime = ReturnType<typeof createAgentRuntime>;
