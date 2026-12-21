import { renameSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { toErrorMessage } from "../utils/errors.js";
import { ensureDir, listFiles, readJson, remove, writeJson } from "../utils/fs.js";
import { newId } from "../utils/id.js";
import { log } from "../utils/logger.js";
import type { RunRecord, RunStatus, RunStore } from "./types.js";

const INDEX_FILE = "index.json";

interface IndexEntry {
  id: string;
  status: RunStatus;
  mode: RunRecord["mode"];
  suite?: string;
  label?: string;
  runGroupId?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  total: number;
  passed: number;
  failed: number;
}

/**
 * Deep-clone into a JSON-safe structure (no cycles, functions or undefined).
 * Only true ancestor cycles are marked "[Circular]"; shared references that
 * appear more than once in the tree are cloned normally.
 */
function jsonSafe(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return null;
  if (ancestors.has(value)) return "[Circular]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => jsonSafe(item, ancestors));
    const object: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const safe = jsonSafe(nested, ancestors);
      if (safe !== null) object[key] = safe;
    }
    return object;
  } finally {
    ancestors.delete(value);
  }
}

function toEntry(run: RunRecord): IndexEntry {
  return {
    id: run.id,
    status: run.status,
    mode: run.mode,
    ...(run.suite ? { suite: run.suite } : {}),
    ...(run.label ? { label: run.label } : {}),
    ...(run.runGroupId ? { runGroupId: run.runGroupId } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    total: run.summary?.total ?? 0,
    passed: run.summary?.passed ?? 0,
    failed: run.summary?.failed ?? 0,
  };
}

export class FileRunStore implements RunStore {
  constructor(readonly dir: string) {
    ensureDir(this.dir);
  }

  async save(run: RunRecord): Promise<void> {
    ensureDir(this.dir);
    const target = join(this.dir, `${run.id}.json`);
    const temp = join(this.dir, `.${run.id}.${newId("tmp")}.tmp`);
    writeJson(temp, jsonSafe(run));
    renameSync(temp, target);
    await this.writeIndex(run);
  }

  async get(id: string): Promise<RunRecord | null> {
    const resolved = await this.resolveId(id);
    if (!resolved) return null;
    return readJson<RunRecord>(join(this.dir, `${resolved}.json`));
  }

  async list(options: { limit?: number; status?: RunStatus; runGroupId?: string } = {}): Promise<RunRecord[]> {
    const entries = this.readEntries();
    let filtered = options.status ? entries.filter((entry) => entry.status === options.status) : entries;
    if (options.runGroupId) {
      filtered = filtered.filter((entry) => entry.runGroupId === options.runGroupId);
    }
    filtered.sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.updatedAt.localeCompare(a.updatedAt),
    );
    const limited = typeof options.limit === "number" && options.limit >= 0
      ? filtered.slice(0, options.limit)
      : filtered;

    const runs: RunRecord[] = [];
    for (const entry of limited) {
      const run = await this.get(entry.id);
      if (run) runs.push(run);
    }
    return runs;
  }

  async delete(id: string): Promise<boolean> {
    const resolved = await this.resolveId(id);
    if (!resolved) return false;
    remove(join(this.dir, `${resolved}.json`));
    remove(join(this.dir, `${resolved}.progress.json`));
    const remaining = this.readEntries().filter((entry) => entry.id !== resolved);
    writeJson(join(this.dir, INDEX_FILE), remaining);
    return true;
  }

  async resolveId(prefix: string): Promise<string | null> {
    const ids = this.runFiles()
      .map((file) => basename(file, ".json"))
      .sort((a, b) => a.localeCompare(b));
    if (ids.includes(prefix)) return prefix;
    return ids.find((id) => id.startsWith(prefix)) ?? null;
  }

  private runFiles(): string[] {
    return listFiles(this.dir).filter((file) => {
      const name = basename(file);
      return (
        extname(file).toLowerCase() === ".json" &&
        name !== INDEX_FILE &&
        !name.endsWith(".progress.json")
      );
    });
  }

  private readEntries(): IndexEntry[] {
    const indexed = readJson<IndexEntry[]>(join(this.dir, INDEX_FILE));
    if (Array.isArray(indexed) && indexed.length > 0) return indexed;
    // Index missing or empty: rebuild lightweight entries from run files.
    const entries: IndexEntry[] = [];
    for (const file of this.runFiles()) {
      const run = readJson<RunRecord>(file);
      if (run && typeof run.id === "string") entries.push(toEntry(run));
    }
    return entries;
  }

  private async writeIndex(run: RunRecord): Promise<void> {
    const entries = this.readEntries();
    const summary = toEntry(run);
    const index = entries.findIndex((entry) => entry.id === run.id);
    if (index >= 0) entries[index] = summary;
    else entries.push(summary);
    try {
      writeJson(join(this.dir, INDEX_FILE), entries);
    } catch (error) {
      log.debug(`Failed to update run index: ${toErrorMessage(error)}`);
    }
  }
}

export default FileRunStore;
