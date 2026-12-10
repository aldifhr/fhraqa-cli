import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function writeText(path: string, content: string, options?: { private?: boolean }): void {
  ensureDir(dirname(path));
  writeFileSync(path, content, "utf8");
  if (options?.private && process.platform !== "win32") chmodSync(path, 0o600);
}

export function writeJson(path: string, value: unknown, privateFile = false): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`, { private: privateFile });
}

export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readText(path: string): string | null {
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8");
}

export function pathExists(path: string): boolean {
  return existsSync(path);
}

export function remove(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

export function listFiles(dir: string, recursive = true): string[] {
  if (!existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) result.push(...listFiles(full, true));
    } else if (entry.isFile()) {
      result.push(full);
    }
  }
  return result;
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function relativePath(from: string, to: string): string {
  return relative(from, to) || ".";
}

export function copyFile(from: string, to: string): void {
  ensureDir(dirname(to));
  copyFileSync(from, to);
}
