import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type {
  Artifact,
  ArtifactCollector,
  ArtifactKind,
  JsonArtifact,
  LogArtifact,
} from "../browser/types.js";
import {
  ensureDir,
  fileSize,
  readJson,
  readText,
  writeJson as persistJson,
  writeText,
} from "../utils/fs.js";
import { newId } from "../utils/id.js";

const INDEX_FILE = "index.json";
const KINDS: ReadonlySet<string> = new Set<ArtifactKind>([
  "screenshot",
  "video",
  "trace",
  "log",
  "json",
]);

/** Turn a caller-provided name into a short, filesystem-safe slug. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/\.(log|json|txt|png|jpe?g|webp|gif|webm|zip)$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "artifact";
}

/** Recover a generated id from a `<id>-<slug>.<ext>` filename. */
function idFromFileName(fileName: string, fallback: string): string {
  const match = /^(art_[a-z0-9]+)-/.exec(fileName);
  return match ? match[1] : fallback;
}

function isArtifact(value: unknown): value is Artifact {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.kind === "string" &&
    KINDS.has(candidate.kind) &&
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.path === "string"
  );
}

function logText(entries: unknown[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => {
    if (typeof entry === "string") return entry;
    try {
      return JSON.stringify(entry);
    } catch {
      return String(entry);
    }
  });
  return `${lines.join("\n")}\n`;
}

/**
 * Filesystem-backed artifact store. The index is the source of truth for
 * metadata; the actual bytes live next to it in the collector directory.
 */
export class FileArtifactCollector implements ArtifactCollector {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = resolve(dir);
  }

  private get indexPath(): string {
    return join(this.dir, INDEX_FILE);
  }

  private persist(artifacts: Artifact[]): void {
    ensureDir(this.dir);
    persistJson(this.indexPath, artifacts);
  }

  private normalize(artifact: Artifact): Artifact {
    const absolute = isAbsolute(artifact.path)
      ? artifact.path
      : resolve(this.dir, artifact.path);
    const base = {
      ...artifact,
      path: absolute,
      createdAt: artifact.createdAt || new Date().toISOString(),
      sizeBytes: existsSync(absolute) ? fileSize(absolute) : artifact.sizeBytes,
    };
    return base as Artifact;
  }

  /** Build a best-effort artifact for a file that is on disk but not indexed. */
  private fromFile(fullPath: string, fileName: string): Artifact | null {
    const lower = fileName.toLowerCase();
    const id = idFromFileName(fileName, newId("art"));
    const createdAt = new Date().toISOString();
    const sizeBytes = fileSize(fullPath);
    const common = { id, name: fileName, path: fullPath, createdAt, sizeBytes };

    if (/\.(png|jpe?g|webp|gif|bmp)$/.test(lower)) {
      return { ...common, kind: "screenshot", fullPage: false };
    }
    if (/\.(webm|mp4)$/.test(lower)) {
      return { ...common, kind: "video" };
    }
    if (lower.endsWith(".zip")) {
      return { ...common, kind: "trace" };
    }
    if (/\.(log|txt)$/.test(lower)) {
      const text = readText(fullPath) ?? "";
      const entries: unknown[] = text
        .split("\n")
        .filter((line) => line.trim().length > 0);
      return { ...common, kind: "log", entries };
    }
    if (lower.endsWith(".json")) {
      return { ...common, kind: "json", data: readJson<unknown>(fullPath) ?? null };
    }
    return null;
  }

  private writeCompanion(artifact: Artifact): void {
    if (artifact.kind === "log") {
      writeText(artifact.path, logText((artifact as LogArtifact).entries ?? []));
    } else if (artifact.kind === "json") {
      persistJson(artifact.path, (artifact as JsonArtifact).data ?? null);
    }
    // Binary artifacts (screenshots, videos, traces) are written by the caller;
    // there is nothing meaningful we could synthesize for them here.
  }

  async list(): Promise<Artifact[]> {
    ensureDir(this.dir);
    const stored = readJson<unknown>(this.indexPath);
    const result: Artifact[] = [];
    const known = new Set<string>();

    if (Array.isArray(stored)) {
      for (const candidate of stored) {
        if (!isArtifact(candidate)) continue;
        const artifact = this.normalize(candidate);
        if (!existsSync(artifact.path)) continue;
        result.push(artifact);
        known.add(resolve(artifact.path));
      }
    }

    // Reconcile files that exist on disk but are missing from the index.
    for (const fileName of readdirSync(this.dir)) {
      if (fileName === INDEX_FILE) continue;
      const full = join(this.dir, fileName);
      if (!existsSync(full) || known.has(resolve(full))) continue;
      const discovered = this.fromFile(full, fileName);
      if (discovered) {
        result.push(discovered);
        known.add(resolve(full));
      }
    }

    this.persist(result);
    return result;
  }

  async add(artifact: Artifact): Promise<void> {
    ensureDir(this.dir);
    const current = await this.list();
    const entry = this.normalize(artifact);
    if (!existsSync(entry.path)) this.writeCompanion(entry);
    entry.sizeBytes = fileSize(entry.path);
    const next = [
      ...current.filter(
        (item) => item.id !== entry.id && resolve(item.path) !== resolve(entry.path),
      ),
      entry,
    ];
    this.persist(next);
  }

  async writeJson(name: string, data: unknown): Promise<JsonArtifact> {
    ensureDir(this.dir);
    const id = newId("art");
    const path = join(this.dir, `${id}-${slugify(name)}.json`);
    persistJson(path, data);
    const artifact: JsonArtifact = {
      kind: "json",
      id,
      name,
      path,
      createdAt: new Date().toISOString(),
      sizeBytes: fileSize(path),
      data,
    };
    const current = await this.list();
    this.persist([
      ...current.filter(
        (item) => item.id !== id && resolve(item.path) !== resolve(path),
      ),
      artifact,
    ]);
    return artifact;
  }

  async writeLog(name: string, entries: unknown[]): Promise<LogArtifact> {
    ensureDir(this.dir);
    const id = newId("art");
    const path = join(this.dir, `${id}-${slugify(name)}.log`);
    writeText(path, logText(entries));
    const artifact: LogArtifact = {
      kind: "log",
      id,
      name,
      path,
      createdAt: new Date().toISOString(),
      sizeBytes: fileSize(path),
      entries,
    };
    const current = await this.list();
    this.persist([
      ...current.filter(
        (item) => item.id !== id && resolve(item.path) !== resolve(path),
      ),
      artifact,
    ]);
    return artifact;
  }

  async get(id: string): Promise<Artifact | null> {
    return (await this.list()).find((artifact) => artifact.id === id) ?? null;
  }
}
