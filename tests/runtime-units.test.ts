import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AIMemory, trustOf } from "../src/ai/memory.js";
import { looksLikeSelector } from "../src/ai/actionPlanner.js";
import { ExplicitAgentOrchestrator } from "../src/agents/orchestrator.js";
import { DefaultAgentRegistry } from "../src/agents/registry.js";
import type { Agent, AgentContext } from "../src/agents/types.js";
import { YamlDefinitionParser } from "../src/definitions/parser.js";
import { FileRunStore } from "../src/engine/persistence.js";
import { QuarantineStore } from "../src/engine/quarantine.js";
import type { RunRecord } from "../src/engine/types.js";
import { decodeMessage, protocolMessageSchema, serverMessageSchema } from "../src/session/protocol.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fhraqa-unit-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const context: AgentContext = { projectId: "test-project" };

class EchoAgent implements Agent<{ value: string }, { echoed: string }> {
  readonly id = "locator" as const;
  readonly version = "9.9.9";
  readonly capabilities = ["test.echo"] as const;
  readonly inputSchema = z.object({ value: z.string() });
  readonly outputSchema = z.object({ echoed: z.string() });
  async run(input: { value: string }) {
    return {
      agent: this.id,
      version: this.version,
      output: { echoed: input.value },
      evidence: [],
      log: [],
      durationMs: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
  }
}

describe("AI memory", () => {
  it("is project-scoped, versioned and evidence-backed", async () => {
    const dir = tempDir();
    const a = new AIMemory("project-a", dir);
    const b = new AIMemory("project-b", dir);

    const first = await a.remember({ kind: "behavior", key: "login", value: { ok: true }, evidence: ["observed sign-in"] });
    const second = await a.remember({ kind: "behavior", key: "login", value: { ok: true }, counters: { confirmed: 1 }, evidence: ["observed sign-in again"] });
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.evidence).toHaveLength(2);
    expect(second.counters.confirmed).toBe(1);

    await b.remember({ kind: "behavior", key: "login", value: { ok: false }, evidence: ["other project"] });
    expect((await a.recall("behavior", "login"))?.version).toBe(2);
    expect((await b.recall("behavior", "login"))?.version).toBe(1);

    await a.invalidate(second.id);
    expect(await a.recall("behavior", "login")).toBeNull();
  });

  it("rejects entries without evidence and never stores expectations", async () => {
    const memory = new AIMemory("project", tempDir());
    await expect(
      memory.remember({ kind: "behavior", key: "x", value: 1, evidence: [] }),
    ).rejects.toThrow(/evidence/i);
    expect("rememberExpectation" in memory).toBe(false);
  });

  it("curates records with counters and idempotent operations", async () => {
    const memory = new AIMemory("project", tempDir());
    const entry = await memory.remember({
      kind: "behavior",
      key: "pay-button",
      value: { selector: "#pay" },
      evidence: ["observed #pay"],
    });
    expect(entry.status).toBe("candidate");
    expect(trustOf(entry)).toBe(0.5);

    const accepted = await memory.accept(entry.id, "op-accept-1");
    expect(accepted.applied).toBe(true);
    expect(accepted.entry?.status).toBe("active");
    expect(accepted.entry?.counters.confirmed).toBe(1);

    // Repeating the same operation id must not apply twice.
    const repeated = await memory.accept(entry.id, "op-accept-1");
    expect(repeated.applied).toBe(false);
    expect((await memory.show(entry.id))?.counters.confirmed).toBe(1);

    await memory.recordOutcome(entry.id, "helpful");
    await memory.recordOutcome(entry.id, "harmful");
    const scored = await memory.show(entry.id);
    expect(scored?.counters.helpful).toBe(1);
    expect(scored?.counters.harmful).toBe(1);
    expect(trustOf(scored!)).toBeCloseTo(2 / 3, 2);

    const rejected = await memory.reject(entry.id, "selector changed");
    expect(rejected.entry?.status).toBe("deprecated");
    expect(await memory.recall("behavior", "pay-button")).toBeNull();
  });

  it("reads legacy array-format memory files", async () => {
    const dir = tempDir();
    const file = join(dir, "project.json");
    writeFileSync(
      file,
      JSON.stringify([
        { id: "mem_old", projectId: "project", kind: "navigation", key: "home", value: { views: ["/"] }, version: 3, confidence: 0.8, evidence: ["prior run"], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      ]),
    );
    const memory = new AIMemory("project", dir);
    const entry = await memory.show("mem_old");
    expect(entry?.version).toBe(3);
    expect(entry?.status).toBe("active");
    expect(entry?.counters.confirmed).toBe(0);
  });
});

describe("explicit agent orchestration", () => {
  function orchestrator() {
    const registry = new DefaultAgentRegistry();
    registry.register(new EchoAgent());
    return new ExplicitAgentOrchestrator(registry);
  }

  it("requires exactly one explicit routing input", async () => {
    const o = orchestrator();
    await expect(o.execute({ context })).rejects.toThrow(/exactly one/i);
    await expect(
      o.execute({ agent: "locator", input: { value: "a" }, workflow: [], context }),
    ).rejects.toThrow(/exactly one/i);
  });

  it("validates inputs and outputs against agent schemas", async () => {
    const o = orchestrator();
    const invalid = await o.execute({ agent: "locator", input: { value: 42 }, context });
    expect(invalid.ok).toBe(false);
    expect(invalid.steps[0]?.error).toMatch(/input validation/i);
    const result = await o.execute({ agent: "locator", input: { value: "hello" }, context });
    expect(result.ok).toBe(true);
    expect(result.steps[0]?.result?.output).toEqual({ echoed: "hello" });
  });

  it("runs a workflow in declared order", async () => {
    const o = orchestrator();
    const result = await o.execute({
      workflow: [{ agent: "locator", input: { value: "one" } }, { agent: "locator", input: { value: "two" }, dependsOn: [0] }],
      context,
    });
    expect(result.ok).toBe(true);
    expect(result.steps.map((step) => step.result?.output)).toEqual([
      { echoed: "one" },
      { echoed: "two" },
    ]);
  });

  it("does not route by keyword", async () => {
    const o = orchestrator();
    // Text mentioning an agent name must not select that agent implicitly.
    await expect(o.execute({ context, input: "please run the locator agent" })).rejects.toThrow(
      /exactly one/i,
    );
  });
});

describe("YAML definitions", () => {
  it("parses modules, assertions and environment interpolation", async () => {
    const dir = tempDir();
    process.env.FHRAQA_UNIT_PASSWORD = "s3cret";
    writeFileSync(
      join(dir, "shared.module.yaml"),
      ["steps:", "  - action: navigate", "    target: http://localhost:3000/login", ""].join("\n"),
    );
    writeFileSync(
      join(dir, "login.test.yaml"),
      [
        "id: unit-login",
        "name: Unit login",
        "suite: unit",
        "modules:",
        "  - shared.module.yaml",
        "steps:",
        "  - action: fill",
        "    element:",
        "      role: textbox",
        "      name: Email",
        "    value: user@example.com",
        "  - action: fill",
        "    element:",
        "      role: textbox",
        "      name: Password",
        "    value: ${FHRAQA_UNIT_PASSWORD}",
        "assertions:",
        "  - type: url",
        "    expected: /dashboard",
        "",
      ].join("\n"),
    );

    const parser = new YamlDefinitionParser({ baseDir: dir });
    const result = await parser.parseFile(join(dir, "login.test.yaml"));
    expect(result.issues.filter((issue) => issue.severity === "error")).toHaveLength(0);
    const [source] = result.sources;
    expect(source?.imports).toHaveLength(1);
    expect(source?.definition.steps).toHaveLength(3);
    expect(source?.definition.steps[2]?.value).toBe("s3cret");
    expect(source?.definition.assertions[0]?.expected).toBe("/dashboard");
  });
});

describe("run persistence", () => {
  it("does not mistake shared references for cycles", async () => {
    const dir = tempDir();
    const store = new FileRunStore(dir);
    const shared = { kind: "action", instruction: "navigate to /" };
    const run = {
      id: "run_unit",
      status: "passed",
      mode: "single",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      summary: { total: 1, passed: 1, failed: 0, skipped: 0, durationMs: 1 },
      artifacts: [],
      executions: [
        {
          id: "exec_unit",
          scenario: { id: "s1", name: "S", goal: "g", tags: [], steps: [shared], source: "manual", createdAt: "2026-01-01T00:00:00.000Z" },
          status: "passed",
          steps: [
            { index: 0, step: shared, status: "passed", startedAt: "", finishedAt: "", durationMs: 0, artifacts: [], attempts: 1 },
          ],
          startedAt: "",
          durationMs: 0,
          attempts: 1,
        },
      ],
    } as unknown as RunRecord;

    await store.save(run);
    const reloaded = await store.get("run_unit");
    expect(JSON.stringify(reloaded)).not.toContain("[Circular]");
    expect(reloaded?.executions[0]?.steps[0]?.step.instruction).toBe("navigate to /");
    expect(readFileSync(join(dir, "run_unit.json"), "utf8")).toContain("navigate to /");
  });

  it("ignores progress files when resolving runs and deletes them with the run", async () => {
    const dir = tempDir();
    const store = new FileRunStore(dir);
    const run = {
      id: "run_progress",
      status: "passed",
      mode: "single",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      summary: { total: 1, passed: 1, failed: 0, skipped: 0, durationMs: 1 },
      artifacts: [],
      executions: [],
    } as unknown as RunRecord;

    await store.save(run);
    writeFileSync(
      join(dir, "run_progress.progress.json"),
      JSON.stringify({ runId: "run_progress", status: "running", completed: 0, total: 1 }),
    );

    // A progress file must never shadow the real run record for a prefix.
    expect(await store.resolveId("run_progress")).toBe("run_progress");
    expect((await store.get("run_progress"))?.id).toBe("run_progress");

    expect(await store.delete("run_progress")).toBe(true);
    expect(existsSync(join(dir, "run_progress.json"))).toBe(false);
    expect(existsSync(join(dir, "run_progress.progress.json"))).toBe(false);
    expect(await store.get("run_progress")).toBeNull();
  });
});

describe("quarantine and run groups", () => {
  it("records quarantine decisions without editing tests", async () => {
    const file = join(tempDir(), "quarantine.json");
    const store = new QuarantineStore(file);
    expect(store.list()).toEqual([]);
    store.add("login-test", "known flaky");
    expect(store.isQuarantined("login-test")).toBe(true);
    expect(store.isQuarantined("other")).toBe(false);
    expect(store.remove("login-test")).toBe(true);
    expect(store.remove("login-test")).toBe(false);
  });

  it("filters persisted runs by run group", async () => {
    const dir = tempDir();
    const store = new FileRunStore(dir);
    const base = {
      status: "passed",
      mode: "single",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      summary: { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 },
      executions: [],
      artifacts: [],
    };
    await store.save({ ...base, id: "run_a", runGroupId: "group-1" } as unknown as RunRecord);
    await store.save({ ...base, id: "run_b", runGroupId: "group-2" } as unknown as RunRecord);
    await store.save({ ...base, id: "run_c" } as unknown as RunRecord);

    const group = await store.list({ runGroupId: "group-1" });
    expect(group.map((run) => run.id)).toEqual(["run_a"]);
    expect(await store.list()).toHaveLength(3);
  });
});

describe("locator heuristics and session protocol", () => {
  it("distinguishes selectors from natural language", () => {
    expect(looksLikeSelector("#email")).toBe(true);
    expect(looksLikeSelector("ref@7")).toBe(true);
    expect(looksLikeSelector("body > main > form > button")).toBe(true);
    expect(looksLikeSelector("button")).toBe(true);
    expect(looksLikeSelector('textbox named "Email"')).toBe(false);
    expect(looksLikeSelector("Sign in")).toBe(false);
  });

  it("round-trips typed protocol messages without import-time errors", () => {
    expect(protocolMessageSchema).toBeDefined();
    const decoded = decodeMessage(
      JSON.stringify({ type: "list-sessions", requestId: "r1" }),
    );
    expect(decoded).toMatchObject({ type: "list-sessions", requestId: "r1" });
    expect(decodeMessage("not json")).toBeNull();
    expect(
      serverMessageSchema.safeParse({ type: "error", message: "boom" }).success,
    ).toBe(true);
  });
});
