import { join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { QuarantineStore } from "../../engine/quarantine.js";
import { printJson, table } from "../ui.js";
import { buildRuntime } from "../context.js";

async function store(): Promise<QuarantineStore> {
  const runtime = await buildRuntime();
  return new QuarantineStore(join(runtime.paths.localDir, "quarantine.json"));
}

export async function quarantineList(options: { json?: boolean }): Promise<void> {
  const entries = (await store()).list();
  if (options.json) {
    printJson(entries);
    return;
  }
  table(
    ["Test ID", "Reason", "Quarantined At", "By"],
    entries.map((entry) => [entry.testId, entry.reason, entry.createdAt, entry.createdBy ?? "—"]),
  );
}

export async function quarantineAdd(
  testId: string,
  options: { reason?: string; json?: boolean },
): Promise<void> {
  const entry = (await store()).add(testId, options.reason ?? "Quarantined from the CLI", process.env.USER ?? process.env.USERNAME);
  if (options.json) {
    printJson(entry);
    return;
  }
  console.log(pc.green("✔") + ` Quarantined ${entry.testId}`);
  console.log(pc.gray("  It still runs, but its failures no longer affect the exit code unless --only-quarantined is used."));
}

export async function quarantineRemove(testId: string, options: { json?: boolean }): Promise<void> {
  const removed = (await store()).remove(testId);
  if (options.json) {
    printJson({ testId, removed });
    return;
  }
  if (!removed) throw new Error(`"${testId}" is not quarantined.`);
  console.log(pc.green("✔") + ` Removed ${testId} from quarantine`);
}

export function registerQuarantine(program: Command): void {
  const quarantine = program
    .command("quarantine")
    .description("Manage quarantined tests")
    .option("--json", "machine-readable output")
    .action(quarantineList);

  quarantine
    .command("list")
    .description("List quarantined tests")
    .option("--json", "machine-readable output")
    .action(quarantineList);

  quarantine
    .command("add <test-id>")
    .description("Quarantine a test (keep running it, ignore its failures)")
    .option("-r, --reason <reason>", "why the test is quarantined")
    .option("--json", "machine-readable output")
    .action(quarantineAdd);

  quarantine
    .command("remove <test-id>")
    .description("Remove a test from quarantine")
    .option("--json", "machine-readable output")
    .action(quarantineRemove);
}
