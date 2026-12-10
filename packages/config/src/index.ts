import { z } from "zod";

/**
 * Public configuration contract for fhraqa projects.
 *
 * This module is intentionally dependency-light so it can be imported from a
 * user's `fhraqa.config.ts` as `@fhraqa/config` without pulling in the CLI.
 */

export const browserEngineSchema = z.enum(["chromium", "firefox", "webkit"]);
export const aiProviderSchema = z.enum([
  "custom",
  "local",
  "openai",
  "anthropic",
  "gemini",
  "openai-compatible",
]);

export const viewportSchema = z.object({
  width: z.number().int().positive().default(1280),
  height: z.number().int().positive().default(720),
});

export const browserConfigSchema = z
  .object({
    engine: browserEngineSchema.default("chromium"),
    headless: z.boolean().default(true),
    viewport: viewportSchema.default({ width: 1280, height: 720 }),
    slowMo: z.number().nonnegative().default(0),
    deviceScaleFactor: z.number().positive().default(1),
    channel: z.string().optional(),
  })
  .default({});

export const executionConfigSchema = z
  .object({
    timeout: z.number().int().positive().default(30_000),
    actionTimeout: z.number().int().positive().default(10_000),
    retries: z.number().int().nonnegative().default(0),
    retryDelay: z.number().int().nonnegative().default(1_000),
    parallel: z.number().int().positive().default(1),
    screenshotOnFailure: z.boolean().default(true),
    video: z.boolean().default(false),
    trace: z.boolean().default(false),
    stopOnFirstFailure: z.boolean().default(false),
    /** Allow `evaluate` steps to run arbitrary JavaScript in the page. */
    allowEvaluate: z.boolean().default(false),
  })
  .default({});

export const agentModeSchema = z.enum(["enabled", "disabled", "auto"]);

export const agentsConfigSchema = z
  .object({
    locator: agentModeSchema.default("enabled"),
    assertion: agentModeSchema.default("enabled"),
    visualAssertion: agentModeSchema.default("enabled"),
    exploration: agentModeSchema.default("enabled"),
    failureInvestigation: agentModeSchema.default("enabled"),
    recovery: agentModeSchema.default("enabled"),
    classification: agentModeSchema.default("enabled"),
    bugInvestigation: agentModeSchema.default("enabled"),
    dataExtraction: agentModeSchema.default("enabled"),
  })
  .default({});

export const aiConfigSchema = z
  .object({
    provider: aiProviderSchema.default("custom"),
    model: z.string().min(1).default("fhraqa-local-1"),
    /** Base URL for an OpenAI-compatible endpoint. Never put the key here. */
    endpoint: z.string().url().optional(),
    /** Name of the environment variable holding the API key. */
    apiKeyEnv: z.string().min(1).default("FHRAQA_API_KEY"),
    maxSteps: z.number().int().positive().default(40),
    temperature: z.number().min(0).max(2).default(0.2),
    /** Project-scoped, versioned, evidence-backed AI memory. */
    memory: z.boolean().default(true),
    failureRecovery: z.boolean().default(true),
    classification: z.boolean().default(true),
    agents: agentsConfigSchema,
  })
  .default({});

export const cloudConfigSchema = z
  .object({
    endpoint: z.string().url().default("https://cloud.fhraqa.dev"),
    projectId: z.string().optional(),
    organization: z.string().optional(),
  })
  .default({});

export const artifactsConfigSchema = z
  .object({
    dir: z.string().min(1).default(".fhraqa/artifacts"),
    runsDir: z.string().min(1).default(".fhraqa/runs"),
    retentionDays: z.number().int().positive().default(30),
  })
  .default({});

export const environmentConfigSchema = z.object({
  name: z.string().min(1),
  baseUrl: z.string().url().optional(),
  envVariables: z.record(z.string()).default({}),
});

export const testsConfigSchema = z
  .object({
    dir: z.string().min(1).default("tests/fhraqa"),
    pattern: z.string().min(1).default("**/*.{ts,js,json,yaml,yml}"),
    include: z.array(z.string()).optional(),
    exclude: z.array(z.string()).optional(),
  })
  .default({});

export const fhraqaConfigSchema = z.object({
  project: z.object({
    name: z.string().min(1),
    baseUrl: z.string().url().optional(),
    description: z.string().optional(),
  }),
  browser: browserConfigSchema,
  execution: executionConfigSchema,
  ai: aiConfigSchema,
  cloud: cloudConfigSchema,
  artifacts: artifactsConfigSchema,
  tests: testsConfigSchema,
  environments: z.array(environmentConfigSchema).default([]),
});

/** Fully resolved, validated configuration. */
export type FhraqaConfig = z.infer<typeof fhraqaConfigSchema>;

/** User-authored configuration (all fields optional where defaults exist). */
export type FhraqaUserConfig = z.input<typeof fhraqaConfigSchema>;

/**
 * Identity helper for `fhraqa.config.ts`. Provides editor autocomplete and
 * type checking without performing any runtime work.
 */
export function defineConfig(config: FhraqaUserConfig): FhraqaUserConfig {
  return config;
}

/** Validate an arbitrary loaded module into a fully resolved config. */
export function validateConfig(input: unknown): FhraqaConfig {
  return fhraqaConfigSchema.parse(input);
}

/** Safe validation that returns Zod issues instead of throwing. */
export function safeValidateConfig(input: unknown) {
  return fhraqaConfigSchema.safeParse(input);
}

export default defineConfig;

export * from "./yaml.js";
