import { spawn, type ChildProcess } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { ensureDir, writeJson } from "../../utils/fs.js";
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
import { buildRuntime, launchOptions } from "../context.js";
import { selectChangedSources } from "../../ai/selection.js";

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
  const runtime = await buildRuntime({ json: options.json });
  let sources = await runtime.engine.parser.parseAll();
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
      baseUrl: options.baseUrl ?? runtime.config.project.baseUrl ?? null,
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
        baseUrl: options.baseUrl ?? runtime.config.project.baseUrl,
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
      return;
    }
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
  } finally {
    await runtime.browser.shutdownAll().catch(() => undefined);
  }

  if (run.status === "failed") process.exitCode = 1;
  if (run.status === "cancelled") process.exitCode = 130;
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
    .option("--json", "machine-readable output")
    .action(testRun);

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

