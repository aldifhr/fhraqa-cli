/**
 * Programmatic API surface.
 *
 * Importing this module does not start a CLI, a browser or a model. Every
 * export is a typed building block that the CLI itself uses, so embedded
 * consumers get identical behaviour.
 */

// Configuration
export { loadYamlConfig, migrateConfigToYaml, redactConfigForSnapshot } from "./config/yamlLoader.js";
export type { LoadYamlConfigOptions, YamlLoadResult } from "./config/yamlLoader.js";
export { loadConfig } from "./config/loader.js";
export {
  defineConfig,
  fhraqaConfigSchema,
  validateConfig,
  safeValidateConfig,
  yamlConfigSchema,
  parseYamlConfig,
  toUserConfig,
  fromConfig,
} from "@fhraqa/config";
export type { FhraqaConfig, FhraqaUserConfig, YamlConfig } from "@fhraqa/config";

// Definitions and validation
export { YamlDefinitionParser, toScenario, definitionSchema } from "./definitions/parser.js";
export { lintDefinitions, formatIssues as formatDefinitionIssues } from "./definitions/linter.js";
export type * from "./definitions/types.js";

// Browser runtime
export { BrowserManager } from "./browser/manager.js";
export { PlaywrightProvider } from "./browser/playwright/provider.js";
export { FileArtifactCollector } from "./artifacts/collector.js";
export { describeAction, isMutation, actionTimeout } from "./browser/actions.js";
export type * from "./browser/types.js";

// Execution engine
export { createTestEngine } from "./engine/index.js";
export { FileTestParser } from "./engine/parser.js";
export { DefaultTestRunner } from "./engine/runner.js";
export { FileRunStore } from "./engine/persistence.js";
export { QuarantineStore } from "./engine/quarantine.js";
export { withRetry } from "./engine/retry.js";
export type * from "./engine/types.js";

// AI runtime and agents
export { createAIRuntime } from "./ai/index.js";
export { HeuristicPlanner } from "./ai/planner.js";
export { ScoringElementResolver } from "./ai/elementResolver.js";
export { HeuristicExplorer } from "./ai/explorer.js";
export { AIMemory } from "./ai/memory.js";
export { selectChangedSources } from "./ai/selection.js";
export { createAgentRuntime } from "./agents/index.js";
export { ExplicitAgentOrchestrator } from "./agents/orchestrator.js";
export { DefaultAgentRegistry } from "./agents/registry.js";
export type * from "./ai/types.js";
export type * from "./agents/types.js";

// Shared sessions
export { LocalSessionBridge } from "./session/bridge.js";
export { startSessionServer } from "./session/server.js";
export type * from "./session/types.js";

// Reports
export { renderMarkdown, renderHtml, renderJUnit, renderAllure, renderPlaywrightJson } from "./cli/commands/report.js";
