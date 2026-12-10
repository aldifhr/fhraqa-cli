import type { z } from "zod";
import type { PageSnapshot } from "../browser/types.js";

/** Explicitly routed agent capabilities. Routing is never inferred from text. */
export type AgentId =
  | "locator"
  | "assertion"
  | "visualAssertion"
  | "exploration"
  | "failureClassification"
  | "failureRecovery"
  | "bugInvestigation"
  | "dataExtraction"
  | "planner";

export interface Evidence {
  kind: "dom" | "accessibility" | "screenshot" | "console" | "network" | "history" | "memory" | "reasoning";
  summary: string;
  data?: unknown;
  artifactPath?: string;
}

export interface AgentLogEntry {
  timestamp: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
  data?: unknown;
}

export interface AgentContext {
  projectId: string;
  runId?: string;
  sessionId?: string;
  baseUrl?: string;
  snapshot?: PageSnapshot;
  screenshots?: string[];
  consoleEntries?: unknown[];
  networkEntries?: unknown[];
  memory?: import("../ai/memory.js").AIMemory;
  metadata?: Record<string, unknown>;
}

export interface AgentResult<T> {
  agent: AgentId;
  version: string;
  output: T;
  evidence: Evidence[];
  log: AgentLogEntry[];
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  cached?: boolean;
}

export interface Agent<I, O> {
  readonly id: AgentId;
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  run(input: I, context: AgentContext): Promise<AgentResult<O>>;
}

export interface WorkflowStep {
  agent: AgentId;
  input: unknown;
  /** Explicit dependency indices within the same workflow. */
  dependsOn?: number[];
  optional?: boolean;
  label?: string;
}

export interface AgentRequest {
  /** Exactly one of `agent` or `workflow` must be provided. */
  agent?: AgentId;
  workflow?: WorkflowStep[];
  input?: unknown;
  context: AgentContext;
  /** Caller-supplied reason, recorded in the execution log. */
  reason?: string;
}

export interface WorkflowResult {
  id: string;
  startedAt: string;
  finishedAt: string;
  steps: Array<{ index: number; label?: string; agent: AgentId; result?: AgentResult<unknown>; error?: string; skipped?: boolean }>;
  ok: boolean;
}

export interface AgentRegistry {
  register<I, O>(agent: Agent<I, O>): void;
  get(id: AgentId): Agent<unknown, unknown> | undefined;
  list(): Array<{ id: AgentId; version: string; capabilities: readonly string[] }>;
}

export interface AgentOrchestrator {
  readonly registry: AgentRegistry;
  execute(request: AgentRequest): Promise<WorkflowResult>;
  dispatch<I, O>(id: AgentId, input: I, context: AgentContext): Promise<AgentResult<O>>;
}
