import type { FhraqaConfig } from "@fhraqa/config";
import type { AIRuntime } from "../ai/types.js";
import type { BrowserManager } from "../browser/manager.js";
import type { TestRunner, RunStore, TestParser } from "../engine/types.js";
import type { ProjectPaths } from "../utils/paths.js";

/**
 * The object assembled by the CLI after config loading. Subsystems receive it
 * through constructor injection, which keeps them independently testable.
 */
export interface RuntimeContext {
  config: FhraqaConfig;
  paths: ProjectPaths;
  browser: BrowserManager;
  ai: AIRuntime;
}

export interface EngineBundle {
  parser: TestParser;
  store: RunStore;
  runner: TestRunner;
}
