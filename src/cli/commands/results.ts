import { basename, dirname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import type { RunRecord, RunStatus } from "../../engine/types.js";
import { AuthError, FhraqaError, NotFoundError, toErrorMessage } from "../../utils/errors.js";
import { ensureDir, fileSize, listFiles, readJson, writeJson } from "../../utils/fs.js";
import { newId, nowIso } from "../../utils/id.js";
import { formatDuration, header, keyValue, printJson, section, statusLabel, table } from "../ui.js";
import { buildRuntime, resolveRun } from "../context.js";

const RUN_STATUSES: readonly RunStatus[] = ["queued", "running", "passed", "failed", "cancelled"];

function parseLimit(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new FhraqaError(`Invalid --limit "${raw}".`, {
      code: "INVALID_ARGUMENT",
      hint: "Use a non-negative integer, for example --limit 20.",
    });
  }
  return value;
}

function parseStatus(raw?: string): RunStatus | undefined {
  if (raw === undefined) return undefined;
  const status = raw.toLowerCase() as RunStatus;
  if (!RUN_STATUSES.includes(status)) {
    throw new FhraqaError(`Unknown run status "${raw}".`, {
      code: "INVALID_ARGUMENT",
      hint: `Expected one of: ${RUN_STATUSES.join(", ")}.`,
    });
  }
  return status;
}

function resolvePath(root: string, value: string): string {
  return isAbsolute(value) ? value : join(root, value);
}

export async function resultsCommand(options: {
  limit?: string;
  json?: boolean;
  status?: string;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const runs = await runtime.engine.store.list({
    limit: parseLimit(options.limit) ?? 20,
    status: parseStatus(options.status),
  });

  const rows = runs.map((run) => ({
    id: run.id,
    status: run.status,
    label: run.label ?? null,
    suite: run.suite ?? null,
    mode: run.mode,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt ?? null,
    total: run.summary.total,
    passed: run.summary.passed,
    failed: run.summary.failed,
    skipped: run.summary.skipped,
    durationMs: run.summary.durationMs,
    artifactCount: run.artifacts.length,
  }));

  if (options.json) {
    printJson(rows);
    return;
  }

  header("Persisted results");
  table(
    ["Run ID", "Status", "Label", "Suite", "Created", "Tests", "Pass", "Fail", "Skip", "Duration", "Artifacts"],
    rows.map((row) => [
      row.id,
      statusLabel(row.status),
      row.label ?? "—",
      row.suite ?? "—",
      new Date(row.createdAt).toLocaleString(),
      row.total,
      row.passed,
      row.failed,
      row.skipped,
      formatDuration(row.durationMs),
      row.artifactCount,
    ]),
  );
  if (rows.length > 0) {
    console.log(
      pc.gray(
        `\n  ${rows.length} run(s) · ${rows.reduce((sum, row) => sum + row.passed, 0)} passed · ${rows.reduce((sum, row) => sum + row.failed, 0)} failed · ${rows.reduce((sum, row) => sum + row.artifactCount, 0)} artifact(s)`,
      ),
    );
  }
}

export async function resultsUploadCommand(options: {
  id?: string;
  all?: boolean;
  json?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });

  // The cloud client caches stored credentials lazily; prime it before the guard.
  await runtime.cloud.getCredentials();
  if (!runtime.cloud.isAuthenticated()) {
    throw new AuthError("Not authenticated. Sign in before uploading results.", "Run `fhraqa login` first.");
  }

  let runs: RunRecord[];
  if (options.id) {
    runs = [await resolveRun(runtime, options.id)];
  } else if (options.all) {
    runs = await runtime.engine.store.list();
  } else {
    throw new FhraqaError("Select results to upload with --id <run-id> or --all.", {
      code: "INVALID_ARGUMENT",
      hint: "Run `fhraqa results` to find a run id.",
    });
  }
  if (runs.length === 0) {
    throw new NotFoundError("No persisted runs to upload", "Run `fhraqa test run` first.");
  }

  const uploaded: Array<{
    id: string;
    status: string;
    artifactsUploaded: number;
    artifactsTotal: number;
    bytes: number;
    errors: string[];
  }> = [];
  const failed: Array<{ id: string; error: string }> = [];

  for (const run of runs) {
    try {
      await runtime.cloud.pushRun(run);
      const errors: string[] = [];
      let bytes = 0;
      for (const artifact of run.artifacts) {
        bytes += fileSize(artifact);
        try {
          await runtime.cloud.uploadArtifact(run.id, artifact, { runId: run.id });
        } catch (error) {
          errors.push(`${artifact}: ${toErrorMessage(error)}`);
        }
      }
      uploaded.push({
        id: run.id,
        status: run.status,
        artifactsUploaded: run.artifacts.length - errors.length,
        artifactsTotal: run.artifacts.length,
        bytes,
        errors,
      });
    } catch (error) {
      failed.push({ id: run.id, error: toErrorMessage(error) });
    }
  }

  if (uploaded.length === 0) {
    throw new FhraqaError(
      `No runs were uploaded. ${failed.map((entry) => `${entry.id}: ${entry.error}`).join("; ")}`.trim(),
      { code: "UPLOAD_FAILED", hint: "Check the cloud endpoint and your credentials." },
    );
  }

  const summary = {
    endpoint: runtime.cloud.endpoint,
    runsUploaded: uploaded.length,
    runsFailed: failed.length,
    artifactsUploaded: uploaded.reduce((sum, entry) => sum + entry.artifactsUploaded, 0),
    artifactsFailed: uploaded.reduce((sum, entry) => sum + entry.errors.length, 0),
    bytes: uploaded.reduce((sum, entry) => sum + entry.bytes, 0),
  };

  if (options.json) {
    printJson({ summary, uploaded, failed });
    return;
  }

  header("Upload results");
  keyValue([
    ["endpoint", summary.endpoint],
    ["runs uploaded", summary.runsUploaded],
    ["runs failed", summary.runsFailed],
    ["artifacts uploaded", summary.artifactsUploaded],
    ["artifacts failed", summary.artifactsFailed],
    ["bytes described", summary.bytes],
  ]);
  section("Runs");
  table(
    ["Run ID", "Status", "Artifacts", "Bytes", "Result"],
    uploaded.map((entry) => [
      entry.id,
      statusLabel(entry.status),
      `${entry.artifactsUploaded}/${entry.artifactsTotal}`,
      entry.bytes,
      entry.errors.length === 0 ? pc.green("uploaded") : pc.yellow("partial"),
    ]),
  );
  for (const entry of uploaded) {
    for (const error of entry.errors) console.log(pc.yellow(`  ! ${error}`));
  }
  for (const entry of failed) console.log(pc.red(`  ✗ ${entry.id}: ${entry.error}`));
}

export async function resultsMergeCommand(options: {
  files?: string[];
  output?: string;
  json?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });

  const paths = options.files?.length
    ? options.files.map((file) => resolvePath(runtime.paths.root, file))
    : listFiles(runtime.engine.store.dir)
        .filter((file) => file.toLowerCase().endsWith(".json") && basename(file) !== "index.json")
        .sort();
  if (paths.length === 0) {
    throw new NotFoundError("Run JSON files to merge", "Run `fhraqa test run` first, or pass --file <path>.");
  }

  const runs: RunRecord[] = [];
  for (const path of paths) {
    const run = readJson<RunRecord>(path);
    if (!run || typeof run.id !== "string" || !run.summary || !Array.isArray(run.executions)) {
      throw new FhraqaError(`Not a valid fhraqa run JSON file: ${path}`, {
        code: "INVALID_RUN_FILE",
        hint: "Pass exported run JSON files created by `fhraqa test run`.",
      });
    }
    runs.push(run);
  }

  const id = newId("merged");
  const createdAt = runs.map((run) => run.createdAt).filter(Boolean).sort()[0] ?? nowIso();
  const finishCandidates = runs
    .map((run) => run.finishedAt ?? run.updatedAt)
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort();
  const summary = runs.reduce(
    (total, run) => ({
      total: total.total + (run.summary.total || run.executions.length),
      passed: total.passed + (run.summary.passed || 0),
      failed: total.failed + (run.summary.failed || 0),
      skipped: total.skipped + (run.summary.skipped || 0),
      durationMs: total.durationMs + (run.summary.durationMs || 0),
    }),
    { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 },
  );
  const status: RunRecord["status"] = runs.some((run) => run.status === "failed")
    ? "failed"
    : runs.every((run) => run.status === "passed")
      ? "passed"
      : runs.every((run) => run.status === "cancelled")
        ? "cancelled"
        : "queued";

  const merged: RunRecord = {
    id,
    status,
    mode: "suite",
    label: `Merged ${runs.length} run(s)`,
    ...(runs.find((run) => run.baseUrl)?.baseUrl
      ? { baseUrl: runs.find((run) => run.baseUrl)!.baseUrl }
      : {}),
    createdAt,
    updatedAt: nowIso(),
    ...(finishCandidates.length > 0 ? { finishedAt: finishCandidates[finishCandidates.length - 1] } : {}),
    executions: runs.flatMap((run) => run.executions),
    summary,
    artifacts: [...new Set(runs.flatMap((run) => run.artifacts))],
  };

  const token = id.startsWith("merged_") ? id.slice("merged_".length) : id;
  const output = options.output
    ? resolvePath(runtime.paths.root, options.output)
    : join(runtime.paths.runsDir, `merged-${token}.json`);
  ensureDir(dirname(output));
  writeJson(output, merged);
  await runtime.engine.store.save(merged);

  if (options.json) {
    printJson({
      id: merged.id,
      path: output,
      status: merged.status,
      summary: merged.summary,
      artifactCount: merged.artifacts.length,
      sources: paths,
    });
    return;
  }

  header(`Merged results ${merged.id}`);
  keyValue([
    ["path", output],
    ["source runs", runs.length],
    ["status", statusLabel(merged.status)],
    ["executions", merged.executions.length],
    ["artifacts", merged.artifacts.length],
    ["duration", formatDuration(merged.summary.durationMs)],
  ]);
  table(
    ["Tests", "Pass", "Fail", "Skip", "Duration"],
    [[summary.total, summary.passed, summary.failed, summary.skipped, formatDuration(summary.durationMs)]],
  );
}

interface UncleanReason {
  runId: string;
  status: string;
  reasons: string[];
  recovered: boolean;
}

/** A run is clean only when it passed outright, with no recovery involved. */
function uncleanReasons(run: RunRecord): UncleanReason | null {
  const reasons: string[] = [];
  if (run.status === "failed") reasons.push("run failed");
  else if (run.status === "cancelled") reasons.push("run cancelled");
  else if (run.status !== "passed") reasons.push(`run is ${run.status}`);

  const recovered = run.executions.some(
    (execution) =>
      execution.attempts > 1 ||
      execution.steps.some((step) => (step.reasoning ?? "").includes("Recovery:")),
  );
  if (recovered && run.status === "passed") reasons.push("passed only after failure recovery");
  if (run.status === "passed" && run.executions.some((execution) => execution.investigation)) {
    reasons.push("run carries a failure investigation");
  }
  if (reasons.length === 0) return null;
  return { runId: run.id, status: run.status, reasons, recovered };
}

export async function resultsCheckCommand(folder: string | undefined, options: {
  allowRecovered?: boolean;
  allowEmpty?: boolean;
  json?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  let runs: RunRecord[];
  if (folder) {
    const dir = resolvePath(runtime.paths.root, folder);
    const paths = listFiles(dir).filter(
      (file) => file.toLowerCase().endsWith(".json") && basename(file) !== "index.json",
    );
    runs = paths
      .map((path) => readJson<RunRecord>(path))
      .filter((run): run is RunRecord => Boolean(run && typeof run.id === "string" && run.summary));
  } else {
    runs = await runtime.engine.store.list();
  }

  if (runs.length === 0) {
    if (!options.allowEmpty) {
      throw new NotFoundError("No runs to check", "Run tests first, or pass --allow-empty in CI.");
    }
    if (options.json) printJson({ clean: true, summary: { total: 0 }, uncleanRuns: [] });
    else console.log(pc.gray("No runs to check (--allow-empty)."));
    return;
  }

  const unclean = runs
    .map((run) => uncleanReasons(run))
    .filter((entry): entry is UncleanReason => entry !== null)
    .filter((entry) => !(options.allowRecovered && entry.recovered && entry.reasons.every((reason) => reason === "passed only after failure recovery")))
    .map((entry) => ({
      ...entry,
      reasons: options.allowRecovered ? entry.reasons.filter((reason) => reason !== "passed only after failure recovery") : entry.reasons,
    }))
    .filter((entry) => entry.reasons.length > 0);

  const summary = {
    total: runs.length,
    clean: runs.length - unclean.length,
    failed: runs.filter((run) => run.status === "failed").length,
    cancelled: runs.filter((run) => run.status === "cancelled").length,
    recovered: runs.filter((run) => uncleanReasons(run)?.recovered).length,
  };
  const clean = unclean.length === 0;

  if (options.json) {
    printJson({ clean, summary, uncleanRuns: unclean });
  } else {
    header("Results check");
    table(
      ["Run ID", "Status", "Reasons"],
      unclean.map((entry) => [entry.runId, statusLabel(entry.status), entry.reasons.join("; ")]),
    );
    keyValue([
      ["total runs", summary.total],
      ["clean", summary.clean],
      ["failed", summary.failed],
      ["cancelled", summary.cancelled],
      ["recovered", summary.recovered],
    ]);
    console.log(clean ? pc.green("\n  ✔ Results are clean.") : pc.red("\n  ✖ Results are not clean."));
  }
  if (!clean) process.exitCode = 1;
}

export async function resultsViewCommand(folder: string | undefined, runId: string | undefined, options: { port?: string }): Promise<void> {
  const { createServer } = await import("node:http");
  const { renderHtml } = await import("./report.js");
  const runtime = await buildRuntime();
  const dir = folder ? resolvePath(runtime.paths.root, folder) : runtime.engine.store.dir;
  const port = options.port ? Number(options.port) : 58889;

  const loadRuns = (): RunRecord[] =>
    listFiles(dir)
      .filter((file) => file.toLowerCase().endsWith(".json") && basename(file) !== "index.json")
      .sort()
      .map((path) => readJson<RunRecord>(path))
      .filter((run): run is RunRecord => Boolean(run && typeof run.id === "string" && run.summary));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const runs = loadRuns();
    const match = /^\/run\/([^/]+?)(\.json)?$/.exec(url.pathname);
    if (match) {
      const run = runs.find((entry) => entry.id === decodeURIComponent(match[1]!));
      if (!run) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Run not found");
        return;
      }
      if (match[2]) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(run, null, 2));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderHtml(run));
      return;
    }
    const rows = runs
      .map(
        (run) =>
          `<tr><td><a href="/run/${encodeURIComponent(run.id)}">${run.id}</a></td><td class="${run.status}">${run.status}</td><td>${run.summary.total}</td><td>${run.summary.passed}</td><td>${run.summary.failed}</td><td>${new Date(run.createdAt).toLocaleString()}</td></tr>`,
      )
      .join("");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>fhraqa results</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;margin:3rem auto;max-width:900px;color:#1b1f2a}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.5rem .7rem;border-bottom:1px solid #e3e6ec;font-size:.9rem}
th{color:#667}.passed{color:#12805c}.failed{color:#c02638}a{color:#0b62d6}</style></head>
<body><h1>fhraqa results</h1><p>${runs.length} run(s) from <code>${dir}</code></p>
<table><tr><th>Run</th><th>Status</th><th>Tests</th><th>Pass</th><th>Fail</th><th>Created</th></tr>${rows}</table>
<p><a href="/run/${runId ?? runs[0]?.id ?? ""}">Open latest run report</a></p></body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(pc.green("✔") + ` Result viewer at http://127.0.0.1:${port}`);
  console.log(pc.gray("  Press Ctrl+C to stop."));
  await new Promise<void>((resolve) => {
    const stop = () => server.close(() => resolve());
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

type CompareKind = "unchanged" | "fixed" | "regressed" | "changed" | "added" | "missing";

export async function resultsCompareCommand(
  leftId: string,
  rightId: string,
  options: { json?: boolean },
): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const left = await resolveRun(runtime, leftId);
  const right = await resolveRun(runtime, rightId);

  const indexOf = (run: RunRecord) =>
    new Map(run.executions.map((execution) => [execution.scenario.id, { status: execution.status, name: execution.scenario.name }]));
  const before = indexOf(left);
  const after = indexOf(right);
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort();

  const entries = ids.map((id) => {
    const prev = before.get(id);
    const next = after.get(id);
    const from = prev?.status ?? "missing";
    const to = next?.status ?? "missing";
    const kind: CompareKind =
      from === to
        ? "unchanged"
        : from === "missing"
          ? "added"
          : to === "missing"
            ? "missing"
            : from === "failed" && to === "passed"
              ? "fixed"
              : from === "passed" && to === "failed"
                ? "regressed"
                : "changed";
    return { scenarioId: id, name: next?.name ?? prev?.name ?? id, before: from, after: to, kind };
  });

  const summary = {
    total: entries.length,
    fixed: entries.filter((entry) => entry.kind === "fixed").length,
    regressed: entries.filter((entry) => entry.kind === "regressed").length,
    changed: entries.filter((entry) => entry.kind === "changed").length,
    added: entries.filter((entry) => entry.kind === "added").length,
    missing: entries.filter((entry) => entry.kind === "missing").length,
    unchanged: entries.filter((entry) => entry.kind === "unchanged").length,
  };

  if (options.json) {
    printJson({ left: left.id, right: right.id, summary, entries });
    return;
  }
  header(`Compare ${left.id} → ${right.id}`);
  keyValue([
    ["fixed", summary.fixed],
    ["regressed", summary.regressed],
    ["changed", summary.changed],
    ["added", summary.added],
    ["missing", summary.missing],
    ["unchanged", summary.unchanged],
  ]);
  table(
    ["Test", "Before", "After", "Change"],
    entries
      .filter((entry) => entry.kind !== "unchanged")
      .map((entry) => [
        entry.name,
        entry.before,
        entry.after,
        entry.kind === "regressed" ? pc.red(entry.kind) : entry.kind === "fixed" ? pc.green(entry.kind) : entry.kind,
      ]),
  );
  console.log(
    pc.gray(
      "\n  A status change is an observation, not proof that a defect was introduced or fixed.",
    ),
  );
}

export function registerResults(program: Command): void {
  const results = program
    .command("results")
    .description("Inspect, upload and merge persisted execution results")
    .option("-n, --limit <n>", "maximum number of runs to display")
    .option("--status <status>", "filter by run status")
    .option("--json", "machine-readable output")
    .action(resultsCommand);

  results
    .command("upload")
    .description("Upload persisted runs and their artifacts to fhraqa cloud")
    .option("--id <run-id>", "upload a single run (id prefix is accepted)")
    .option("--all", "upload every persisted run")
    .option("--json", "machine-readable output")
    .action(resultsUploadCommand);

  results
    .command("merge")
    .description("Merge multiple run JSON files into one suite run")
    .option("--file <path>", "run JSON file to merge (repeatable)", (value: string, previous: string[] = []) => [
      ...previous,
      value,
    ])
    .option("-o, --output <path>", "where to write the merged run JSON")
    .option("--json", "machine-readable output")
    .action(resultsMergeCommand);

  results
    .command("check [folder]")
    .description("Exit non-zero when any run is not clean (CI gate)")
    .option("--allow-recovered", "treat runs that passed after recovery as clean")
    .option("--allow-empty", "succeed when there are no runs")
    .option("--json", "machine-readable output")
    .action(resultsCheckCommand);

  results
    .command("view [folder] [run-id]")
    .description("Serve a local read-only viewer for persisted runs")
    .option("--port <port>", "port for the viewer (default 58889)")
    .action(resultsViewCommand);

  results
    .command("compare <left-run> <right-run>")
    .description("Compare statuses between two runs (e.g. before and after a fix)")
    .option("--json", "machine-readable output")
    .action(resultsCompareCommand);
}
