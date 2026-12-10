import type { Command } from "commander";
import pc from "picocolors";
import { AIMemory, trustOf, type MemoryOutcome } from "../../ai/memory.js";
import { header, keyValue, printJson, table } from "../ui.js";
import { buildRuntime } from "../context.js";

async function memory(): Promise<AIMemory> {
  const runtime = await buildRuntime();
  return runtime.memory;
}

function formatCounters(entry: { counters: { confirmed: number; contradicted: number; helpful: number; harmful: number } }): string {
  return `+${entry.counters.confirmed}/-${entry.counters.contradicted} · h${entry.counters.helpful}/x${entry.counters.harmful}`;
}

export async function memoryList(options: { kind?: string; json?: boolean }): Promise<void> {
  const store = await memory();
  const entries = await store.list(options.kind as never);
  if (options.json) {
    printJson(entries);
    return;
  }
  table(
    ["ID", "Kind", "Key", "Status", "Trust", "Counters", "Updated"],
    entries.map((entry) => [
      entry.id,
      entry.kind,
      entry.key.slice(0, 48),
      entry.status,
      trustOf(entry).toFixed(3),
      formatCounters(entry),
      entry.updatedAt,
    ]),
  );
  console.log(pc.gray(`\n  ${entries.length} record(s). Trust is derived from outcome counters, never from record text.`));
}

export async function memoryShow(id: string, options: { json?: boolean }): Promise<void> {
  const entry = await (await memory()).show(id);
  if (!entry) throw new Error(`No memory entry matching "${id}".`);
  if (options.json) {
    printJson(entry);
    return;
  }
  header(`Memory ${entry.id}`);
  keyValue([
    ["kind", entry.kind],
    ["key", entry.key],
    ["status", entry.status],
    ["version", entry.version],
    ["trust", trustOf(entry).toFixed(3)],
    ["counters", formatCounters(entry)],
    ["provenance", entry.provenance ? JSON.stringify(entry.provenance) : "—"],
    ["created", entry.createdAt],
    ["updated", entry.updatedAt],
    ["expires", entry.expiresAt ?? "never"],
    ["invalidated", entry.invalidatedAt ?? "—"],
  ]);
  console.log(`\n  ${pc.bold("value")}\n${JSON.stringify(entry.value, null, 2)}`);
  console.log(`\n  ${pc.bold("evidence")}`);
  for (const item of entry.evidence) console.log(`    • ${typeof item === "string" ? item : JSON.stringify(item)}`);
}

async function apply(
  options: { json?: boolean; operationId?: string },
  action: (store: AIMemory) => Promise<{ applied: boolean; entry: unknown; reason?: string; operationId?: string }>,
): Promise<void> {
  const result = await action(await memory());
  if (options.json) {
    printJson(result);
    return;
  }
  if (!result.applied) {
    console.log(pc.yellow(`• ${result.reason ?? "operation not applied"}`));
    return;
  }
  console.log(pc.green("✔") + ` Applied${result.operationId ? ` (operation ${result.operationId})` : ""}`);
}

export async function memoryAccept(id: string, options: { json?: boolean; operationId?: string }): Promise<void> {
  await apply(options, (store) => store.accept(id, options.operationId));
}

export async function memoryReject(
  id: string,
  options: { reason?: string; json?: boolean; operationId?: string },
): Promise<void> {
  const reason = options.reason ?? "Rejected from the CLI";
  await apply(options, (store) => store.reject(id, reason, options.operationId));
}

export async function memoryForget(id: string, options: { json?: boolean; operationId?: string }): Promise<void> {
  await apply(options, (store) => store.forget(id, options.operationId));
}

export async function memoryOutcome(
  id: string,
  options: { outcome?: string; json?: boolean; operationId?: string },
): Promise<void> {
  const outcome = options.outcome as MemoryOutcome | undefined;
  const allowed: MemoryOutcome[] = ["confirmed", "contradicted", "helpful", "harmful"];
  if (!outcome || !allowed.includes(outcome)) {
    throw new Error(`--outcome must be one of: ${allowed.join(", ")}`);
  }
  await apply(options, (store) => store.recordOutcome(id, outcome, options.operationId));
}

export function registerMemory(program: Command): void {
  const command = program
    .command("memory")
    .description("Inspect and curate project AI memory")
    .option("--kind <kind>", "only records of this kind")
    .option("--json", "machine-readable output")
    .action(memoryList);

  command
    .command("list")
    .description("List memory records with their trust counters")
    .option("--kind <kind>", "only records of this kind")
    .option("--json", "machine-readable output")
    .action(memoryList);

  command
    .command("show <id>")
    .description("Show one record, its provenance and evidence")
    .option("--json", "machine-readable output")
    .action(memoryShow);

  command
    .command("accept <id>")
    .description("Promote a record to active after review")
    .option("--operation-id <id>", "idempotency key; repeating it is a no-op")
    .option("--json", "machine-readable output")
    .action(memoryAccept);

  command
    .command("reject <id>")
    .description("Retire a record as wrong, recording the reason")
    .option("-r, --reason <reason>", "why the record is wrong")
    .option("--operation-id <id>", "idempotency key")
    .option("--json", "machine-readable output")
    .action(memoryReject);

  command
    .command("forget <id>")
    .description("Retire a record without judging it (kept for audit)")
    .option("--operation-id <id>", "idempotency key")
    .option("--json", "machine-readable output")
    .action(memoryForget);

  command
    .command("outcome <id>")
    .description("Record how a record performed: confirmed, contradicted, helpful or harmful")
    .option("--outcome <outcome>", "confirmed | contradicted | helpful | harmful")
    .option("--operation-id <id>", "idempotency key")
    .option("--json", "machine-readable output")
    .action(memoryOutcome);
}
