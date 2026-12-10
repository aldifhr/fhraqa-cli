import { readJson, writeJson } from "../utils/fs.js";
import { nowIso } from "../utils/id.js";

export interface QuarantineEntry {
  testId: string;
  reason: string;
  createdAt: string;
  createdBy?: string;
}

/**
 * A quarantine is a reviewed, recorded decision to keep running a test while
 * ignoring its failures (for known flaky or blocked tests). It never edits the
 * test itself and never turns a failure into a pass in the run record.
 */
export class QuarantineStore {
  constructor(private readonly file: string) {}

  list(): QuarantineEntry[] {
    const data = readJson<QuarantineEntry[]>(this.file);
    return Array.isArray(data) ? data.filter((entry) => typeof entry?.testId === "string") : [];
  }

  isQuarantined(testId: string): boolean {
    return this.list().some((entry) => entry.testId === testId);
  }

  add(testId: string, reason: string, createdBy?: string): QuarantineEntry {
    const entries = this.list().filter((entry) => entry.testId !== testId);
    const entry: QuarantineEntry = {
      testId,
      reason,
      createdAt: nowIso(),
      ...(createdBy ? { createdBy } : {}),
    };
    writeJson(this.file, [...entries, entry]);
    return entry;
  }

  remove(testId: string): boolean {
    const entries = this.list();
    const remaining = entries.filter((entry) => entry.testId !== testId);
    if (remaining.length === entries.length) return false;
    writeJson(this.file, remaining);
    return true;
  }
}
