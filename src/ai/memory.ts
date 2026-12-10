import { join } from "node:path";
import { ensureDir, readJson, writeJson } from "../utils/fs.js";
import { FhraqaError } from "../utils/errors.js";
import { newId, nowIso } from "../utils/id.js";

/**
 * A single versioned, evidence-backed piece of AI memory. Memory is always
 * project-scoped; agents never use it to store test expectations.
 */
export interface MemoryEntry {
  id: string;
  projectId: string;
  kind: "locator" | "navigation" | "failure" | "recovery" | "behavior" | "context";
  key: string;
  value: unknown;
  version: number;
  confidence: number;
  evidence: unknown[];
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  invalidatedAt?: string;
}

export type RememberEntry = Omit<MemoryEntry, "id" | "version" | "createdAt" | "updatedAt"> & {
  version?: number;
};

/** Filesystem-safe, stable identifier for a project. */
export function sanitizeProjectId(projectId: string): string {
  const sanitized = projectId
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 80);
  return sanitized || "project";
}

function isExpired(entry: MemoryEntry): boolean {
  if (!entry.expiresAt) return false;
  const expires = new Date(entry.expiresAt).getTime();
  return Number.isFinite(expires) && expires <= Date.now();
}

function mergeEvidence(existing: unknown[], incoming: unknown[]): unknown[] {
  const result: unknown[] = [];
  const seen = new Set<string>();
  for (const item of [...existing, ...incoming]) {
    let key: string;
    try {
      key = JSON.stringify(item);
    } catch {
      key = String(item);
    }
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function locatorKey(intent: string, snapshotRef: string): string {
  return `${snapshotRef}::${intent}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Project-scoped, versioned memory with explicit invalidation and evidence.
 * All persistence is local JSON; no API keys or assertion expectations are
 * ever written to it.
 */
export class AIMemory {
  private readonly projectId: string;
  private readonly dir: string;
  private readonly file: string;
  private entries: MemoryEntry[] = [];
  private loaded = false;

  constructor(projectId: string, dir = ".fhraqa/memory") {
    this.projectId = projectId;
    this.dir = dir;
    this.file = join(dir, `${sanitizeProjectId(projectId)}.json`);
  }

  /** Read the project's memory file into memory (safe to call repeatedly). */
  async load(): Promise<void> {
    this.entries = readJson<MemoryEntry[]>(this.file) ?? [];
    if (!Array.isArray(this.entries)) this.entries = [];
    this.loaded = true;
  }

  /** Persist the current memory state to the project-scoped file. */
  async save(): Promise<void> {
    if (!this.loaded) await this.load();
    ensureDir(this.dir);
    writeJson(this.file, this.entries, true);
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  /**
   * Upsert an entry by (kind, key). Existing entries gain a new version and
   * merged evidence. Every entry must carry at least one evidence item.
   */
  async remember(entry: Omit<RememberEntry, "projectId">): Promise<MemoryEntry> {
    if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) {
      throw new FhraqaError("AI memory entries must include at least one evidence item.", {
        code: "AI_MEMORY_EVIDENCE_REQUIRED",
      });
    }
    await this.ensureLoaded();
    const now = nowIso();
    const index = this.entries.findIndex((item) => item.kind === entry.kind && item.key === entry.key);

    if (index >= 0) {
      const previous = this.entries[index];
      const updated: MemoryEntry = {
        ...previous,
        ...entry,
        id: previous.id,
        projectId: this.projectId,
        version: previous.version + 1,
        createdAt: previous.createdAt,
        updatedAt: now,
        confidence: entry.confidence,
        evidence: mergeEvidence(previous.evidence, entry.evidence),
      };
      delete updated.invalidatedAt;
      this.entries[index] = updated;
      await this.save();
      return { ...updated };
    }

    const created: MemoryEntry = {
      ...entry,
      id: newId("mem"),
      projectId: this.projectId,
      version: entry.version ?? 1,
      createdAt: now,
      updatedAt: now,
      evidence: [...entry.evidence],
    };
    this.entries.push(created);
    await this.save();
    return { ...created };
  }

  /** Look up a live entry by kind and key; expired/invalidated entries are hidden. */
  async recall(kind: MemoryEntry["kind"], key: string): Promise<MemoryEntry | null> {
    await this.ensureLoaded();
    const found = this.entries.find(
      (item) => item.kind === kind && item.key === key && !item.invalidatedAt && !isExpired(item),
    );
    return found ? { ...found } : null;
  }

  /** List entries, optionally filtered by kind, most recently updated first. */
  async list(kind?: MemoryEntry["kind"]): Promise<MemoryEntry[]> {
    await this.ensureLoaded();
    const filtered = kind ? this.entries.filter((item) => item.kind === kind) : [...this.entries];
    return filtered
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .map((item) => ({ ...item }));
  }

  /** Soft-delete an entry. It remains on disk but is excluded from recall. */
  async invalidate(id: string): Promise<void> {
    await this.ensureLoaded();
    const now = nowIso();
    this.entries = this.entries.map((item) =>
      item.id === id && !item.invalidatedAt ? { ...item, invalidatedAt: now } : item,
    );
    await this.save();
  }

  /** Remove expired entries permanently. Returns the number removed. */
  async prune(): Promise<number> {
    await this.ensureLoaded();
    const before = this.entries.length;
    this.entries = this.entries.filter((item) => !isExpired(item));
    const removed = before - this.entries.length;
    if (removed > 0) await this.save();
    return removed;
  }

  /** Cache a resolved selector for a specific intent and snapshot reference. */
  async cacheLocator(
    intent: string,
    snapshotRef: string,
    selector: string,
    confidence: number,
    evidence: unknown[],
  ): Promise<void> {
    await this.remember({
      kind: "locator",
      key: locatorKey(intent, snapshotRef),
      value: { selector, confidence },
      confidence,
      evidence,
    });
  }

  /** Retrieve a cached locator, or null when absent, expired or invalidated. */
  async getCachedLocator(intent: string, snapshotRef: string): Promise<MemoryEntry | null> {
    const entry = await this.recall("locator", locatorKey(intent, snapshotRef));
    if (!entry || !isRecord(entry.value) || typeof entry.value.selector !== "string") return null;
    return entry;
  }
}
