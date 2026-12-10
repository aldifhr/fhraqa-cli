import type { FhraqaConfig } from "@fhraqa/config";
import { join } from "node:path";
import { createAgentRuntime } from "../agents/index.js";
import { createAIRuntime } from "../ai/index.js";
import { AIMemory } from "../ai/memory.js";
import { createConfiguredProvider } from "../ai/providers/registry.js";
import { BrowserManager } from "../browser/manager.js";
import type { BrowserLaunchOptions } from "../browser/types.js";
import { createCloudClient } from "../cloud/index.js";
import { getApiKey } from "../config/loader.js";
import { loadYamlConfig } from "../config/yamlLoader.js";
import { createTestEngine } from "../engine/index.js";
import { LocalSessionBridge } from "../session/bridge.js";
import { getProjectPaths, type ProjectPaths } from "../utils/paths.js";
import { setLogLevel } from "../utils/logger.js";
import { globalOptions } from "./globals.js";

export interface BuildRuntimeOptions {
  cwd?: string;
  required?: boolean;
  verbose?: boolean;
  quiet?: boolean;
  json?: boolean;
  /** Explicit configuration file; falls back to the global -c/--config flag. */
  configPath?: string;
}

export async function buildRuntime(options: BuildRuntimeOptions = {}) {
  const globals = globalOptions();
  if (options.quiet || options.json) setLogLevel("silent");
  else if (options.verbose ?? globals.verbose) setLogLevel("debug");
  else setLogLevel("info");

  const loaded = await loadYamlConfig({
    cwd: options.cwd,
    required: options.required ?? false,
    file: options.configPath ?? globals.config,
  });
  const config: FhraqaConfig = loaded.config;
  const paths: ProjectPaths = getProjectPaths(options.cwd ?? process.cwd(), {
    artifactsDir: config.artifacts.dir,
    runsDir: config.artifacts.runsDir,
    testsDir: config.tests.dir,
  });

  const browser = new BrowserManager();
  const apiKey = getApiKey(config);
  const provider = createConfiguredProvider(config, apiKey);
  // Memory is created first so the AI runtime (and its explorer) can share it.
  const memory = new AIMemory(config.project.name, join(paths.localDir, "memory"));
  const ai = createAIRuntime(config, apiKey, { memory });
  const agents = createAgentRuntime({ config, provider, memory });
  const sessions = new LocalSessionBridge(browser, { artifactsDir: paths.artifactsDir, config });
  const engine = createTestEngine({ config, paths, browser, ai });
  const cloud = createCloudClient(config);

  return {
    config,
    paths,
    source: loaded.source,
    envOverrides: loaded.envOverrides,
    configIssues: loaded.issues,
    yaml: loaded.yaml,
    browser,
    ai,
    provider,
    memory,
    agents,
    sessions,
    engine,
    cloud,
  };
}

export type Runtime = Awaited<ReturnType<typeof buildRuntime>>;

export interface LaunchOverrides {
  headless?: boolean;
  engine?: BrowserLaunchOptions["engine"];
  trace?: boolean;
  video?: boolean;
}

export function launchOptions(
  config: FhraqaConfig,
  paths: { artifactsDir: string },
  overrides: LaunchOverrides = {},
): BrowserLaunchOptions {
  return {
    engine: overrides.engine ?? config.browser.engine,
    headless: overrides.headless ?? config.browser.headless,
    viewport: { ...config.browser.viewport },
    slowMo: config.browser.slowMo,
    deviceScaleFactor: config.browser.deviceScaleFactor,
    channel: config.browser.channel,
    timeout: config.execution.timeout,
    trace: overrides.trace ?? config.execution.trace,
    video: overrides.video ?? config.execution.video,
    videoDir: paths.artifactsDir,
  };
}

/** Resolve a run id prefix against the store with a clear error. */
export async function resolveRun(runtime: Runtime, id: string) {
  const resolved = await runtime.engine.store.resolveId(id);
  if (!resolved) {
    throw new Error(`No run matching "${id}". Run \`fhraqa results\` to see available runs.`);
  }
  const run = await runtime.engine.store.get(resolved);
  if (!run) throw new Error(`Run ${resolved} could not be read.`);
  return run;
}

/** Clean up all native resources held by a runtime. */
export async function shutdownRuntime(runtime: Runtime): Promise<void> {
  await runtime.sessions.closeAll().catch(() => undefined);
  await runtime.browser.shutdownAll().catch(() => undefined);
}
