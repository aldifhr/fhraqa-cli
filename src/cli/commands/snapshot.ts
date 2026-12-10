import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import pc from "picocolors";
import type { RunRecord } from "../../engine/types.js";
import { redactConfigForSnapshot } from "../../config/yamlLoader.js";
import { NotFoundError } from "../../utils/errors.js";
import {
  copyFile,
  ensureDir,
  fileSize,
  listFiles,
  readJson,
  readText,
  writeJson,
  writeText,
} from "../../utils/fs.js";
import { newId, nowIso } from "../../utils/id.js";
import { bullet, header, keyValue, printJson, section } from "../ui.js";
import { buildRuntime, resolveRun, type Runtime } from "../context.js";

interface EnvValue {
  name: string;
  value: string;
}

interface ManifestFile {
  path: string;
  sha256: string;
  sizeBytes: number;
}

interface SnapshotManifest {
  kind: "fhraqa-snapshot";
  version: 1;
  id: string;
  createdAt: string;
  toolVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  runId?: string;
  runIds: string[];
  files: ManifestFile[];
  secrets: string[];
}

const SENSITIVE_FILE = /(^|\/)(?:credentials?|secrets?|tokens?|password)(?:[._-]|$)|^\.env/i;
const TEXT_FILE = /\.(?:ts|js|mjs|cjs|json|ya?ml|md|txt|html|css)$/i;

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function toolVersion(): string {
  const candidates = [
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "package.json"),
    join(process.cwd(), "package.json"),
  ];
  for (const candidate of candidates) {
    const pkg = readJson<{ name?: string; version?: string }>(candidate);
    if (pkg?.name === "@fhraqa/cli" && pkg.version) return pkg.version;
  }
  return process.env.npm_package_version ?? "0.2.0";
}

function envReferences(texts: string[]): string[] {
  const names = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/\$\{([A-Z0-9_]+)\}/g)) names.add(match[1]!);
  }
  return [...names].sort();
}

function envValues(names: string[]): EnvValue[] {
  return names
    .map((name) => ({ name, value: process.env[name] ?? "" }))
    .filter((entry): entry is EnvValue => entry.value.length > 0);
}

const SECRET_KEY = /token|secret|password|api[_-]?key|credential/i;

/**
 * Local fallback used when the shared redactor is unavailable. It drops
 * secret-looking keys, keeps only env variable names, and restores ${NAME}
 * placeholders for values that came from the environment.
 */
function redactConfigFallback(value: unknown, values: EnvValue[] = []): unknown {
  if (typeof value === "string") {
    let result = value;
    for (const { name, value: resolved } of values) {
      if (resolved && result === resolved) result = `\${${name}}`;
    }
    return result;
  }
  if (Array.isArray(value)) return value.map((item) => redactConfigFallback(item, values));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) continue;
      if (key === "envVariables" && nested && typeof nested === "object" && !Array.isArray(nested)) {
        const names: Record<string, string> = {};
        for (const name of Object.keys(nested as Record<string, unknown>)) names[name] = `\${${name}}`;
        result[key] = names;
        continue;
      }
      result[key] = redactConfigFallback(nested, values);
    }
    return result;
  }
  return value;
}

/** The shared helper is authoritative; this pass is defence in depth. */
function sanitizeConfig(runtime: Runtime): Record<string, unknown> {
  let base: unknown;
  try {
    base = redactConfigForSnapshot(runtime.config);
  } catch {
    base = redactConfigFallback(runtime.config);
  }
  return redactConfigFallback(
    base,
    envValues(runtime.envOverrides.map((name) => name.replace(/ \(unresolved\)$/, ""))),
  ) as Record<string, unknown>;
}

function copyable(path: string): boolean {
  const parts = relative(process.cwd(), path).split(/[\\/]/);
  if (parts.some((part) => part === "node_modules" || part === ".git")) return false;
  return !SENSITIVE_FILE.test(basename(path));
}

function readme(id: string, createdAt: string, version: string, environmentVariables: string[]): string {
  const lines = [
    `# fhraqa execution snapshot — ${id}`,
    "",
    `Created ${createdAt} with fhraqa ${version} on ${platform()}/${arch()} (Node ${process.version}).`,
    "",
    "## Contents",
    "",
    "- `config.json` — sanitized effective configuration (secret values removed).",
    "- `definitions/` — copies of the test definition files.",
    "- `runs/` — captured run JSON files.",
    "- `environment.json` — environment variable NAMES only, never values.",
    "- `manifest.json` — SHA-256 hashes for every captured file.",
    "",
    "## Replay",
    "",
    "1. Copy `definitions/` into your project's test directory (default `tests/fhraqa`).",
    "2. Restore `config.json` as your fhraqa configuration; set the environment variables",
    `   listed in environment.json locally (${environmentVariables.length} name(s)).`,
    "3. Run the tests against the target environment:",
    "",
    "   fhraqa test run --base-url https://your-target.example",
    "",
    "   Or set `project.baseUrl` in the configuration and run `fhraqa test run`.",
    "",
    "Captured runs can be inspected with `fhraqa runs show <run-id>` and",
    "`fhraqa report <run-id>`. No `.env` files, credentials or secret values are",
    "included in this snapshot.",
    "",
  ];
  return `${lines.join("\n")}\n`;
}

export async function snapshotCommand(options: {
  output?: string;
  id?: string;
  json?: boolean;
  noRuns?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const id = options.id ?? newId("snapshot");
  const createdAt = nowIso();
  const snapshotDir = options.output
    ? isAbsolute(options.output)
      ? options.output
      : join(runtime.paths.root, options.output)
    : join(runtime.paths.localDir, "snapshots", id);
  ensureDir(snapshotDir);

  // --id doubles as a run-id hint so a single execution can be snapshotted.
  let selectedRun: RunRecord | null = null;
  if (options.id) {
    const resolved = await runtime.engine.store.resolveId(options.id);
    if (resolved) selectedRun = await runtime.engine.store.get(resolved);
  }

  const definitionFiles = listFiles(runtime.paths.testsDir).filter(copyable);
  const definitionsDir = join(snapshotDir, "definitions");
  ensureDir(definitionsDir);
  for (const file of definitionFiles) {
    copyFile(file, join(definitionsDir, relative(runtime.paths.testsDir, file)));
  }

  const runsDir = join(snapshotDir, "runs");
  ensureDir(runsDir);
  const runIds: string[] = [];
  if (!options.noRuns) {
    if (selectedRun) {
      const source = join(runtime.engine.store.dir, `${selectedRun.id}.json`);
      const target = join(runsDir, `${selectedRun.id}.json`);
      if (fileSize(source) > 0) copyFile(source, target);
      else writeJson(target, selectedRun);
      runIds.push(selectedRun.id);
    } else {
      const files = listFiles(runtime.engine.store.dir)
        .filter((file) => file.toLowerCase().endsWith(".json") && basename(file) !== "index.json")
        .sort();
      for (const file of files) {
        const run = readJson<RunRecord>(file);
        if (!run?.id) continue;
        copyFile(file, join(runsDir, `${run.id}.json`));
        runIds.push(run.id);
      }
    }
  }

  const configTexts = [readText(runtime.paths.config) ?? "", ...definitionFiles.filter((file) => TEXT_FILE.test(file)).map((file) => readText(file) ?? "")];
  const environmentVariables = envReferences([
    ...configTexts,
    ...runtime.envOverrides.map((name) => `\${${name.replace(/ \(unresolved\)$/, "")}}`),
    runtime.config.ai.apiKeyEnv,
    ...runtime.config.environments.flatMap((environment) => Object.keys(environment.envVariables ?? {})),
  ]);
  const envReferencesInConfig = envValues(environmentVariables);

  writeJson(join(snapshotDir, "config.json"), sanitizeConfig(runtime));
  writeJson(join(snapshotDir, "environment.json"), {
    variables: environmentVariables,
    note: "Environment variable names only — values are never captured.",
  });
  writeText(join(snapshotDir, "README.md"), readme(id, createdAt, toolVersion(), environmentVariables));

  // Replace resolved env values left in the sanitized config with their ${NAME} references.
  if (envReferencesInConfig.length > 0) {
    const configPath = join(snapshotDir, "config.json");
    const sanitized = readJson<unknown>(configPath);
    writeJson(configPath, redactConfigFallback(sanitized, envReferencesInConfig));
  }

  const files: ManifestFile[] = listFiles(snapshotDir)
    .filter((file) => basename(file) !== "manifest.json")
    .map((file) => ({
      path: relative(snapshotDir, file).replace(/\\/g, "/"),
      sha256: sha256(file),
      sizeBytes: fileSize(file),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const manifest: SnapshotManifest = {
    kind: "fhraqa-snapshot",
    version: 1,
    id,
    createdAt,
    toolVersion: toolVersion(),
    nodeVersion: process.version,
    platform: platform(),
    arch: arch(),
    ...(options.id ? { runId: selectedRun?.id ?? options.id } : {}),
    runIds,
    files,
    secrets: [],
  };
  writeJson(join(snapshotDir, "manifest.json"), manifest);

  if (options.json) {
    printJson({ id, path: snapshotDir, manifest, environmentVariables });
    return;
  }

  header(`Execution snapshot ${id}`);
  keyValue([
    ["path", snapshotDir],
    ["created", createdAt],
    ["tool", `fhraqa ${manifest.toolVersion}`],
    ["runtime", `${platform()}/${arch()} Node ${process.version}`],
    ["definitions", definitionFiles.length],
    ["runs", runIds.length],
    ["env names", environmentVariables.length],
    ["files", files.length],
  ]);
  if (options.id && !selectedRun) {
    console.log(pc.yellow(`  ! No run matched "${options.id}"; all available runs were captured.`));
  }
  section("Contents");
  for (const file of files) bullet(`${file.path}  ${pc.gray(file.sha256.slice(0, 12))}`);
  if (files.length === 0) throw new NotFoundError("Snapshot files");
}

export function registerSnapshot(program: Command): void {
  program
    .command("snapshot")
    .description("Create a reproducible, secret-free snapshot of the current project")
    .option("-o, --output <path>", "snapshot directory (default .fhraqa/snapshots/<id>)")
    .option("--id <id>", "snapshot id; also resolves a run id prefix to snapshot one run")
    .option("--no-runs", "do not copy run JSON files")
    .option("--json", "machine-readable output")
    .action((options: { output?: string; id?: string; runs?: boolean; json?: boolean }) =>
      snapshotCommand({ ...options, noRuns: options.runs === false }),
    );
}
