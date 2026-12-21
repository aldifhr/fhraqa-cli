import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// Exercise the compiled CLI exactly as users invoke it.
const CLI = join(process.cwd(), "dist", "index.js");

function run(args: string[], cwd: string): string {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, FHRAQA_QUIET: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function runResult(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, FHRAQA_QUIET: "1" },
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "fhraqa-test-"));
  run(["init", "--yes", "--name", "smoke-app", "--url", "http://localhost:4321"], dir);
  return dir;
}

describe("fhraqa CLI", () => {
  beforeAll(() => {
    if (!existsSync(CLI)) {
      throw new Error(`Build the CLI first: ${CLI} is missing (run \`pnpm build\`).`);
    }
  });

  it("creates a valid YAML project", () => {
    const dir = project();
    try {
      expect(readFileSync(join(dir, "fhraqa.config.yaml"), "utf8")).toContain("name: smoke-app");
      expect(readFileSync(join(dir, "tests", "fhraqa", "smoke.test.yaml"), "utf8")).toContain("steps:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates configuration and definitions with check/lint", () => {
    const dir = project();
    try {
      const check = run(["check"], dir);
      expect(check).toMatch(/pass|warn/i);
      const lint = run(["lint"], dir);
      expect(lint).toMatch(/scenario|no issues|0 error/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists, generates and inspects test definitions", () => {
    const dir = project();
    try {
      expect(run(["list"], dir)).toContain("smoke-app");
      const generated = run(
        ["ai", "generate", "--task", "Verify the login functionality", "--json"],
        dir,
      );
      expect(JSON.parse(generated).scenario.steps.length).toBeGreaterThan(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates reproducible secret-free snapshots", () => {
    const dir = project();
    try {
      writeFileSync(join(dir, ".env"), "FHRAQA_API_KEY=super-secret\n");
      const output = run(["snapshot", "--json"], dir);
      const parsed = JSON.parse(output) as { path: string };
      const manifest = JSON.parse(readFileSync(join(parsed.path, "manifest.json"), "utf8"));
      expect(JSON.stringify(manifest)).not.toContain("super-secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes MCP tools over stdio", () => {
    const dir = project();
    try {
      const response = execFileSync(
        process.execPath,
        [CLI, "mcp"],
        {
          cwd: dir,
          encoding: "utf8",
          input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`,
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 60_000,
        },
      );
      expect(response).toContain("fhraqa_list_tests");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges an explicit --file and never parses progress files as runs", () => {
    const dir = project();
    try {
      const fakeRun = {
        id: "run_regression",
        status: "passed",
        mode: "single",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        summary: { total: 1, passed: 1, failed: 0, skipped: 0, durationMs: 1 },
        artifacts: [],
        executions: [],
      };
      writeFileSync(join(dir, "fake-run.json"), JSON.stringify(fakeRun));
      writeFileSync(
        join(dir, ".fhraqa", "runs", "run_regression.progress.json"),
        JSON.stringify({ runId: "run_regression", step: 1 }),
      );

      const merged = JSON.parse(run(["results", "merge", "--file", "fake-run.json", "--json"], dir));
      expect(merged.id).toMatch(/^merged_/);
      expect(merged.summary.total).toBe(1);
      expect(merged.sources[0]).toContain("fake-run.json");

      // Without --file the store is listed, and *.progress.json must be skipped.
      const defaultMerged = JSON.parse(run(["results", "merge", "--json"], dir));
      expect(defaultMerged.id).toMatch(/^merged_/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits non-zero for a failed run even with --json", (ctx) => {
    const dir = project();
    try {
      const browsers = JSON.parse(run(["browser", "list", "--json"], dir)) as Array<{
        engine: string;
        status: string;
      }>;
      if (!browsers.some((browser) => browser.engine.includes("chromium") && browser.status === "installed")) {
        ctx.skip();
      }
      writeFileSync(
        join(dir, "tests", "fhraqa", "regression.test.yaml"),
        [
          "id: regression-failing",
          "name: Regression failing run",
          "suite: regression",
          "steps:",
          "  - action: navigate",
          "    target: about:blank",
          "assertions:",
          "  - type: title",
          "    expected: definitely-not-the-title",
          "",
        ].join("\n"),
      );
      const result = runResult(["test", "run", "--suite", "regression", "--json"], dir);
      expect(result.status).toBe(1);
      const parsed = JSON.parse(result.stdout) as { status: string };
      expect(parsed.status).toBe("failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
