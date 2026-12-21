import { spawn, type ChildProcess } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { ensureDir, readJson, writeJson, writeText } from "../../utils/fs.js";
import YAML from "yaml";
import { fromConfig, safeValidateConfig, validateConfig } from "@fhraqa/config";
import { sleep } from "../../utils/id.js";
import type { RunProgressEvent, ScenarioSource } from "../../engine/types.js";
import {
  banner,
  bullet,
  formatDuration,
  header,
  hint,
  printJson,
  section,
  statusLabel,
  stepLine,
  table,
} from "../ui.js";
import { buildRuntime, launchOptions, resolveRun } from "../context.js";
import { selectChangedSources } from "../../ai/selection.js";
import { QuarantineStore } from "../../engine/quarantine.js";
import { availableParallelism } from "node:os";

export interface TestCreateOptions {
  task?: string;
  output?: string;
  baseUrl?: string;
  json?: boolean;
  goal?: string;
}

export interface TestRunOptions {
  suite?: string;
  tag?: string[];
  retries?: string;
  headed?: boolean;
  engine?: string;
  label?: string;
  json?: boolean;
  baseUrl?: string;
  dryRun?: boolean;
  shardIndex?: string;
  shardCount?: string;
  start?: string;
  waitOn?: string;
  waitOnTimeout?: string;
  changed?: string | boolean;
  parallel?: string;
  env?: string;
  fromSnapshot?: string;
  slowMo?: string;
  runGroupId?: string;
  skipQuarantined?: boolean;
  onlyQuarantined?: boolean;
}

/** Split selected scenarios deterministically across shards (1-indexed). */
export function shardSources(sources: ScenarioSource[], shardIndex: number, shardCount: number): ScenarioSource[] {
  if (shardCount <= 1) return sources;
  if (shardIndex < 1 || shardIndex > shardCount) {
    throw new Error(`--shard-index must be between 1 and ${shardCount}.`);
  }
  return sources.filter((_, index) => index % shardCount === shardIndex - 1);
}

async function waitForUrl(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.status < 500) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${url} (${lastError}).`);
}

async function startSetupServer(command: string): Promise<ChildProcess> {
  const child = spawn(command, { shell: true, stdio: ["ignore", "inherit", "inherit"], env: process.env });
  child.on("error", (error) => console.error(pc.red(`Setup command failed: ${error.message}`)));
  return child;
}

async function stopSetupServer(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
  await sleep(250);
}

export async function testCreate(options: TestCreateOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const task = options.task ?? options.goal;
  if (!task) throw new Error("A --task description is required.");

  const scenario = await runtime.ai.planner.plan({
    task,
    context: { baseUrl: options.baseUrl ?? runtime.config.project.baseUrl },
    maxSteps: runtime.config.ai.maxSteps,
  });

  const target = options.output
    ? isAbsolute(options.output)
      ? options.output
      : join(runtime.paths.root, options.output)
    : join(runtime.paths.testsDir, `${scenario.id}.test.json`);
  ensureDir(dirname(target));
  writeJson(target, scenario);

  if (options.json) {
    printJson({ scenario, path: target });
    return;
  }

  console.log(banner());
  header("Test scenario generated");
  console.log(`  ${pc.gray("name")}  ${pc.bold(scenario.name)}`);
  console.log(`  ${pc.gray("goal")}  ${scenario.goal}`);
  console.log(`  ${pc.gray("tags")}  ${scenario.tags.join(", ") || "—"}`);
  section("Steps");
  for (const [index, step] of scenario.steps.entries()) {
    stepLine(index + 1, "passed", `${pc.bold(step.kind)}  ${step.instruction}`);
  }
  section("Saved");
  bullet(target);
  hint(`Run it with: fhraqa test run ${scenario.id}`);
}

function progressPrinter(options: TestRunOptions) {
  return (event: RunProgressEvent) => {
    if (options.json) return;
    switch (event.type) {
      case "run-start":
        header(`Run ${event.runId}`);
        break;
      case "test-start":
        console.log(`\n  ${pc.bold(String(event.message))}`);
        break;
      case "step-end": {
        const data = event.data as { status?: string; durationMs?: number } | undefined;
        stepLine((event.stepIndex ?? 0) + 1, data?.status ?? "passed", event.message);
        break;
      }
      case "test-end":
        console.log(`  ${event.message}`);
        break;
      case "log":
        hint(event.message);
        break;
      case "run-end":
        break;
      default:
        break;
    }
  };
}

export async function testRun(target: string | undefined, options: TestRunOptions): Promise<void> {
  const restored: Array<[string, string | undefined]> = [];
  try {
    await executeTestRun(target, options, restored);
  } finally {
    // Environment variables selected with --env apply only to this run.
    for (const [name, value] of restored) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function executeTestRun(
  target: string | undefined,
  options: TestRunOptions,
  restored: Array<[string, string | undefined]>,
): Promise<void> {
  if (
    options.runGroupId &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.runGroupId)
  ) {
    throw new Error("--run-group-id must be a UUID (e.g. 3f1a6b0c-9d84-4d1e-8f0a-2c7b5e6d9a11).");
  }

  let runtime = await buildRuntime({ json: options.json });

  // Environment selection must happen before definitions are parsed, since
  // ${ENV_VAR} placeholders are resolved at parse time.
  let environmentBaseUrl: string | undefined;
  if (options.env) {
    const environment = runtime.config.environments.find((entry) => entry.name === options.env);
    if (!environment) {
      const available = runtime.config.environments.map((entry) => entry.name).join(", ") || "(none configured)";
      throw new Error(`Unknown environment "${options.env}". Available: ${available}`);
    }
    for (const [name, value] of Object.entries(environment.envVariables)) {
      restored.push([name, process.env[name]]);
      process.env[name] = value;
    }
    environmentBaseUrl = environment.baseUrl;
    if (!options.json) hint(`Using environment "${environment.name}"${environment.baseUrl ? ` (${environment.baseUrl})` : ""}`);
  }

  // Snapshot replay: use the frozen config and copied definitions instead of
  // the current project state, so a run is reproducible later.
  let definitionsDir: string | undefined;
  if (options.fromSnapshot) {
    const snapshotDir = isAbsolute(options.fromSnapshot)
      ? options.fromSnapshot
      : join(runtime.paths.root, options.fromSnapshot);
    const manifest = readJson<{ id?: string }>(join(snapshotDir, "manifest.json"));
    if (!manifest) throw new Error(`Not a fhraqa snapshot (missing manifest.json): ${snapshotDir}`);
    const rawConfig = readJson<unknown>(join(snapshotDir, "config.json"));
    if (!rawConfig) throw new Error(`Snapshot has no config.json: ${snapshotDir}`);
    const parsed = safeValidateConfig(rawConfig);
    if (!parsed.success) {
      throw new Error(`Snapshot config is invalid: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    }
    const replayConfig = join(runtime.paths.localDir, "replays", `${manifest.id ?? "snapshot"}.config.yaml`);
    writeText(replayConfig, YAML.stringify(fromConfig(validateConfig(parsed.data))));
    runtime = await buildRuntime({ json: options.json, configPath: replayConfig });
    definitionsDir = join(snapshotDir, "definitions");
    if (!options.json) hint(`Replaying snapshot ${manifest.id ?? ""} from ${snapshotDir}`);
  }

  const baseUrl = options.baseUrl ?? environmentBaseUrl ?? runtime.config.project.baseUrl;
  let sources = await runtime.engine.parser.parseAll(
    definitionsDir ? { dir: definitionsDir, pattern: "**/*.{json,yaml,yml,ts,js,mjs}" } : undefined,
  );
  if (target) {
    const needle = target.toLowerCase();
    sources = sources.filter(
      (source) =>
        source.id.toLowerCase() === needle ||
        source.scenario.id.toLowerCase().includes(needle) ||
        source.scenario.name.toLowerCase().includes(needle) ||
        (source.path ?? "").toLowerCase().includes(needle),
    );
    if (sources.length === 0) throw new Error(`No test scenario matches "${target}".`);
  }
  if (options.suite) {
    sources = sources.filter((source) => source.suite === options.suite);
    if (sources.length === 0) throw new Error(`No scenarios in suite "${options.suite}".`);
  }
  if (options.tag?.length) {
    sources = sources.filter((source) => options.tag!.some((tag) => source.scenario.tags.includes(tag)));
  }
  if (options.changed !== undefined) {
    const selection = selectChangedSources(sources, {
      cwd: runtime.paths.root,
      base: typeof options.changed === "string" ? options.changed : undefined,
    });
    sources = selection.selected;
    if (sources.length === 0) {
      throw new Error(
        `No tests selected from the diff against ${selection.base}. Run \`fhraqa ai select --base ${selection.base}\` to inspect.`,
      );
    }
    if (!options.json) hint(selection.reason);
  }

  // Quarantined tests still run by default; their failures just do not gate CI.
  const quarantine = new QuarantineStore(join(runtime.paths.localDir, "quarantine.json"));
  const quarantined = new Set(quarantine.list().map((entry) => entry.testId));
  const isQuarantined = (source: ScenarioSource): boolean =>
    quarantined.has(source.id) || quarantined.has(source.scenario.id);
  if (options.skipQuarantined) sources = sources.filter((source) => !isQuarantined(source));
  if (options.onlyQuarantined) sources = sources.filter(isQuarantined);

  if (sources.length === 0) throw new Error("No scenarios to run.");

  if (options.shardCount !== undefined) {
    const count = Number(options.shardCount);
    const index = options.shardIndex !== undefined ? Number(options.shardIndex) : 1;
    if (!Number.isInteger(count) || count < 1) throw new Error("--shard-count must be a positive integer.");
    if (!Number.isInteger(index) || index < 1 || index > count) {
      throw new Error(`--shard-index must be an integer between 1 and ${count}.`);
    }
    sources = shardSources(sources, index, count);
    if (sources.length === 0) throw new Error(`Shard ${index}/${count} has no scenarios.`);
  } else if (options.shardIndex !== undefined) {
    throw new Error("--shard-index requires --shard-count.");
  }

  if (options.dryRun) {
    const preview = sources.map((source) => ({
      id: source.scenario.id,
      name: source.scenario.name,
      suite: source.suite ?? null,
      steps: source.scenario.steps.length,
      path: source.path ?? null,
      baseUrl: baseUrl ?? null,
      browser: options.engine ?? runtime.config.browser.engine,
    }));
    if (options.json) {
      printJson({ tests: preview, count: preview.length });
      return;
    }
    header("Dry run");
    table(
      ["ID", "Name", "Suite", "Steps", "Base URL", "Browser"],
      preview.map((entry) => [entry.id, entry.name, entry.suite ?? "—", entry.steps, entry.baseUrl ?? "—", entry.browser]),
    );
    hint("No browser was launched and no results were written.");
    return;
  }

  const setupServer = options.start ? await startSetupServer(options.start) : null;
  let run;
  try {
    if (options.waitOn) {
      const timeoutMs = (options.waitOnTimeout ? Number(options.waitOnTimeout) : 60) * 1000;
      hint(`Waiting for ${options.waitOn} (up to ${timeoutMs / 1000}s)…`);
      await waitForUrl(options.waitOn, timeoutMs);
    }

    run = await runtime.engine.runner.run(
      sources.map((source) => source.scenario),
      {
        baseUrl,
        parallel:
          options.parallel === "auto"
            ? availableParallelism()
            : options.parallel !== undefined
              ? Number(options.parallel)
              : undefined,
        slowMo: options.slowMo !== undefined ? Number(options.slowMo) : undefined,
        runGroupId: options.runGroupId,
        retries: options.retries !== undefined ? Number(options.retries) : undefined,
        retryDelay: runtime.config.execution.retryDelay,
        timeout: runtime.config.execution.timeout,
        headed: options.headed,
        engine: options.engine as "chromium" | "firefox" | "webkit" | undefined,
        label: options.label,
        onProgress: progressPrinter(options),
      },
    );
  } finally {
    if (setupServer) await stopSetupServer(setupServer);
  }

  try {
    if (options.json) {
      printJson(run);
    } else {
      section("Results");
      table(
        ["Test", "Status", "Steps", "Duration", "Attempts"],
        run.executions.map((execution) => [
          execution.scenario.name,
          statusLabel(execution.status),
          `${execution.steps.filter((s) => s.status === "passed").length}/${execution.steps.length}`,
          formatDuration(execution.durationMs),
          execution.attempts,
        ]),
      );
      console.log(
        `\n  ${pc.bold("Total")} ${run.summary.total}   ${pc.green("passed")} ${run.summary.passed}   ${pc.red("failed")} ${run.summary.failed}   ${pc.yellow("skipped")} ${run.summary.skipped}   ${pc.gray("duration")} ${formatDuration(run.summary.durationMs)}`,
      );
      console.log(`  ${pc.gray("run")} ${run.id}   ${pc.gray("report")} fhraqa report ${run.id}`);
      if (run.executions.some((execution) => execution.error)) {
        section("Failure analysis");
        for (const execution of run.executions.filter((item) => item.investigation)) {
          console.log(`  ${pc.red(execution.scenario.name)}: ${execution.investigation!.summary}`);
          for (const cause of execution.investigation!.likelyCauses.slice(0, 3)) bullet(cause);
        }
      }
    }
  } finally {
    await runtime.browser.shutdownAll().catch(() => undefined);
  }

  if (run.status === "failed") {
    const failedTests = run.executions.filter((execution) => execution.status === "failed");
    const allQuarantined =
      !options.onlyQuarantined &&
      failedTests.length > 0 &&
      failedTests.every((execution) => quarantined.has(execution.scenario.id));
    if (allQuarantined) {
      if (!options.json) console.log(pc.yellow("\n  All failures belong to quarantined tests; the exit code stays 0."));
    } else {
      process.exitCode = 1;
    }
  }
  if (run.status === "cancelled") process.exitCode = 130;
}

/** Re-execute only the failed or cancelled cases of a previous run. */
export async function rerunCommand(runId: string, options: TestRunOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const run = await resolveRun(runtime, runId);
  const failed = run.executions.filter(
    (execution) => execution.status === "failed" || execution.status === "cancelled",
  );

  if (failed.length === 0) {
    console.log(pc.green("✔") + ` Run ${run.id} has no failed or cancelled cases to rerun.`);
    return;
  }
  if (options.dryRun) {
    const preview = failed.map((execution) => ({
      id: execution.scenario.id,
      name: execution.scenario.name,
      previousStatus: execution.status,
    }));
    if (options.json) {
      printJson({ runId: run.id, baseUrl: run.baseUrl ?? null, cases: preview });
      return;
    }
    header(`Rerun preview for ${run.id}`);
    table(["ID", "Name", "Previous"], preview.map((entry) => [entry.id, entry.name, entry.previousStatus]));
    hint("No browser was launched; re-run without --dry-run to execute these cases.");
    return;
  }

  hint(`Rerunning ${failed.length} failed/errored case(s) from ${run.id}`);
  const rerun = await runtime.engine.runner.run(
    failed.map((execution) => execution.scenario),
    {
      baseUrl: run.baseUrl,
      retries: options.retries !== undefined ? Number(options.retries) : undefined,
      retryDelay: runtime.config.execution.retryDelay,
      headed: options.headed,
      engine: options.engine as "chromium" | "firefox" | "webkit" | undefined,
      label: `rerun:${run.id}`,
      onProgress: progressPrinter(options),
    },
  );

  if (options.json) {
    printJson({ original: run.id, rerun });
  } else {
    section("Rerun results");
    table(
      ["Test", "Status", "Steps", "Duration"],
      rerun.executions.map((execution) => [
        execution.scenario.name,
        statusLabel(execution.status),
        `${execution.steps.filter((step) => step.status === "passed").length}/${execution.steps.length}`,
        formatDuration(execution.durationMs),
      ]),
    );
    console.log(
      `\n  ${pc.bold("Total")} ${rerun.summary.total}   ${pc.green("passed")} ${rerun.summary.passed}   ${pc.red("failed")} ${rerun.summary.failed}`,
    );
  }
  if (rerun.status === "failed") process.exitCode = 1;
  if (rerun.status === "cancelled") process.exitCode = 130;
}

export async function testList(options: { suite?: string; json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  let sources = await runtime.engine.parser.parseAll();
  if (options.suite) sources = sources.filter((source) => source.suite === options.suite);
  if (options.json) {
    printJson(sources.map((source) => ({ ...source.scenario, path: source.path, suite: source.suite })));
    return;
  }
  console.log(banner());
  header("Test scenarios");
  table(
    ["ID", "Name", "Suite", "Steps", "Source", "Path"],
    sources.map((source) => [
      source.scenario.id,
      source.scenario.name,
      source.suite ?? "—",
      source.scenario.steps.length,
      source.scenario.source,
      source.path ?? "—",
    ]),
  );
}

export async function testShow(id: string, options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const sources = await runtime.engine.parser.parseAll();
  const source = sources.find(
    (item) =>
      item.scenario.id === id ||
      item.scenario.id.startsWith(id) ||
      item.scenario.name.toLowerCase() === id.toLowerCase(),
  );
  if (!source) throw new Error(`No scenario matching "${id}".`);
  if (options.json) {
    printJson(source.scenario);
    return;
  }
  console.log(banner());
  header(source.scenario.name);
  console.log(`  ${pc.gray("id")}     ${source.scenario.id}`);
  console.log(`  ${pc.gray("goal")}   ${source.scenario.goal}`);
  console.log(`  ${pc.gray("tags")}   ${source.scenario.tags.join(", ") || "—"}`);
  section("Steps");
  for (const [index, step] of source.scenario.steps.entries()) {
    console.log(`  ${pc.gray(String(index + 1).padStart(2))}  ${pc.bold(step.kind)}  ${step.instruction}`);
  }
}

export function registerTest(program: Command): void {
  const test = program.command("test").description("Generate, inspect and execute tests");

  test
    .command("create")
    .description("Generate a test scenario from a natural-language task")
    .requiredOption("--task <task>", "what the test should verify")
    .option("--goal <goal>", "alias for --task")
    .option("-o, --output <path>", "where to write the scenario JSON")
    .option("--base-url <url>", "base URL hint for the planner")
    .option("--json", "machine-readable output")
    .action(testCreate);

  test
    .command("run [target]")
    .description("Execute all scenarios, one scenario, or a suite")
    .option("-s, --suite <name>", "only run scenarios in this suite")
    .option("-t, --tag <tag>", "filter by tag (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--retries <n>", "override retry count")
    .option("--headed", "show the browser window")
    .option("--engine <engine>", "override browser engine")
    .option("--label <label>", "label for the run")
    .option("--base-url <url>", "override base URL")
    .option("--dry-run", "print what would run without launching a browser")
    .option("--shard-index <n>", "1-indexed shard to run (requires --shard-count)")
    .option("--shard-count <n>", "split tests across this many shards")
    .option("--start <command>", "command to boot the app before running (stopped afterwards)")
    .option("--wait-on <url>", "wait until this URL responds before running")
    .option("--wait-on-timeout <seconds>", "timeout for --wait-on (default 60)")
    .option("--changed [base]", "only run tests related to the git diff against base")
    .option("--parallel <n>", "number of tests to run concurrently (or 'auto')")
    .option("--slow-mo <ms>", "delay between browser steps in milliseconds")
    .option("--run-group-id <uuid>", "attach this run to a caller-chosen run group")
    .option("--skip-quarantined", "do not run quarantined tests")
    .option("--only-quarantined", "run only quarantined tests and let them affect the exit code")
    .option("--env <name>", "use a configured environment (base URL + variables)")
    .option("--from-snapshot <dir>", "replay a snapshot created by `fhraqa snapshot`")
    .option("--json", "machine-readable output")
    .action(testRun);

  program
    .command("rerun <run-id>")
    .description("Re-execute only the failed or cancelled cases of a run")
    .option("--dry-run", "print the cases that would rerun without launching a browser")
    .option("--retries <n>", "override retry count")
    .option("--headed", "show the browser window")
    .option("--engine <engine>", "override browser engine")
    .option("--json", "machine-readable output")
    .action(rerunCommand);

  test
    .command("list")
    .description("List discovered test scenarios")
    .option("-s, --suite <name>", "filter by suite")
    .option("--json", "machine-readable output")
    .action(testList);

  test
    .command("show <id>")
    .description("Show a generated or imported scenario")
    .option("--json", "machine-readable output")
    .action(testShow);
}

