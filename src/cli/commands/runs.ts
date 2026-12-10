import type { Command } from "commander";
import pc from "picocolors";
import type { RunStatus } from "../../engine/types.js";
import { formatDuration, header, keyValue, printJson, section, statusLabel, table } from "../ui.js";
import { buildRuntime, resolveRun } from "../context.js";

export async function runsList(options: {
  limit?: string;
  status?: string;
  json?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const runs = await runtime.engine.store.list({
    limit: options.limit ? Number(options.limit) : 20,
    status: options.status as RunStatus | undefined,
  });
  if (options.json) {
    printJson(runs);
    return;
  }
  console.log(pc.bold("\nExecution runs"));
  table(
    ["Run ID", "Status", "Mode", "Tests", "Pass", "Fail", "Duration", "Created"],
    runs.map((run) => [
      run.id,
      statusLabel(run.status),
      run.mode + (run.suite ? `:${run.suite}` : ""),
      run.summary.total,
      run.summary.passed,
      run.summary.failed,
      formatDuration(run.summary.durationMs),
      new Date(run.createdAt).toLocaleString(),
    ]),
  );
}

export async function runsShow(id: string, options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const run = await resolveRun(runtime, id);
  if (options.json) {
    printJson(run);
    return;
  }
  header(`Run ${run.id}`);
  keyValue([
    ["status", statusLabel(run.status)],
    ["mode", run.mode + (run.suite ? ` / ${run.suite}` : "")],
    ["label", run.label ?? "—"],
    ["base URL", run.baseUrl ?? "—"],
    ["created", run.createdAt],
    ["updated", run.updatedAt],
    ["duration", formatDuration(run.summary.durationMs)],
  ]);

  section("Executions");
  for (const execution of run.executions) {
    console.log(
      `\n  ${statusLabel(execution.status)}  ${pc.bold(execution.scenario.name)}  ${pc.gray(`(${formatDuration(execution.durationMs)}, ${execution.attempts} attempt(s))`)}`,
    );
    table(
      ["#", "Status", "Kind", "Instruction", "Duration"],
      execution.steps.map((step) => [
        step.index + 1,
        statusLabel(step.status),
        step.step.kind,
        step.step.instruction,
        formatDuration(step.durationMs),
      ]),
    );
    if (stepErrors(execution.steps).length) {
      section("Errors");
      for (const error of stepErrors(execution.steps)) console.log(`  ${pc.red(error)}`);
    }
    if (execution.investigation) {
      section("AI investigation");
      console.log(`  ${execution.investigation.summary}`);
      for (const cause of execution.investigation.likelyCauses) console.log(`    • ${cause}`);
      for (const fix of execution.investigation.recommendedFixes) console.log(`    → ${fix}`);
    }
  }
}

function stepErrors(steps: Array<{ error?: string }>): string[] {
  return steps.map((step) => step.error).filter((error): error is string => Boolean(error));
}

export async function runsCancel(id: string): Promise<void> {
  const runtime = await buildRuntime();
  const run = await resolveRun(runtime, id);
  if (run.status !== "running" && run.status !== "queued") {
    throw new Error(`Run ${run.id} is already ${run.status} and cannot be cancelled.`);
  }
  const cancelled = await runtime.engine.runner.cancel(run.id);
  if (!cancelled) {
    throw new Error(`Run ${run.id} is not active in this process. Start it with \`fhraqa test run\` first.`);
  }
  console.log(pc.green("✔") + ` Cancellation requested for ${run.id}`);
}

export async function runsDelete(id: string): Promise<void> {
  const runtime = await buildRuntime();
  const run = await resolveRun(runtime, id);
  const removed = await runtime.engine.store.delete(run.id);
  if (!removed) throw new Error(`Could not delete ${run.id}.`);
  console.log(pc.green("✔") + ` Deleted ${run.id}`);
}

export function registerRuns(program: Command): void {
  const runs = program.command("runs").description("Inspect and control execution runs");

  runs
    .command("list")
    .description("List recent runs")
    .option("-n, --limit <n>", "maximum number of runs")
    .option("--status <status>", "filter by status")
    .option("--json", "machine-readable output")
    .action(runsList);

  runs.command("show <run-id>").description("Show full run details").option("--json", "machine-readable output").action(runsShow);
  runs.command("cancel <run-id>").description("Request cancellation of an active run").action(runsCancel);
  runs.command("delete <run-id>").description("Delete a persisted run").action(runsDelete);
}
