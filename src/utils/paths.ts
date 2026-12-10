import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const CONFIG_FILE = "fhraqa.config.ts";
export const CONFIG_FILES = [
  CONFIG_FILE,
  "fhraqa.config.js",
  "fhraqa.config.mjs",
  "fhraqa.config.json",
];

export const LOCAL_DIR = ".fhraqa";
export const HOME_DIR = join(homedir(), ".fhraqa");
export const CREDENTIALS_FILE = join(HOME_DIR, "credentials.json");
export const SETTINGS_FILE = join(HOME_DIR, "settings.json");

export interface ProjectPaths {
  root: string;
  config: string;
  localDir: string;
  artifactsDir: string;
  runsDir: string;
  testsDir: string;
}

export function getProjectPaths(
  cwd: string = process.cwd(),
  overrides?: Partial<Pick<ProjectPaths, "artifactsDir" | "runsDir" | "testsDir">>,
): ProjectPaths {
  const root = resolve(cwd);
  return {
    root,
    config: findConfig(root),
    localDir: join(root, LOCAL_DIR),
    artifactsDir: resolveFromRoot(root, overrides?.artifactsDir ?? join(LOCAL_DIR, "artifacts")),
    runsDir: resolveFromRoot(root, overrides?.runsDir ?? join(LOCAL_DIR, "runs")),
    testsDir: resolveFromRoot(root, overrides?.testsDir ?? join("tests", "fhraqa")),
  };
}

export function findConfig(root: string): string {
  for (const name of CONFIG_FILES) {
    const candidate = join(root, name);
    if (existsSync(candidate)) return candidate;
  }
  return join(root, CONFIG_FILE);
}

export function resolveFromRoot(root: string, value: string): string {
  return isAbsolute(value) ? value : resolve(root, value);
}

export function findProjectRoot(start: string = process.cwd()): string | null {
  let current = resolve(start);
  for (;;) {
    if (CONFIG_FILES.some((name) => existsSync(join(current, name)))) return current;
    const parent = resolve(current, "..");
    if (parent === current) return null;
    current = parent;
  }
}
