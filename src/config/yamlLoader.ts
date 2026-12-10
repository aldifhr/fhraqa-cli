import { existsSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  fromConfig,
  safeParseYamlConfig,
  safeValidateConfig,
  toUserConfig,
  validateConfig,
  type FhraqaConfig,
  type FhraqaUserConfig,
  type YamlConfig,
  type YamlConfigInput,
} from "@fhraqa/config";
import YAML from "yaml";
import { ConfigError } from "../utils/errors.js";
import { readText, writeText } from "../utils/fs.js";
import { loadConfig, type LoadedConfig } from "./loader.js";

export interface LoadYamlConfigOptions {
  cwd?: string;
  required?: boolean;
  file?: string;
}

export interface YamlLoadResult {
  config: FhraqaConfig;
  yaml: YamlConfig;
  source: string | null;
  envOverrides: string[];
  issues: string[];
}

export interface MigrateConfigOptions {
  cwd?: string;
  output?: string;
  force?: boolean;
}

const SECRET_KEY = /token|secret|password|api[_-]?key|credential|\bkey\b/i;
const ENV_NAME_KEY = /env$/i;
const ENV_PLACEHOLDER = "${ENV_VAR_NAME}";

function isYamlFile(path: string): boolean {
  return /\.ya?ml$/i.test(path);
}

function locateConfigFile(cwd: string, file?: string): { path: string | null; kind: "yaml" | "ts" } {
  if (file) {
    const explicit = isAbsolute(file) ? file : resolve(cwd, file);
    if (!existsSync(explicit)) {
      throw new ConfigError(`Configuration file not found: ${explicit}`, "Check the --file path.");
    }
    return { path: explicit, kind: isYamlFile(explicit) ? "yaml" : "ts" };
  }
  for (const name of ["fhraqa.config.yaml", "fhraqa.config.yml"]) {
    const candidate = join(cwd, name);
    if (existsSync(candidate)) return { path: candidate, kind: "yaml" };
  }
  const tsConfig = join(cwd, "fhraqa.config.ts");
  if (existsSync(tsConfig)) return { path: tsConfig, kind: "ts" };
  return { path: null, kind: "yaml" };
}

/** Replace ${NAME} placeholders from the environment without ever recording values. */
function interpolate(value: unknown, env: NodeJS.ProcessEnv, unresolved: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (match, name: string) => {
      const replacement = env[name];
      if (replacement === undefined) {
        unresolved.add(name);
        return match;
      }
      return replacement;
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, env, unresolved));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) result[key] = interpolate(nested, env, unresolved);
    return result;
  }
  return value;
}

function formatZodIssues(issues: Array<{ path: Array<string | number>; message: string }>): string[] {
  return issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (!override || typeof override !== "object" || Array.isArray(override)) return override ?? base;
  if (!base || typeof base !== "object" || Array.isArray(base)) return override;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    result[key] = key in result ? deepMerge(result[key], value) : value;
  }
  return result;
}

/**
 * Local-only overrides written by `fhraqa config set` (never committed).
 * They use the internal configuration shape, so they are merged onto the
 * already-resolved config and re-validated.
 */
function applyLocalOverrides(config: FhraqaConfig, cwd: string): FhraqaConfig {
  const path = join(cwd, ".fhraqa", "config.override.json");
  if (!existsSync(path)) return config;
  const text = readText(path);
  if (text === null) return config;
  let override: unknown;
  try {
    override = JSON.parse(text);
  } catch {
    throw new ConfigError(`Malformed local override file ${path}.`, "Fix its JSON or delete it.");
  }
  const merged = safeValidateConfig(deepMerge(config, override));
  if (!merged.success) {
    const details = formatZodIssues(merged.error.issues).map((issue) => `  - ${issue}`).join("\n");
    throw new ConfigError(`Invalid local override in ${path}:\n${details}`, "Fix it with `fhraqa config set` or delete it.");
  }
  return validateConfig(merged.data);
}

function applyEnvOverrides(
  raw: FhraqaUserConfig,
  env: NodeJS.ProcessEnv,
  applied: string[],
): FhraqaUserConfig {
  const next: FhraqaUserConfig = structuredClone(raw);

  if (env.FHRAQA_BASE_URL) {
    next.project = { ...next.project, baseUrl: env.FHRAQA_BASE_URL };
    applied.push("FHRAQA_BASE_URL");
  }
  if (env.FHRAQA_HEADLESS !== undefined) {
    next.browser = {
      ...next.browser,
      headless: env.FHRAQA_HEADLESS !== "false" && env.FHRAQA_HEADLESS !== "0",
    };
    applied.push("FHRAQA_HEADLESS");
  }
  if (env.FHRAQA_BROWSER) {
    next.browser = { ...next.browser, engine: env.FHRAQA_BROWSER as "chromium" | "firefox" | "webkit" };
    applied.push("FHRAQA_BROWSER");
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
  return next;
}

function resolveConfig(userConfig: FhraqaUserConfig, applied: string[], cwd?: string): FhraqaConfig {
  const overridden = applyEnvOverrides(userConfig, process.env, applied);
  const parsed = safeValidateConfig(overridden);
  if (!parsed.success) {
    const details = formatZodIssues(parsed.error.issues).map((issue) => `  - ${issue}`).join("\n");
    throw new ConfigError(`Invalid configuration:\n${details}`);
  }
  const config = validateConfig(parsed.data);
  return cwd ? applyLocalOverrides(config, cwd) : config;
}

function defaultYaml(cwd: string): YamlConfig {
  const parsed = safeParseYamlConfig({ name: basename(cwd) });
  if (!parsed.success) {
    const details = formatZodIssues(parsed.error.issues).map((issue) => `  - ${issue}`).join("\n");
    throw new ConfigError(`Invalid default configuration:\n${details}`);
  }
  return parsed.data;
}

/**
 * Load the primary `fhraqa.config.yaml` project configuration.
 *
 * A legacy `fhraqa.config.ts` is accepted transparently so that list/lint/check
 * keep working during migration; such a config is reported as an issue.
 */
export async function loadYamlConfig(options: LoadYamlConfigOptions = {}): Promise<YamlLoadResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const located = locateConfigFile(cwd, options.file);
  const issues: string[] = [];

  if (located.kind === "ts" && located.path) {
    const loaded: LoadedConfig = await loadConfig({ cwd, required: true });
    const converted = safeParseYamlConfig(fromConfig(loaded.config));
    if (!converted.success) {
      const details = formatZodIssues(converted.error.issues).map((issue) => `  - ${issue}`).join("\n");
      throw new ConfigError(`Could not convert ${loaded.source ?? located.path} to YAML:\n${details}`);
    }
    const source = loaded.source ?? located.path;
    issues.push(`Legacy config detected at ${source}; run \`fhraqa config migrate\` to create fhraqa.config.yaml.`);
    return {
      config: loaded.config,
      yaml: converted.data,
      source,
      envOverrides: [...loaded.envOverrides],
      issues,
    };
  }

  if (!located.path) {
    if (options.required) {
      throw new ConfigError(
        "No fhraqa.config.yaml or fhraqa.config.ts found in the current directory.",
        "Run `fhraqa config migrate` or create fhraqa.config.yaml.",
      );
    }
    const yaml = defaultYaml(cwd);
    const applied: string[] = [];
    return {
      config: resolveConfig(toUserConfig(yaml), applied, cwd),
      yaml,
      source: null,
      envOverrides: applied,
      issues,
    };
  }

  const text = readText(located.path);
  if (text === null) {
    throw new ConfigError(`Configuration file could not be read: ${located.path}`);
  }

  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid YAML in ${located.path}: ${message}`);
  }

  const unresolved = new Set<string>();
  raw = interpolate(raw, process.env, unresolved);
  for (const name of unresolved) {
    issues.push(`Environment variable ${name} is not set; its placeholder was left unresolved.`);
  }

  const parsedYaml = safeParseYamlConfig(raw);
  if (!parsedYaml.success) {
    const details = formatZodIssues(parsedYaml.error.issues)
      .map((issue) => `  - ${located.path}: ${issue}`)
      .join("\n");
    throw new ConfigError(`Invalid configuration in ${located.path}:\n${details}`);
  }

  const applied: string[] = [];
  const config = resolveConfig(toUserConfig(parsedYaml.data), applied, cwd);
  return {
    config,
    yaml: parsedYaml.data,
    source: located.path,
    envOverrides: applied,
    issues,
  };
}

function stripUrlCredentials(value: string): string {
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return value;
  }
}

/** Produce YAML that only references environment variable names, never values. */
function sanitizeYamlInput(input: YamlConfigInput): { input: YamlConfigInput; redacted: string[] } {
  const redacted: string[] = [];
  const copy = structuredClone(input) as Record<string, unknown>;

  const environments = copy.environments;
  if (Array.isArray(environments)) {
    for (const environment of environments) {
      if (!environment || typeof environment !== "object" || Array.isArray(environment)) continue;
      const record = environment as Record<string, unknown>;
      const variables = record.envVariables;
      if (!variables || typeof variables !== "object" || Array.isArray(variables)) continue;
      const safe: Record<string, string> = {};
      for (const name of Object.keys(variables as Record<string, unknown>)) {
        safe[name] = `\${${name}}`;
        redacted.push(`Replaced literal value of ${name} with its environment variable reference.`);
      }
      record.envVariables = safe;
    }
  }

  for (const [key, value] of Object.entries(copy)) {
    if (typeof value === "string" && /:\/\/|endpoint/i.test(key)) copy[key] = stripUrlCredentials(value);
  }

  return { input: copy as unknown as YamlConfigInput, redacted };
}

/** Convert an existing fhraqa.config.ts into the YAML-first format. */
export async function migrateConfigToYaml(options: MigrateConfigOptions = {}): Promise<{
  path: string;
  yaml: string;
  warnings: string[];
}> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const target = options.output
    ? isAbsolute(options.output)
      ? options.output
      : resolve(cwd, options.output)
    : join(cwd, "fhraqa.config.yaml");

  if (existsSync(target) && !options.force) {
    throw new ConfigError(`${target} already exists.`, "Use --force to overwrite the existing file.");
  }

  const loaded = await loadConfig({ cwd });
  const { input, redacted } = sanitizeYamlInput(fromConfig(loaded.config));
  const yaml = [
    "# fhraqa configuration (YAML)",
    "# Store secrets in environment variables — only variable names appear here.",
    YAML.stringify(input),
  ].join("\n");
  writeText(target, yaml);

  return {
    path: target,
    yaml,
    warnings: [...loaded.envOverrides, ...redacted],
  };
}

/**
 * Redact a resolved configuration so it is safe to embed in snapshots.
 * Secret-looking keys become placeholders; envVariables keep only their names.
 */
export function redactConfigForSnapshot(config: FhraqaConfig): Record<string, unknown> {
  const redact = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") {
      if (key && SECRET_KEY.test(key) && !ENV_NAME_KEY.test(key)) return ENV_PLACEHOLDER;
      return stripUrlCredentials(value);
    }
    if (Array.isArray(value)) return value.map((item) => redact(item, key));
    if (value && typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [name, nested] of Object.entries(value)) {
        if (name === "envVariables" && nested && typeof nested === "object" && !Array.isArray(nested)) {
          const placeholders: Record<string, string> = {};
          for (const variable of Object.keys(nested as Record<string, unknown>)) {
            placeholders[variable] = `\${${variable}}`;
          }
          result[name] = placeholders;
          continue;
        }
        if (SECRET_KEY.test(name) && !ENV_NAME_KEY.test(name)) {
          result[name] = ENV_PLACEHOLDER;
          continue;
        }
        result[name] = redact(nested, name);
      }
      return result;
    }
    return value;
  };

  return redact(structuredClone(config)) as Record<string, unknown>;
}
