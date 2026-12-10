import { createInterface } from "node:readline";
import type { Command } from "commander";
import { z } from "zod";
import { launchOptions, buildRuntime, shutdownRuntime, type Runtime } from "../context.js";
import { VERSION } from "../program.js";

/**
 * MCP (Model Context Protocol) server over stdio.
 *
 * stdout carries JSON-RPC only; all diagnostics go to stderr. Every tool maps
 * onto the same runtime services the CLI uses, so an external coding agent
 * can list, generate, execute and analyse tests through one audited surface.
 */

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  args: z.ZodType<Record<string, unknown>>;
  run: (runtime: Runtime, args: Record<string, unknown>) => Promise<unknown>;
}

const emptyArgs = z.object({}).passthrough();

function textResult(value: unknown, isError = false): Record<string, unknown> {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

const TOOLS: ToolDescriptor[] = [
  {
    name: "fhraqa_list_tests",
    description: "List discovered test scenarios (id, name, suite, tags, steps, path).",
    inputSchema: {
      type: "object",
      properties: { suite: { type: "string", description: "Only scenarios in this suite" } },
    },
    args: z.object({ suite: z.string().optional() }),
    run: async (runtime, args) => {
      const sources = await runtime.engine.parser.parseAll();
      return sources
        .filter((source) => !args.suite || source.suite === args.suite)
        .map((source) => ({
          id: source.scenario.id,
          name: source.scenario.name,
          suite: source.suite,
          tags: source.scenario.tags,
          steps: source.scenario.steps.length,
          path: source.path,
        }));
    },
  },
  {
    name: "fhraqa_generate_test",
    description: "Generate a reusable test scenario from a natural-language task.",
    inputSchema: {
      type: "object",
      required: ["task"],
      properties: {
        task: { type: "string", description: "What the test should verify" },
        baseUrl: { type: "string", description: "Application base URL hint" },
      },
    },
    args: z.object({ task: z.string().min(1), baseUrl: z.string().optional() }),
    run: async (runtime, args) =>
      runtime.ai.planner.plan({
        task: String(args.task),
        context: { baseUrl: (args.baseUrl as string | undefined) ?? runtime.config.project.baseUrl },
        maxSteps: runtime.config.ai.maxSteps,
      }),
  },
  {
    name: "fhraqa_run_tests",
    description: "Execute test scenarios and return the run id, status and summary.",
    inputSchema: {
      type: "object",
      properties: {
        suite: { type: "string", description: "Only run scenarios in this suite" },
        tag: { type: "string", description: "Only run scenarios with this tag" },
        headed: { type: "boolean", description: "Show the browser window" },
      },
    },
    args: z.object({ suite: z.string().optional(), tag: z.string().optional(), headed: z.boolean().optional() }),
    run: async (runtime, args) => {
      let scenarios = (await runtime.engine.parser.parseAll()).map((source) => source.scenario);
      if (args.suite) scenarios = scenarios.filter((scenario) => (scenario.metadata?.suite ?? scenario.tags.includes(String(args.suite))) === args.suite);
      if (args.tag) scenarios = scenarios.filter((scenario) => scenario.tags.includes(String(args.tag)));
      if (scenarios.length === 0) throw new Error("No scenarios matched the requested filters.");
      const run = await runtime.engine.runner.run(scenarios, {
        baseUrl: runtime.config.project.baseUrl,
        headed: Boolean(args.headed),
        label: "mcp",
      });
      return { runId: run.id, status: run.status, summary: run.summary };
    },
  },
  {
    name: "fhraqa_explore",
    description: "Autonomously explore an application URL and report findings.",
    inputSchema: {
      type: "object",
      required: ["task"],
      properties: {
        task: { type: "string", description: "Exploration goal" },
        url: { type: "string", description: "Starting URL (defaults to project baseUrl)" },
        maxSteps: { type: "number", description: "Maximum interaction steps" },
      },
    },
    args: z.object({ task: z.string().min(1), url: z.string().optional(), maxSteps: z.number().optional() }),
    run: async (runtime, args) => {
      const url = (args.url as string | undefined) ?? runtime.config.project.baseUrl;
      if (!url) throw new Error("No URL provided and project.baseUrl is not configured.");
      const session = await runtime.browser.session(
        launchOptions(runtime.config, runtime.paths),
        runtime.paths.artifactsDir,
      );
      try {
        const result = await runtime.ai.explorer.explore(session, {
          url,
          task: String(args.task),
          maxSteps: (args.maxSteps as number | undefined) ?? runtime.config.ai.maxSteps,
          maxDepth: 2,
        });
        return {
          summary: result.summary,
          pages: result.coverage,
          findings: result.findings.map((finding) => ({
            severity: finding.severity,
            title: finding.title,
            url: finding.url,
          })),
        };
      } finally {
        await session.close().catch(() => undefined);
      }
    },
  },
  {
    name: "fhraqa_analyze_run",
    description: "Read a persisted run by id (or its prefix) with per-step results and AI investigations.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: { runId: { type: "string", description: "Run id or unique prefix" } },
    },
    args: z.object({ runId: z.string().min(1) }),
    run: async (runtime, args) => {
      const resolved = await runtime.engine.store.resolveId(String(args.runId));
      if (!resolved) throw new Error(`No run matching "${args.runId}".`);
      const run = await runtime.engine.store.get(resolved);
      if (!run) throw new Error(`Run ${resolved} could not be read.`);
      return {
        id: run.id,
        status: run.status,
        summary: run.summary,
        executions: run.executions.map((execution) => ({
          scenario: execution.scenario.name,
          status: execution.status,
          error: execution.error,
          investigation: execution.investigation,
          steps: execution.steps.map((step) => ({
            index: step.index,
            kind: step.step.kind,
            instruction: step.step.instruction,
            status: step.status,
            error: step.error,
          })),
        })),
      };
    },
  },
  {
    name: "fhraqa_session_action",
    description: "Execute an action against a shared browser session (requires `fhraqa app` for cross-process sessions).",
    inputSchema: {
      type: "object",
      required: ["sessionId", "kind"],
      properties: {
        sessionId: { type: "string" },
        kind: { type: "string", description: "navigate, click, fill, type, press, hover, scroll…" },
        target: { type: "string", description: "ref@N, selector or URL" },
        value: { type: "string" },
        actor: { type: "string", description: "Caller identity for the session lock" },
      },
    },
    args: z.object({
      sessionId: z.string().min(1),
      kind: z.string().min(1),
      target: z.string().optional(),
      value: z.string().optional(),
      actor: z.string().optional(),
    }),
    run: async (runtime, args) => {
      const session = await runtime.sessions.get(String(args.sessionId));
      if (!session) throw new Error(`No session "${args.sessionId}". Create one with \`fhraqa session create\`.`);
      const response = await runtime.sessions.execute({
        sessionId: session.id,
        actor: String(args.actor ?? "mcp"),
        requestId: `mcp-${Date.now()}`,
        action: {
          name: String(args.kind) as never,
          target: args.target as string | undefined,
          value: args.value as string | undefined,
        },
      });
      return { success: response.result.success, result: response.result, session: response.session };
    },
  },
  {
    name: "fhraqa_doctor",
    description: "Report browser runtime health and installed engines.",
    inputSchema: { type: "object", properties: {} },
    args: emptyArgs,
    run: async (runtime) => runtime.browser.doctor(),
  },
];

export async function mcpCommand(): Promise<void> {
  const runtime = await buildRuntime();
  const toolMap = new Map(TOOLS.map((tool) => [tool.name, tool]));

  const send = (message: unknown): void => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };
  const reply = (id: JsonRpcRequest["id"], result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };
  const fail = (id: JsonRpcRequest["id"], code: number, message: string): void => {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  async function handle(request: JsonRpcRequest): Promise<void> {
    const { id, method, params } = request;
    if (method === "initialize") {
      reply(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fhraqa", version: VERSION },
      });
      return;
    }
    if (method === "notifications/initialized" || id === undefined) return;
    if (method === "ping") {
      reply(id, {});
      return;
    }
    if (method === "tools/list") {
      reply(id, {
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
      return;
    }
    if (method === "tools/call") {
      const toolName = String(params?.name ?? "");
      const tool = toolMap.get(toolName);
      if (!tool) {
        fail(id, -32602, `Unknown tool "${toolName}".`);
        return;
      }
      const parsed = tool.args.safeParse(params?.arguments ?? {});
      if (!parsed.success) {
        reply(id, textResult(`Invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ")}`, true));
        return;
      }
      try {
        const output = await tool.run(runtime, parsed.data);
        reply(id, textResult(output));
      } catch (error) {
        reply(id, textResult(error instanceof Error ? error.message : String(error), true));
      }
      return;
    }
    fail(id, -32601, `Method not found: ${method}`);
  }

  process.stderr.write("fhraqa MCP server ready on stdio.\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
      if (request.jsonrpc !== "2.0" || typeof request.method !== "string") throw new Error("not a JSON-RPC 2.0 request");
    } catch (error) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` } });
      continue;
    }
    // Serialize handling so tool calls never interleave on the browser runtime.
    queue = queue.then(() => handle(request)).catch((error) => {
      fail(request.id ?? null, -32603, error instanceof Error ? error.message : String(error));
    });
  }
  await queue;
  await shutdownRuntime(runtime);
}

export function registerMcp(program: Command): void {
  program
    .command("mcp")
    .description("Run the MCP stdio server exposing testing capabilities to coding agents")
    .action(mcpCommand);
}
