import type { FhraqaConfig } from "@fhraqa/config";
import { HeuristicActionPlanner } from "./actionPlanner.js";
import { SnapshotAssertionEvaluator } from "./assertionEvaluator.js";
import { HeuristicExplorer } from "./explorer.js";
import { HeuristicFailureInvestigator } from "./failureInvestigator.js";
import { ScoringElementResolver } from "./elementResolver.js";
import { ScoringLocatorRecovery } from "./locatorRecovery.js";
import { HeuristicPlanner } from "./planner.js";
import { createAIProvider } from "./provider.js";
import type { AIMemory } from "./memory.js";
import type { AIRuntime } from "./types.js";

/** Wire the full AI runtime with the configured (or offline) provider. */
export function createAIRuntime(
  config: FhraqaConfig,
  apiKey?: string,
  options: { memory?: AIMemory } = {},
): AIRuntime {
  const provider = createAIProvider(config, apiKey);
  const elementResolver = new ScoringElementResolver(provider);

  return {
    provider,
    elementResolver,
    planner: new HeuristicPlanner(provider),
    actionPlanner: new HeuristicActionPlanner(elementResolver, provider),
    assertionEvaluator: new SnapshotAssertionEvaluator(),
    failureInvestigator: new HeuristicFailureInvestigator(provider),
    locatorRecovery: new ScoringLocatorRecovery(elementResolver),
    explorer: new HeuristicExplorer({ aiProvider: provider, elementResolver, memory: options.memory }),
  };
}

export { createAIProvider, describeProvider } from "./provider.js";
export { LocalAIProvider } from "./localProvider.js";
export {
  asArray,
  asNumber,
  asRecord,
  asString,
  clamp,
  classifyStepKind,
  deriveTags,
  elementSearchText,
  extractQuotedValue,
  extractUrl,
  inferActionName,
  inferAssertionType,
  scoreElement,
  scoreMatch,
  titleCase,
  tokenize,
} from "./localProvider.js";
export { OpenAICompatibleProvider } from "./openaiProvider.js";
export { HeuristicPlanner } from "./planner.js";
export { ScoringElementResolver } from "./elementResolver.js";
export { HeuristicActionPlanner } from "./actionPlanner.js";
export { SnapshotAssertionEvaluator } from "./assertionEvaluator.js";
export { HeuristicFailureInvestigator } from "./failureInvestigator.js";
export { ScoringLocatorRecovery } from "./locatorRecovery.js";
export { HeuristicExplorer } from "./explorer.js";
export type * from "./types.js";
