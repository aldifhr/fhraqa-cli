import { execFileSync } from "node:child_process";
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
});
