import { join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { buildRuntime } from "../context.js";
import { ensureDir, readJson, writeJson } from "../../utils/fs.js";
import { header, keyValue, printJson, section } from "../ui.js";

function getPath(object: unknown, path: string): unknown {
  let current: unknown = object;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function setPath(object: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) throw new Error("A config key is required.");
  let current = object;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (!next || typeof next !== "object" || Array.isArray(next)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]!] = value;
}

function unsetPath(object: Record<string, unknown>, path: string): boolean {
  const parts = path.split(".").filter(Boolean);
  let current: Record<string, unknown> | undefined = object;
  for (const part of parts.slice(0, -1)) {
    const next = current?.[part];
    if (!next || typeof next !== "object") return false;
    current = next as Record<string, unknown>;
  }
  if (!current || !(parts[parts.length - 1]! in current)) return false;
  delete current[parts[parts.length - 1]!];
  return true;
}

function coerce(value: string): unknown {
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/^\[.*\]$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      /* keep as string */
    }
  }
  return value;
}

export async function configShow(options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  if (options.json) {
    printJson({
      source: runtime.source,
      envOverrides: runtime.envOverrides,
      config: runtime.config,
    });
    return;
  }
  header("Effective fhraqa configuration");
  keyValue([
    ["config file", runtime.source ?? pc.yellow("(defaults — run fhraqa init)")],
    ["project", runtime.config.project.name],
    ["base URL", runtime.config.project.baseUrl ?? "—"],
    ["browser", `${runtime.config.browser.engine} (headless: ${runtime.config.browser.headless})`],
    ["viewport", `${runtime.config.browser.viewport.width}x${runtime.config.browser.viewport.height}`],
    ["timeout", `${runtime.config.execution.timeout}ms`],
    ["retries", runtime.config.execution.retries],
    ["parallel", runtime.config.execution.parallel],
    ["AI provider", `${runtime.config.ai.provider} / ${runtime.config.ai.model}`],
    ["cloud", runtime.config.cloud.endpoint],
    ["artifacts", runtime.paths.artifactsDir],
    ["runs", runtime.paths.runsDir],
    ["tests", runtime.paths.testsDir],
  ]);
  if (runtime.envOverrides.length) {
    section("Environment overrides");
    for (const item of runtime.envOverrides) console.log(`  • ${item}`);
  }
  section("Local overrides");
  console.log(`  ${join(runtime.paths.localDir, "config.override.json")}`);
  console.log(pc.gray("  API keys are never read from configuration files."));
}

export async function configSet(path: string, value: string): Promise<void> {
  const runtime = await buildRuntime();
  const file = join(runtime.paths.localDir, "config.override.json");
  const override = readJson<Record<string, unknown>>(file) ?? {};
  setPath(override, path, coerce(value));
  ensureDir(runtime.paths.localDir);
  writeJson(file, override, true);
  console.log(pc.green("✔") + ` Set ${pc.bold(path)} = ${JSON.stringify(coerce(value))}`);
  console.log(pc.gray(`  Saved locally in ${file}`));
}

export async function configUnset(path: string): Promise<void> {
  const runtime = await buildRuntime();
  const file = join(runtime.paths.localDir, "config.override.json");
  const override = readJson<Record<string, unknown>>(file) ?? {};
  if (!unsetPath(override, path)) {
    throw new Error(`No local override for "${path}".`);
  }
  writeJson(file, override, true);
  console.log(pc.green("✔") + ` Removed local override ${pc.bold(path)}`);
}

export async function configMigrate(options: { output?: string; force?: boolean; json?: boolean }): Promise<void> {
  const { migrateConfigToYaml } = await import("../../config/yamlLoader.js");
  const result = await migrateConfigToYaml({ output: options.output, force: options.force });
  if (options.json) {
    printJson(result);
    return;
  }
  console.log(pc.green("✔") + ` Migrated configuration to ${result.path}`);
  for (const warning of result.warnings) console.log(pc.yellow(`  ! ${warning}`));
  console.log(pc.gray("  Secrets were not copied. Set them in the environment instead."));
}

export function registerConfig(program: Command): void {
  const config = program
    .command("config")
    .description("Inspect and modify effective configuration")
    .option("--json", "print the effective config as JSON")
    .action(configShow);

  config
    .command("set <path> <value>")
    .description("Set a local-only config override (e.g. project.baseUrl)")
    .action(configSet);

  config
    .command("unset <path>")
    .description("Remove a local-only config override")
    .action(configUnset);

  config
    .command("migrate")
    .description("Migrate fhraqa.config.ts to YAML")
    .option("-o, --output <path>", "target YAML file")
    .option("-f, --force", "overwrite an existing YAML config")
    .option("--json", "machine-readable output")
    .action(configMigrate);
}
