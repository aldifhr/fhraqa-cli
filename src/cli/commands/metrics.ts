import type { Command } from "commander";
import pc from "picocolors";
import { formatDuration, header, keyValue, printJson, table } from "../ui.js";
import { buildRuntime } from "../context.js";

interface TestMetric {
  id: string;
  name: string;
  status: string;
  durationMs: number;
  runId: string;
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export async function metricsCommand(options: { limit?: string; json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const runs = await runtime.engine.store.list({
    limit: options.limit ? Number(options.limit) : 200,
  });

  const tests: TestMetric[] = runs.flatMap((run) =>
    run.executions.map((execution) => ({
      id: execution.scenario.id,
      name: execution.scenario.name,
      status: execution.status,
      durationMs: execution.durationMs,
      runId: run.id,
    })),
  );

  const byTest = new Map<string, { name: string; statuses: string[]; durations: number[] }>();
  for (const test of tests) {
    const entry = byTest.get(test.id) ?? { name: test.name, statuses: [], durations: [] };
    entry.statuses.push(test.status);
    entry.durations.push(test.durationMs);
    byTest.set(test.id, entry);
  }

  const flaky = [...byTest.entries()]
    .filter(([, entry]) => entry.statuses.includes("passed") && entry.statuses.includes("failed"))
    .map(([id, entry]) => ({
      id,
      name: entry.name,
      runs: entry.statuses.length,
      failures: entry.statuses.filter((status) => status === "failed").length,
    }))
    .sort((a, b) => b.failures - a.failures);

  const failing = [...byTest.entries()]
    .map(([id, entry]) => ({
      id,
      name: entry.name,
      failures: entry.statuses.filter((status) => status === "failed").length,
    }))
    .filter((entry) => entry.failures > 0)
    .sort((a, b) => b.failures - a.failures || a.name.localeCompare(b.name))
    .slice(0, 10);

  const durations = tests.map((test) => test.durationMs).sort((a, b) => a - b);
  const passed = tests.filter((test) => test.status === "passed").length;
  const summary = {
    runs: runs.length,
    tests: tests.length,
    passed,
    failed: tests.filter((test) => test.status === "failed").length,
    passRate: tests.length > 0 ? passed / tests.length : 0,
    flaky: flaky.length,
    p50DurationMs: percentile(durations, 0.5),
    p95DurationMs: percentile(durations, 0.95),
    slowestTestMs: durations[durations.length - 1] ?? 0,
  };

  if (options.json) {
    printJson({ summary, flaky, failing, runsAnalysed: runs.map((run) => run.id) });
    return;
  }

  header(`QA metrics (${runs.length} run(s))`);
  keyValue([
    ["tests executed", summary.tests],
    ["passed", pc.green(summary.passed)],
    ["failed", pc.red(summary.failed)],
    ["pass rate", `${(summary.passRate * 100).toFixed(1)}%`],
    ["flaky tests", summary.flaky],
    ["p50 duration", formatDuration(summary.p50DurationMs)],
    ["p95 duration", formatDuration(summary.p95DurationMs)],
    ["slowest test", formatDuration(summary.slowestTestMs)],
  ]);

  if (flaky.length > 0) {
    console.log(`\n  ${pc.bold("Flaky tests")} ${pc.gray("(both passed and failed across history)")}`);
    table(["ID", "Name", "Runs", "Failures"], flaky.map((entry) => [entry.id, entry.name, entry.runs, entry.failures]));
  }
  if (failing.length > 0) {
    console.log(`\n  ${pc.bold("Most failing tests")}`);
    table(["ID", "Name", "Failures"], failing.map((entry) => [entry.id, entry.name, entry.failures]));
  }
}

export function registerMetrics(program: Command): void {
  program
    .command("metrics")
    .description("Aggregate pass rate, flakiness and duration percentiles from run history")
    .option("-n, --limit <n>", "maximum number of runs to analyse")
    .option("--json", "machine-readable output")
    .action(metricsCommand);
}
