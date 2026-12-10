import type { Command } from "commander";
import pc from "picocolors";
import type { RemoteRunRequest } from "../../cloud/types.js";
import type { TestScenario } from "../../ai/types.js";
import { banner, header, keyValue, printJson, section, table } from "../ui.js";
import { buildRuntime, type Runtime } from "../context.js";

export async function cloudStatus(options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const status = await runtime.cloud.status();
  if (options.json) {
    printJson(status);
    return;
  }
  console.log(banner());
  header("Cloud status");
  keyValue([
    ["authenticated", status.authenticated ? pc.green("yes") : pc.yellow("no")],
    ["endpoint", status.endpoint],
    ["account", status.account ?? "—"],
    ["project", runtime.config.cloud.projectId ?? "—"],
    ["last sync", status.lastSyncAt ?? "never"],
    ["workers", status.connectedWorkers],
  ]);
  if (!status.authenticated) console.log(pc.gray("\n  Sign in with `fhraqa login` to enable sync and remote runs."));
}

export async function cloudSync(options: { json?: boolean; dryRun?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  if (options.dryRun) {
    const scenarios = await runtime.engine.parser.parseAll();
    if (options.json) printJson({ scenarios: scenarios.length, dryRun: true });
    else console.log(`Would sync ${scenarios.length} local scenario(s) to ${runtime.config.cloud.endpoint}`);
    return;
  }
  const { syncProject } = await import("../../cloud/sync.js");
  const result = await syncProject({
    client: runtime.cloud,
    parser: runtime.engine.parser,
    store: runtime.engine.store,
    config: runtime.config,
    projectRoot: runtime.paths.root,
  });
  if (options.json) {
    printJson(result);
    return;
  }
  console.log(banner());
  header("Cloud sync");
  keyValue([
    ["pushed", result.pushed],
    ["pulled", result.pulled],
    ["skipped", result.skipped],
    ["synced at", result.syncedAt],
  ]);
  section("Changes");
  table(
    ["Type", "ID", "Action", "Reason"],
    result.changes.map((change) => [change.type, change.id, change.action, change.reason ?? "—"]),
  );
}

export interface CloudConnectOptions {
  interval?: string;
  goal?: string;
  suite?: string;
  json?: boolean;
}

async function jobHandler(runtime: Runtime, options: CloudConnectOptions, job: RemoteRunRequest) {
  let scenarios: TestScenario[] = [];
  if (job.payload && typeof job.payload === "object" && "scenario" in job.payload) {
    scenarios = runtime.engine.parser
      .parseModule((job.payload as { scenario: unknown }).scenario)
      .map((source) => source.scenario);
  } else if (options.goal) {
    const planned = await runtime.ai.planner.plan({ task: options.goal });
    scenarios = [planned];
  } else {
    scenarios = (await runtime.engine.parser.parseAll()).map((source) => source.scenario);
    if (options.suite) scenarios = scenarios.filter((scenario) => (scenario.tags ?? []).includes(options.suite!));
  }
  if (scenarios.length === 0) {
    return { status: "failed", payload: { reason: "No scenarios available for this job" } };
  }
  const run = await runtime.engine.runner.run(scenarios, {
    label: `cloud:${job.id}`,
    baseUrl: runtime.config.project.baseUrl,
  });
  for (const artifact of run.artifacts) {
    await runtime.cloud.uploadArtifact(run.id, artifact, { runId: run.id }).catch(() => undefined);
  }
  return { status: run.status, payload: { runId: run.id, summary: run.summary } };
}

export async function cloudConnect(options: CloudConnectOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const { connectWorker } = await import("../../cloud/connect.js");
  if (!runtime.cloud.isAuthenticated()) {
    throw new Error("Not authenticated. Run `fhraqa login` before connecting.");
  }

  const handle = await connectWorker({
    client: runtime.cloud,
    config: runtime.config,
    intervalMs: options.interval ? Number(options.interval) : 3000,
    onEvent: (message) => {
      if (!options.json) console.log(`  ${pc.gray(new Date().toISOString())}  ${message}`);
    },
    onJob: (job) => jobHandler(runtime, options, job),
  });

  if (options.json) {
    printJson({ workerId: handle.workerId, endpoint: handle.endpoint, startedAt: handle.startedAt });
    return;
  }
  console.log(banner());
  header("Connected local test environment");
  keyValue([
    ["worker", handle.workerId],
    ["endpoint", handle.endpoint],
    ["poll interval", `${options.interval ?? 3000}ms`],
  ]);
  console.log(pc.gray("  Waiting for queued runs. Press Ctrl+C to disconnect.\n"));

  await new Promise<void>((resolve) => {
    const stop = () => {
      void handle.stop().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  console.log(pc.green("✔") + ` Disconnected. Processed ${handle.processedJobs} job(s).`);
}

export function registerCloud(program: Command): void {
  const cloud = program.command("cloud").description("Connect the local runtime to fhraqa cloud");

  cloud.command("status").description("Show authentication and connection status").option("--json", "machine-readable output").action(cloudStatus);
  cloud
    .command("sync")
    .description("Synchronize scenarios and runs with the platform")
    .option("--dry-run", "show what would be synchronized")
    .option("--json", "machine-readable output")
    .action(cloudSync);
  cloud
    .command("connect")
    .description("Run a local worker that executes queued cloud jobs")
    .option("-i, --interval <ms>", "polling interval in milliseconds")
    .option("--goal <task>", "generate a scenario from this task when a job arrives")
    .option("--suite <name>", "only execute scenarios tagged with this suite")
    .option("--json", "machine-readable output")
    .action(cloudConnect);
}
