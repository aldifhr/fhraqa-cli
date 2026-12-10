import { z } from "zod";
import type { FhraqaConfig, FhraqaUserConfig } from "./index.js";

/**
 * YAML-first project configuration contract (`fhraqa.config.yaml`).
 * This is a superset mapping onto the resolved runtime configuration so the
 * CLI, the browser UI and cloud workers can all consume one validated shape.
 */

export const recordVideoSchema = z.enum(["off", "on", "on-fail"]);
export const executionModeSchema = z.enum(["local", "remote"]);
export const isolationSchema = z.enum(["context", "page", "session"]);
export const browserTypeSchema = z.enum([
  "Chromium",
  "Firefox",
  "WebKit",
  "chromium",
  "firefox",
  "webkit",
]);

export const yamlEnvironmentSchema = z.object({
  name: z.string().min(1),
  baseUrl: z.string().url().optional(),
  envVariables: z.record(z.string()).default({}),
});

export const yamlAgentToggleSchema = z.enum(["enabled", "disabled", "auto"]);

export const yamlConfigSchema = z.object({
  name: z.string().min(1),
  include: z.array(z.string()).default(["**/*.test.yaml", "**/*.module.yaml"]),
  exclude: z.array(z.string()).default(["**/node_modules/**"]),
  retries: z.number().int().nonnegative().default(0),
  parallel: z.number().int().positive().default(1),
  recordVideo: recordVideoSchema.default("off"),
  execution: z
    .object({
      mode: executionModeSchema.default("local"),
      timeout: z.number().int().positive().default(30_000),
      isolation: isolationSchema.default("context"),
    })
    .default({}),
  environments: z.array(yamlEnvironmentSchema).default([]),
  browser: z
    .object({
      defaultBrowserType: browserTypeSchema.default("Chromium"),
      headless: z.boolean().default(true),
      smartWaitingTimeoutMs: z.number().int().positive().default(5_000),
      pageLoadTimeoutMs: z.number().int().positive().default(30_000),
    })
    .default({}),
  ai: z
    .object({
      provider: z.enum(["custom", "local", "openai", "anthropic", "gemini", "openai-compatible"]).default("custom"),
      model: z.string().min(1).default("fhraqa-local-1"),
      memory: z.boolean().default(true),
      failureRecovery: z.boolean().default(true),
      classification: z.boolean().default(true),
      endpoint: z.string().url().optional(),
      apiKeyEnv: z.string().min(1).default("FHRAQA_API_KEY"),
      agents: z
        .object({
          locator: yamlAgentToggleSchema.default("enabled"),
          assertion: yamlAgentToggleSchema.default("enabled"),
          visualAssertion: yamlAgentToggleSchema.default("enabled"),
          exploration: yamlAgentToggleSchema.default("enabled"),
          failureInvestigation: yamlAgentToggleSchema.default("enabled"),
          recovery: yamlAgentToggleSchema.default("enabled"),
        })
        .default({}),
    })
    .default({}),
  cloud: z
    .object({
      endpoint: z.string().url().default("https://cloud.fhraqa.dev"),
      projectId: z.string().optional(),
    })
    .default({}),
  tests: z
    .object({
      dir: z.string().min(1).default("tests/fhraqa"),
    })
    .default({}),
});

export type YamlConfig = z.infer<typeof yamlConfigSchema>;
export type YamlConfigInput = z.input<typeof yamlConfigSchema>;

export function parseYamlConfig(input: unknown): YamlConfig {
  return yamlConfigSchema.parse(input);
}

export function safeParseYamlConfig(input: unknown) {
  return yamlConfigSchema.safeParse(input);
}

/** Map the YAML document onto the resolved internal configuration shape. */
export function toUserConfig(yaml: YamlConfig): FhraqaUserConfig {
  const baseUrl = yaml.environments[0]?.baseUrl;
  const engine = yaml.browser.defaultBrowserType.toLowerCase() as "chromium" | "firefox" | "webkit";
  return {
    project: {
      name: yaml.name,
      ...(baseUrl ? { baseUrl } : {}),
    },
    browser: {
      engine,
      headless: yaml.browser.headless,
      viewport: { width: 1280, height: 720 },
    },
    execution: {
      timeout: yaml.execution.timeout,
      actionTimeout: yaml.browser.smartWaitingTimeoutMs,
      retries: yaml.retries,
      parallel: yaml.parallel,
      screenshotOnFailure: true,
      video: yaml.recordVideo !== "off",
      trace: yaml.recordVideo === "on-fail",
    },
    ai: {
      provider: yaml.ai.provider,
      model: yaml.ai.model,
      memory: yaml.ai.memory,
      failureRecovery: yaml.ai.failureRecovery,
      classification: yaml.ai.classification,
      apiKeyEnv: yaml.ai.apiKeyEnv,
      ...(yaml.ai.endpoint ? { endpoint: yaml.ai.endpoint } : {}),
      agents: {
        locator: yaml.ai.agents.locator,
        assertion: yaml.ai.agents.assertion,
        visualAssertion: yaml.ai.agents.visualAssertion,
        exploration: yaml.ai.agents.exploration,
        failureInvestigation: yaml.ai.agents.failureInvestigation,
        recovery: yaml.ai.agents.recovery,
      },
    },
    cloud: yaml.cloud,
    tests: {
      dir: yaml.tests.dir,
      pattern:
        "{**/*.test.yaml,**/*.module.yaml,**/*.test.ts,**/*.test.js,**/*.test.json}",
      include: yaml.include,
      exclude: yaml.exclude,
    },
    environments: yaml.environments.map((environment) => ({
      name: environment.name,
      ...(environment.baseUrl ? { baseUrl: environment.baseUrl } : {}),
      envVariables: environment.envVariables,
    })),
  };
}

/** Reverse mapping used by `config migrate`. */
export function fromConfig(config: FhraqaConfig): YamlConfigInput {
  return {
    name: config.project.name,
    include: config.tests.include ?? ["**/*.test.yaml", "**/*.module.yaml"],
    exclude: config.tests.exclude ?? ["**/node_modules/**"],
    retries: config.execution.retries,
    parallel: config.execution.parallel,
    recordVideo: config.execution.video ? "on" : "off",
    execution: {
      mode: "local",
      timeout: config.execution.timeout,
      isolation: "context",
    },
    environments: config.environments.length
      ? config.environments.map((environment) => ({
          name: environment.name,
          ...(environment.baseUrl ? { baseUrl: environment.baseUrl } : {}),
          envVariables: environment.envVariables,
        }))
      : [
          {
            name: "development",
            ...(config.project.baseUrl ? { baseUrl: config.project.baseUrl } : {}),
            envVariables: {},
          },
        ],
    browser: {
      defaultBrowserType: config.browser.engine,
      headless: config.browser.headless,
      smartWaitingTimeoutMs: config.execution.actionTimeout,
      pageLoadTimeoutMs: config.execution.timeout,
    },
    ai: {
      provider: config.ai.provider,
      model: config.ai.model,
      memory: config.ai.memory,
      failureRecovery: config.ai.failureRecovery,
      classification: config.ai.classification,
      apiKeyEnv: config.ai.apiKeyEnv,
      ...(config.ai.endpoint ? { endpoint: config.ai.endpoint } : {}),
      agents: {
        locator: config.ai.agents.locator,
        assertion: config.ai.agents.assertion,
        visualAssertion: config.ai.agents.visualAssertion,
        exploration: config.ai.agents.exploration,
        failureInvestigation: config.ai.agents.failureInvestigation,
        recovery: config.ai.agents.recovery,
      },
    },
    cloud: config.cloud,
    tests: { dir: config.tests.dir },
  };
}
