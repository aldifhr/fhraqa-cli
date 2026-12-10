import type { ZodIssue, ZodType } from "zod";
import type { AICompletionRequest, AIProvider } from "../ai/types.js";
import type { MemoryEntry } from "../ai/memory.js";
import { FhraqaError } from "../utils/errors.js";
import { elapsed, nowIso } from "../utils/id.js";
import type {
  Agent,
  AgentContext,
  AgentId,
  AgentLogEntry,
  AgentRegistry,
  AgentResult,
  Evidence,
} from "./types.js";

/** Tasks the deterministic offline provider cannot answer meaningfully. */
const LOCAL_UNSUPPORTED_TASKS = new Set(["visual", "classify", "bug", "extract"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Zod issues rendered as `path: message`, suitable for error messages. */
export function formatIssues(issues: ZodIssue[]): string {
  if (issues.length === 0) return "unknown validation error";
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/** Compact, deterministic page description used as evidence and prompt context. */
export function snapshotSummary(context: AgentContext): string {
  const snapshot = context.snapshot;
  if (!snapshot) return "no snapshot available";
  return `URL ${snapshot.url}; title "${snapshot.title}"; ${snapshot.elements?.length ?? 0} element(s); ${snapshot.frames} frame(s)`;
}

export function makeLog(
  level: AgentLogEntry["level"],
  message: string,
  data?: unknown,
): AgentLogEntry {
  return {
    timestamp: nowIso(),
    level,
    message,
    ...(data !== undefined ? { data } : {}),
  };
}

/**
 * Collect evidence that every agent attaches to its result: DOM summary,
 * accessibility tree, screenshots, console/network counts and memory hits.
 */
export async function collectEvidence(
  context: AgentContext,
  options: { extra?: Evidence[]; memoryKinds?: MemoryEntry["kind"][] } = {},
): Promise<Evidence[]> {
  const evidence: Evidence[] = [];
  const snapshot = context.snapshot;

  if (snapshot) {
    evidence.push({
      kind: "dom",
      summary: snapshotSummary(context),
      data: {
        url: snapshot.url,
        title: snapshot.title,
        elements: snapshot.elements?.length ?? 0,
        frames: snapshot.frames,
      },
    });
    if (snapshot.accessibilityTree) {
      evidence.push({
        kind: "accessibility",
        summary: `Accessibility tree captured (${snapshot.accessibilityTree.length} characters).`,
      });
    }
  } else {
    evidence.push({ kind: "dom", summary: "No page snapshot was available." });
  }

  for (const path of context.screenshots ?? []) {
    evidence.push({ kind: "screenshot", summary: `Screenshot: ${path}`, artifactPath: path });
  }

  if (context.consoleEntries) {
    const count = context.consoleEntries.length;
    evidence.push({
      kind: "console",
      summary: `${count} console entr${count === 1 ? "y" : "ies"} observed.`,
      data: { count },
    });
  }

  if (context.networkEntries) {
    const count = context.networkEntries.length;
    evidence.push({
      kind: "network",
      summary: `${count} network entr${count === 1 ? "y" : "ies"} observed.`,
      data: { count },
    });
  }

  if (context.memory) {
    try {
      const entries = await context.memory.list();
      const relevant = options.memoryKinds
        ? entries.filter((entry) => options.memoryKinds?.includes(entry.kind))
        : entries;
      const hits = relevant
        .filter((entry) => !entry.invalidatedAt)
        .slice(0, 3)
        .map((entry) => `${entry.kind}:${entry.key} v${entry.version}`);
      evidence.push({
        kind: "memory",
        summary: hits.length > 0 ? `Memory hits: ${hits.join(", ")}.` : "No relevant memory hits.",
        data: { total: entries.length, relevant: relevant.length },
      });
    } catch {
      evidence.push({ kind: "memory", summary: "Memory was unavailable for this run." });
    }
  }

  evidence.push(...(options.extra ?? []));
  return evidence;
}

/** Assemble a fully populated AgentResult with timing metadata. */
export function buildResult<O>(params: {
  agent: AgentId;
  version: string;
  output: O;
  evidence: Evidence[];
  log: AgentLogEntry[];
  startedAt: string;
  finishedAt?: string;
  cached?: boolean;
}): AgentResult<O> {
  const finishedAt = params.finishedAt ?? nowIso();
  return {
    agent: params.agent,
    version: params.version,
    output: params.output,
    evidence: params.evidence,
    log: params.log,
    durationMs: elapsed(params.startedAt, finishedAt),
    startedAt: params.startedAt,
    finishedAt,
    ...(params.cached ? { cached: true } : {}),
  };
}

export interface ResolvedOutput<T> {
  output: T;
  usedProvider: boolean;
  validation: string;
}

/**
 * Run a provider completion (when usable) and validate the result against the
 * agent's schema. The deterministic derivation is always the safe fallback, so
 * identical input yields identical output with the offline provider.
 */
export async function resolveOutput<T>(
  schema: ZodType<T>,
  deterministic: T,
  provider: AIProvider | undefined,
  request: AICompletionRequest,
  adapt?: (response: unknown, fallback: T) => unknown,
): Promise<ResolvedOutput<T>> {
  let candidate: unknown = deterministic;
  let usedProvider = false;
  const skipLocal = provider?.name === "local" && LOCAL_UNSUPPORTED_TASKS.has(request.task ?? "");

  if (provider?.isConfigured() && !skipLocal) {
    try {
      const response = await provider.completeJson<unknown>(request);
      if (adapt) {
        candidate = adapt(response, deterministic);
      } else if (isRecord(response) && isRecord(deterministic)) {
        candidate = { ...deterministic, ...response };
      } else if (response !== null && response !== undefined) {
        candidate = response;
      }
      usedProvider = true;
    } catch {
      candidate = deterministic;
    }
  }

  const parsed = schema.safeParse(candidate);
  if (parsed.success) {
    return {
      output: parsed.data,
      usedProvider,
      validation: usedProvider ? "provider output accepted and schema-validated" : "deterministic output schema-validated",
    };
  }

  const fallback = schema.safeParse(deterministic);
  if (fallback.success) {
    return {
      output: fallback.data,
      usedProvider: false,
      validation: "provider output rejected; deterministic fallback schema-validated",
    };
  }

  throw new FhraqaError(`Agent output validation failed: ${formatIssues(fallback.error.issues)}`, {
    code: "AGENT_OUTPUT_VALIDATION_ERROR",
  });
}

/** Thread-safe-enough in-process registry with explicit duplicate protection. */
export class DefaultAgentRegistry implements AgentRegistry {
  private readonly agents = new Map<AgentId, Agent<unknown, unknown>>();

  register<I, O>(agent: Agent<I, O>): void {
    if (this.agents.has(agent.id)) {
      throw new FhraqaError(`Agent '${agent.id}' is already registered.`, {
        code: "AGENT_DUPLICATE",
        hint: "Agent ids must be unique; use explicit orchestration to combine capabilities.",
      });
    }
    this.agents.set(agent.id, agent as unknown as Agent<unknown, unknown>);
  }

  get(id: AgentId): Agent<unknown, unknown> | undefined {
    return this.agents.get(id);
  }

  has(id: AgentId): boolean {
    return this.agents.has(id);
  }

  list(): Array<{ id: AgentId; version: string; capabilities: readonly string[] }> {
    return [...this.agents.values()].map((agent) => ({
      id: agent.id,
      version: agent.version,
      capabilities: agent.capabilities,
    }));
  }
}
