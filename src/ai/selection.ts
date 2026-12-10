import { execFileSync } from "node:child_process";
import { dirname, relative, resolve } from "node:path";
import type { ScenarioSource } from "../engine/types.js";

/**
 * Deterministic change-based test selection.
 *
 * Scores scenarios against the files changed since a git base ref:
 * an exact test-file change wins, a changed imported module is next, then a
 * changed directory, then token overlap with names/tags. When git cannot be
 * read the selection fails open (all tests) and says so explicitly.
 */

export interface SelectionScore {
  id: string;
  name: string;
  path?: string;
  score: number;
  reasons: string[];
}

export interface SelectionResult {
  base: string;
  changedFiles: string[];
  selected: ScenarioSource[];
  scores: SelectionScore[];
  fallback: boolean;
  reason: string;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function refExists(cwd: string, ref: string): boolean {
  try {
    return git(["rev-parse", "--verify", "--quiet", ref], cwd).length > 0;
  } catch {
    return false;
  }
}

export function resolveBaseRef(cwd: string, requested?: string): string {
  if (requested) return requested;
  // Prefer the remote default branch, then the parent commit. A repository
  // with a single commit has no HEAD~1, so diff against HEAD (working tree).
  for (const candidate of ["origin/HEAD", "HEAD~1"]) {
    if (refExists(cwd, candidate)) return candidate;
  }
  return "HEAD";
}

export function changedFiles(cwd: string, base: string): string[] {
  const tracked = git(["diff", "--name-only", base], cwd);
  const untracked = (() => {
    try {
      return git(["ls-files", "--others", "--exclude-standard"], cwd);
    } catch {
      return "";
    }
  })();
  return [...new Set([...tracked.split(/\r?\n/), ...untracked.split(/\r?\n/)])]
    .map((file) => file.trim())
    .filter(Boolean)
    .map(toPosix);
}

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !["test", "spec", "yaml", "yml", "json", "src", "tests", "the", "and"].includes(token));
}

export function selectChangedSources(
  sources: ScenarioSource[],
  options: { cwd?: string; base?: string; budget?: number } = {},
): SelectionResult {
  const cwd = resolve(options.cwd ?? process.cwd());
  const base = resolveBaseRef(cwd, options.base);

  let files: string[];
  try {
    files = changedFiles(cwd, base);
  } catch (error) {
    const message = error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error);
    return {
      base,
      changedFiles: [],
      selected: sources,
      scores: sources.map((source) => ({ id: source.scenario.id, name: source.scenario.name, path: source.path, score: 0, reasons: ["selection unavailable"] })),
      fallback: true,
      reason: `Could not read the git diff (${message || "git failed"}); running all tests.`,
    };
  }

  if (files.length === 0) {
    return {
      base,
      changedFiles: [],
      selected: sources,
      scores: [],
      fallback: true,
      reason: "No files changed against the base ref; all tests are in scope.",
    };
  }

  const changedDirs = new Set(files.map((file) => dirname(file)));
  const changedTokens = new Set(files.flatMap((file) => tokens(file)));

  const scores: SelectionScore[] = sources.map((source) => {
    const reasons: string[] = [];
    let score = 0;
    const path = source.path ? toPosix(relative(cwd, source.path)) : undefined;
    if (path && files.includes(path)) {
      score += 20;
      reasons.push("test file changed");
    } else if (path && changedDirs.has(dirname(path))) {
      score += 6;
      reasons.push("sibling file in the same directory changed");
    }
    const modules = Array.isArray(source.scenario.metadata?.modules)
      ? (source.scenario.metadata?.modules as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    for (const module of modules) {
      const normalized = toPosix(module);
      if (files.some((file) => file.endsWith(normalized) || normalized.endsWith(file))) {
        score += 12;
        reasons.push(`imported module changed: ${module}`);
      }
    }
    const scenarioTokens = new Set([
      ...tokens(source.scenario.name),
      ...tokens(source.scenario.id),
      ...source.scenario.tags.flatMap(tokens),
    ]);
    const overlap = [...scenarioTokens].filter((token) => changedTokens.has(token));
    if (overlap.length > 0) {
      score += overlap.length * 2;
      reasons.push(`related terms: ${overlap.join(", ")}`);
    }
    if (path && files.some((file) => file.startsWith(dirname(path) === "." ? "" : `${dirname(path)}/`))) {
      score += 2;
      reasons.push("changed file under the test directory");
    }
    return {
      id: source.scenario.id,
      name: source.scenario.name,
      ...(path ? { path } : {}),
      score,
      reasons,
    };
  });

  const byId = new Map(sources.map((source) => [source.scenario.id, source]));
  const ranked = scores
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const budgeted = options.budget !== undefined ? ranked.slice(0, Math.max(0, options.budget)) : ranked;
  const selected = budgeted.map((entry) => byId.get(entry.id)).filter((source): source is ScenarioSource => Boolean(source));

  return {
    base,
    changedFiles: files,
    selected,
    scores: ranked,
    fallback: false,
    reason:
      selected.length > 0
        ? `${selected.length} of ${sources.length} test(s) relate to ${files.length} changed file(s).`
        : `No test relates to the ${files.length} changed file(s); nothing selected.`,
  };
}
