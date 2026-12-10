import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { createJiti } from "jiti";
import {
  safeValidateConfig,
  validateConfig,
  type FhraqaConfig,
  type FhraqaUserConfig,
} from "@fhraqa/config";
import { ConfigError } from "../utils/errors.js";
import { readJson } from "../utils/fs.js";
import { getProjectPaths, type ProjectPaths } from "../utils/paths.js";

export interface LoadedConfig {
  config: FhraqaConfig;
  paths: ProjectPaths;
  /** Path the raw config was loaded from, or null when defaults were used. */
  source: string | null;
  /** Non-secret environment values that were applied. */
  envOverrides: string[];
}

export interface LoadConfigOptions {
  cwd?: string;
  /** Throw when no config file exists. Defaults to false. */
  required?: boolean;
  overrides?: Partial<FhraqaUserConfig>;
}

/**
 * A project's config imports `@fhraqa/config`, but the project may not have
 * installed dependencies yet (e.g. right after `fhraqa init`). Resolve the
 * package from the CLI's own installation so loading never depends on the
 * user project's node_modules.
 */
function configPackageAlias(): Record<string, string> {
  try {
    const resolved = createRequire(import.meta.url).resolve("@fhraqa/config");
    return { "@fhraqa/config": resolved };
  } catch {
    return {};
  }
}

function interpolate(value: unknown, env: NodeJS.ProcessEnv, seen: string[]): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (match, name: string) => {
      const replacement = env[name];
      if (replacement === undefined) {
        seen.push(name);
        return match;
      }
      return replacement;
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env, seen));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[key] = interpolate(nested, env, seen);
    }
    return result;
  }
  return value;
}

function deepMerge<T>(base: T, override: unknown): T {
  if (!override || typeof override !== "object") return base;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    const existing = result[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      existing &&
      typeof existing === "object" &&
      !Array.isArray(existing)
    ) {
      result[key] = deepMerge(existing, value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as T;
}

function defaultConfig(cwd: string): FhraqaUserConfig {
  return {
    project: { name: basename(cwd) },
  };
}

function applyEnvOverrides(raw: FhraqaUserConfig, env: NodeJS.ProcessEnv, applied: string[]): FhraqaUserConfig {
  const next: FhraqaUserConfig = structuredClone(raw);
  if (env.FHRAQA_BASE_URL) {
    next.project = { ...next.project, baseUrl: env.FHRAQA_BASE_URL };
    applied.push("FHRAQA_BASE_URL");
  }
  if (env.FHRAQA_PROJECT_NAME) {
    next.project = { ...next.project, name: env.FHRAQA_PROJECT_NAME };
    applied.push("FHRAQA_PROJECT_NAME");
  }
  if (env.FHRAQA_BROWSER) {
    next.browser = { ...next.browser, engine: env.FHRAQA_BROWSER as "chromium" | "firefox" | "webkit" };
    applied.push("FHRAQA_BROWSER");
  }
  if (env.FHRAQA_HEADLESS !== undefined) {
    next.browser = { ...next.browser, headless: env.FHRAQA_HEADLESS !== "false" && env.FHRAQA_HEADLESS !== "0" };
    applied.push("FHRAQA_HEADLESS");
  }
  if (env.FHRAQA_TIMEOUT) {
    next.execution = { ...next.execution, timeout: Number(env.FHRAQA_TIMEOUT) };
    applied.push("FHRAQA_TIMEOUT");
  }
  if (env.FHRAQA_RETRIES) {
    next.execution = { ...next.execution, retries: Number(env.FHRAQA_RETRIES) };
    applied.push("FHRAQA_RETRIES");
  }
  if (env.FHRAQA_AI_MODEL) {
    next.ai = { ...next.ai, model: env.FHRAQA_AI_MODEL };
    applied.push("FHRAQA_AI_MODEL");
  }
  if (env.FHRAQA_AI_ENDPOINT) {
    next.ai = { ...next.ai, endpoint: env.FHRAQA_AI_ENDPOINT, provider: "openai-compatible" };
    applied.push("FHRAQA_AI_ENDPOINT");
  }
  if (env.FHRAQA_CLOUD_ENDPOINT) {
    next.cloud = { ...next.cloud, endpoint: env.FHRAQA_CLOUD_ENDPOINT };
    applied.push("FHRAQA_CLOUD_ENDPOINT");
  }
  return next;
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const paths = getProjectPaths(cwd);
  let source: string | null = null;
  let raw: unknown = defaultConfig(cwd);

  if (existsSync(paths.config)) {
    try {
      const jiti = createJiti(import.meta.url, {
        interopDefault: true,
        alias: configPackageAlias(),
      });
      const module = (await jiti.import(paths.config, { default: true })) as unknown;
      raw = module;
      source = paths.config;
    } catch (error) {
      throw new ConfigError(
        `Failed to load ${paths.config}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else if (options.required) {
    throw new ConfigError("No fhraqa.config.ts found in the current directory tree.", "Run `fhraqa init` first.");
  }

  const overridePath = join(paths.localDir, "config.override.json");
  const override = readJson<Record<string, unknown>>(overridePath);
  if (override) {
    raw = deepMerge(raw, override);
  }

  const missing: string[] = [];
  raw = interpolate(raw, process.env, missing);
  let userConfig = deepMerge<FhraqaUserConfig>(
    defaultConfig(cwd),
    (raw ?? {}) as FhraqaUserConfig,
  );
  if (options.overrides) userConfig = deepMerge(userConfig, options.overrides);

  const applied: string[] = [];
  userConfig = applyEnvOverrides(userConfig, process.env, applied);
  const parsed = safeValidateConfig(userConfig);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ConfigError(`Invalid configuration in ${source ?? "defaults"}:\n${issues}`);
  }

  const config = validateConfig(parsed.data);
  const resolvedPaths = getProjectPaths(cwd, {
    artifactsDir: config.artifacts.dir,
    runsDir: config.artifacts.runsDir,
    testsDir: config.tests.dir,
  });

  return {
    config,
    paths: resolvedPaths,
    source,
    envOverrides: [...applied, ...missing.map((name) => `${name} (unresolved)`)],
  };
}

/** Read the API key from the environment only — never from config files. */
export function getApiKey(config: FhraqaConfig): string | undefined {
  return process.env[config.ai.apiKeyEnv];
}

/** Mask a secret for display. */
export function maskSecret(value: string): string {
  if (value.length <= 8) return "•".repeat(value.length);
  return `${value.slice(0, 4)}${"•".repeat(Math.max(4, value.length - 8))}${value.slice(-4)}`;
}
