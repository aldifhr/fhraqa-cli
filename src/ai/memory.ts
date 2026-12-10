import { join } from "node:path";
import { ensureDir, readJson, writeJson } from "../utils/fs.js";
import { FhraqaError } from "../utils/errors.js";
import { newId, nowIso } from "../utils/id.js";

/**
 * A single versioned, evidence-backed piece of AI memory. Memory is always
 * project-scoped; agents never use it to store test expectations.
 *
 * Trust is derived from outcome counters (confirmed/contradicted and
 * helpful/harmful), never from the record's own text. A record moves through
 * candidate -> active -> superseded/deprecated and every change is auditable.
 */
export interface MemoryEntry {
  id: string;
  projectId: string;
  kind: "locator" | "navigation" | "failure" | "recovery" | "behavior" | "context";
  key: string;
  value: unknown;
  version: number;
  /** Derived from counters for display/back-compat; never authored. */
  confidence: number;
  counters: MemoryCounters;
  status: MemoryStatus;
  provenance?: MemoryProvenance;
  evidence: unknown[];
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  invalidatedAt?: string;
}

export interface MemoryCounters {
  confirmed: number;
  contradicted: number;
  helpful: number;
  harmful: number;
}

export type MemoryStatus = "candidate" | "active" | "superseded" | "deprecated";

export interface MemoryProvenance {
  origin?: string;
  command?: string;
  runId?: string;
  testId?: string;
  stepIndex?: number;
}

export type RememberEntry = Omit<
  MemoryEntry,
  "id" | "version" | "createdAt" | "updatedAt" | "counters" | "status" | "confidence"
> & {
  version?: number;
  counters?: Partial<MemoryCounters>;
  status?: MemoryStatus;
};

export type MemoryOutcome = "confirmed" | "contradicted" | "helpful" | "harmful";

export interface MemoryOperationResult {
  entry: MemoryEntry | null;
  applied: boolean;
  operationId?: string;
  reason?: string;
}

interface MemoryFile {
  version: 2;
  projectId: string;
  operations: Record<string, string>;
  entries: MemoryEntry[];
}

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

const EMPTY_COUNTERS: MemoryCounters = { confirmed: 0, contradicted: 0, helpful: 0, harmful: 0 };

/**
 * Trust in 0..1 derived only from outcome counters. A record with no history
 * sits at neutral 0.5 rather than claiming unearned confidence.
 */
export function trustOf(entry: Pick<MemoryEntry, "counters">): number {
  const counters = { ...EMPTY_COUNTERS, ...(entry.counters ?? {}) };
  const positive = counters.confirmed + counters.helpful;
  const negative = counters.contradicted + counters.harmful;
  const total = positive + negative;
  if (total === 0) return 0.5;
  return Math.round((positive / total) * 1000) / 1000;
}

function normalizeCounters(value: unknown): MemoryCounters {
  const record = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const count = (name: keyof MemoryCounters): number => {
    const raw = record[name];
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  };
  return {
    confirmed: count("confirmed"),
    contradicted: count("contradicted"),
    helpful: count("helpful"),
    harmful: count("harmful"),
  };
}

/** Upgrade an entry written by an older fhraqa into the current shape. */
function normalizeEntry(raw: MemoryEntry): MemoryEntry {
  const counters = normalizeCounters(raw.counters);
  const status: MemoryStatus =
    raw.status ?? (raw.invalidatedAt ? "deprecated" : raw.confidence >= 0.5 ? "active" : "candidate");
  return {
    ...raw,
    counters,
    status,
    confidence: trustOf({ counters }),
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
  };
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
 * Project-scoped, versioned memory with explicit invalidation, outcome
 * counters and provenance. All persistence is local JSON; no API keys or
 * assertion expectations are ever written to it.
 */
export class AIMemory {
  private readonly projectId: string;
  private readonly dir: string;
  private readonly file: string;
  private entries: MemoryEntry[] = [];
  private operations: Record<string, string> = {};
  private loaded = false;

  constructor(projectId: string, dir = ".fhraqa/memory") {
    this.projectId = projectId;
    this.dir = dir;
    this.file = join(dir, `${sanitizeProjectId(projectId)}.json`);
  }

  /** Read the project's memory file into memory (safe to call repeatedly). */
  async load(): Promise<void> {
    const data = readJson<MemoryFile | MemoryEntry[]>(this.file);
    if (Array.isArray(data)) {
      // Legacy format: a bare array of entries.
      this.entries = data.filter(isRecord).map((entry) => normalizeEntry(entry as unknown as MemoryEntry));
      this.operations = {};
    } else if (data && Array.isArray(data.entries)) {
      this.entries = data.entries.filter(isRecord).map((entry) => normalizeEntry(entry as unknown as MemoryEntry));
      this.operations = isRecord(data.operations) ? (data.operations as Record<string, string>) : {};
    } else {
      this.entries = [];
      this.operations = {};
    }
    this.loaded = true;
  }

  /** Persist the current memory state to the project-scoped file. */
  async save(): Promise<void> {
    if (!this.loaded) await this.load();
    ensureDir(this.dir);
    const file: MemoryFile = {
      version: 2,
      projectId: this.projectId,
      operations: this.operations,
      entries: this.entries,
    };
    writeJson(this.file, file, true);
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  private find(id: string): MemoryEntry | undefined {
    return this.entries.find((entry) => entry.id === id || entry.id.startsWith(id));
  }

  /**
   * Apply a mutation at most once per operation id. Repeating the same
   * operationId is a no-op that reports the original result.
   */
  private async applyOnce(
    operationId: string | undefined,
    mutate: () => MemoryOperationResult,
  ): Promise<MemoryOperationResult> {
    await this.ensureLoaded();
    if (operationId && this.operations[operationId]) {
      return { entry: null, applied: false, operationId, reason: "operation already applied" };
    }
    const result = mutate();
    if (operationId && result.applied) this.operations[operationId] = nowIso();
    await this.save();
    return { ...result, ...(operationId ? { operationId } : {}) };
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
    const incomingCounters = normalizeCounters(entry.counters);

    if (index >= 0) {
      const previous = this.entries[index]!;
      const counters: MemoryCounters = {
        confirmed: previous.counters.confirmed + incomingCounters.confirmed,
        contradicted: previous.counters.contradicted + incomingCounters.contradicted,
        helpful: previous.counters.helpful + incomingCounters.helpful,
        harmful: previous.counters.harmful + incomingCounters.harmful,
      };
      const updated: MemoryEntry = {
        ...previous,
        kind: entry.kind,
        key: entry.key,
        value: entry.value,
        provenance: entry.provenance ?? previous.provenance,
        counters,
        status: entry.status ?? (previous.status === "deprecated" ? "deprecated" : previous.status),
        confidence: trustOf({ counters }),
        expiresAt: entry.expiresAt ?? previous.expiresAt,
        id: previous.id,
        projectId: this.projectId,
        version: previous.version + 1,
        createdAt: previous.createdAt,
        updatedAt: now,
        evidence: mergeEvidence(previous.evidence, entry.evidence),
      };
      // New evidence must not silently undo a human rejection/forget.
      if (previous.status !== "deprecated") delete updated.invalidatedAt;
      this.entries[index] = updated;
      await this.save();
      return { ...updated };
    }

    const counters = incomingCounters;
    const created: MemoryEntry = {
      id: newId("mem"),
      projectId: this.projectId,
      kind: entry.kind,
      key: entry.key,
      value: entry.value,
      provenance: entry.provenance,
      counters,
      status: entry.status ?? "candidate",
      confidence: trustOf({ counters }),
      version: entry.version ?? 1,
      createdAt: now,
      updatedAt: now,
      expiresAt: entry.expiresAt,
      evidence: [...entry.evidence],
    };
    this.entries.push(created);
    await this.save();
    return { ...created };
  }

  /** Look up a live entry by kind and key; expired/invalidated/deprecated entries are hidden. */
  async recall(kind: MemoryEntry["kind"], key: string): Promise<MemoryEntry | null> {
    await this.ensureLoaded();
    const found = this.entries.find(
      (item) =>
        item.kind === kind &&
        item.key === key &&
        !item.invalidatedAt &&
        item.status !== "deprecated" &&
        item.status !== "superseded" &&
        !isExpired(item),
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

  /** Fetch one entry by id (or unique prefix), including retired ones. */
  async show(id: string): Promise<MemoryEntry | null> {
    await this.ensureLoaded();
    const found = this.find(id);
    return found ? { ...found } : null;
  }

  /** Soft-delete an entry. It remains on disk but is excluded from recall. */
  async invalidate(id: string): Promise<void> {
    await this.forget(id);
  }

  /**
   * Promote a candidate to active after human review. Operation ids make
   * repeated accept/reject calls safe.
   */
  async accept(id: string, operationId?: string): Promise<MemoryOperationResult> {
    return this.applyOnce(operationId, () => {
      const entry = this.find(id);
      if (!entry) return { entry: null, applied: false, reason: `no memory entry matching "${id}"` };
      entry.status = "active";
      entry.counters.confirmed += 1;
      entry.confidence = trustOf(entry);
      entry.updatedAt = nowIso();
      entry.evidence = mergeEvidence(entry.evidence, [`accepted via CLI at ${entry.updatedAt}`]);
      return { entry: { ...entry }, applied: true };
    });
  }

  /** Retire an entry as wrong, recording the reason and a contradiction. */
  async reject(id: string, reason: string, operationId?: string): Promise<MemoryOperationResult> {
    return this.applyOnce(operationId, () => {
      const entry = this.find(id);
      if (!entry) return { entry: null, applied: false, reason: `no memory entry matching "${id}"` };
      entry.status = "deprecated";
      entry.counters.contradicted += 1;
      entry.confidence = trustOf(entry);
      entry.updatedAt = nowIso();
      entry.evidence = mergeEvidence(entry.evidence, [`rejected via CLI: ${reason}`]);
      return { entry: { ...entry }, applied: true };
    });
  }

  /** Retire an entry without judging it (kept on disk for audit). */
  async forget(id: string, operationId?: string): Promise<MemoryOperationResult> {
    return this.applyOnce(operationId, () => {
      const entry = this.find(id);
      if (!entry) return { entry: null, applied: false, reason: `no memory entry matching "${id}"` };
      entry.status = "deprecated";
      entry.invalidatedAt = nowIso();
      entry.updatedAt = entry.invalidatedAt;
      return { entry: { ...entry }, applied: true };
    });
  }

  /** Record how an entry performed in a run (helpful/harmful/confirmed/contradicted). */
  async recordOutcome(
    id: string,
    outcome: MemoryOutcome,
    operationId?: string,
  ): Promise<MemoryOperationResult> {
    return this.applyOnce(operationId, () => {
      const entry = this.find(id);
      if (!entry) return { entry: null, applied: false, reason: `no memory entry matching "${id}"` };
      entry.counters[outcome] += 1;
      entry.confidence = trustOf(entry);
      entry.updatedAt = nowIso();
      entry.evidence = mergeEvidence(entry.evidence, [`outcome ${outcome} recorded at ${entry.updatedAt}`]);
      return { entry: { ...entry }, applied: true };
    });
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
    provenance?: MemoryProvenance,
  ): Promise<void> {
    await this.remember({
      kind: "locator",
      key: locatorKey(intent, snapshotRef),
      value: { selector, confidence },
      evidence,
      provenance,
    });
  }

  /** Retrieve a cached locator, or null when absent, expired or invalidated. */
  async getCachedLocator(intent: string, snapshotRef: string): Promise<MemoryEntry | null> {
    const entry = await this.recall("locator", locatorKey(intent, snapshotRef));
    if (!entry || !isRecord(entry.value) || typeof entry.value.selector !== "string") return null;
    return entry;
  }
}
