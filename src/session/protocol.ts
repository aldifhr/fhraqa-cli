import { z } from "zod";
import type { PageSnapshot } from "../browser/types.js";

export const actionNameSchema = z.enum([
  "navigate",
  "click",
  "dblclick",
  "type",
  "fill",
  "select",
  "scroll",
  "hover",
  "press",
  "check",
  "uncheck",
  "screenshot",
  "wait",
  "evaluate",
]);

export const browserActionSchema = z.object({
  name: actionNameSchema,
  target: z.string().optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  amount: z.number().optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  timeout: z.number().optional(),
  force: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const sessionRoleSchema = z.enum(["cli", "browser-ui", "agent", "mcp"]);
export const sessionStatusSchema = z.enum(["active", "paused", "closed"]);

export const sessionDescriptorSchema = z.object({
  id: z.string(),
  url: z.string(),
  status: sessionStatusSchema,
  ownerId: z.string().optional(),
  ownerRole: sessionRoleSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  artifactDir: z.string(),
  actions: z.number(),
});

export const actionResultSchema = z.object({
  action: z.string(),
  target: z.string().optional(),
  value: z.string().optional(),
  success: z.boolean(),
  durationMs: z.number(),
  timestamp: z.string(),
  details: z.record(z.unknown()),
  error: z.string().optional(),
});

export const sessionEventSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  type: z.enum([
    "created",
    "action",
    "snapshot",
    "log",
    "state",
    "takeover",
    "pause",
    "resume",
    "error",
    "closed",
  ]),
  timestamp: z.string(),
  actor: z.string(),
  payload: z.unknown(),
});

/** Structured snapshots are passed through; the browser layer owns their shape. */
export const pageSnapshotSchema = z.custom<PageSnapshot>(
  (value) => typeof value === "object" && value !== null,
);

const createSessionMessage = z.object({
  type: z.literal("create-session"),
  requestId: z.string(),
  actor: z.string(),
  url: z.string().optional(),
  role: sessionRoleSchema.optional(),
  headless: z.boolean().optional(),
});

const listSessionsMessage = z.object({
  type: z.literal("list-sessions"),
  requestId: z.string(),
});

const getSessionMessage = z.object({
  type: z.literal("get-session"),
  requestId: z.string(),
  sessionId: z.string(),
});

const takeOverMessage = z.object({
  type: z.literal("take-over"),
  requestId: z.string(),
  sessionId: z.string(),
  actor: z.string(),
});

const acquireLockMessage = z.object({
  type: z.literal("acquire-lock"),
  requestId: z.string(),
  sessionId: z.string(),
  actor: z.string(),
});

const releaseLockMessage = z.object({
  type: z.literal("release-lock"),
  requestId: z.string(),
  sessionId: z.string(),
  actor: z.string(),
});

const actionMessage = z.object({
  type: z.literal("action"),
  requestId: z.string(),
  sessionId: z.string(),
  actor: z.string(),
  action: browserActionSchema,
});

const snapshotMessage = z.object({
  type: z.literal("snapshot"),
  requestId: z.string(),
  sessionId: z.string(),
});

const pauseMessage = z.object({
  type: z.literal("pause"),
  requestId: z.string(),
  sessionId: z.string(),
});

const resumeMessage = z.object({
  type: z.literal("resume"),
  requestId: z.string(),
  sessionId: z.string(),
});

const closeMessage = z.object({
  type: z.literal("close"),
  requestId: z.string(),
  sessionId: z.string(),
});

const subscribeMessage = z.object({
  type: z.literal("subscribe"),
  requestId: z.string(),
  sessionId: z.string().optional(),
});

const eventMessage = z.object({
  type: z.literal("event"),
  requestId: z.string().optional(),
  event: sessionEventSchema,
});

const actionResultMessage = z.object({
  type: z.literal("action-result"),
  requestId: z.string(),
  result: actionResultSchema,
  snapshot: pageSnapshotSchema.optional(),
  session: sessionDescriptorSchema.optional(),
});

const snapshotResultMessage = z.object({
  type: z.literal("snapshot"),
  requestId: z.string().optional(),
  sessionId: z.string().optional(),
  snapshot: pageSnapshotSchema,
});

const errorMessage = z.object({
  type: z.literal("error"),
  requestId: z.string().optional(),
  sessionId: z.string().optional(),
  message: z.string(),
  code: z.string().optional(),
});

const readyMessage = z.object({
  type: z.literal("ready"),
  requestId: z.string().optional(),
  sessionId: z.string().optional(),
  sessions: z.array(sessionDescriptorSchema).optional(),
  events: z.array(sessionEventSchema).optional(),
});

/** Client → server messages accepted on the `/ws` endpoint. */
export const clientMessageSchema = z.discriminatedUnion("type", [
  createSessionMessage,
  listSessionsMessage,
  getSessionMessage,
  takeOverMessage,
  acquireLockMessage,
  releaseLockMessage,
  actionMessage,
  snapshotMessage,
  pauseMessage,
  resumeMessage,
  closeMessage,
  subscribeMessage,
]);

/** Server → client messages emitted by the runtime. */
export const serverMessageSchema = z.discriminatedUnion("type", [
  eventMessage,
  actionResultMessage,
  snapshotResultMessage,
  errorMessage,
  readyMessage,
]);

/**
 * Complete typed wire protocol (both directions). A plain union is required:
 * `snapshot` exists as both a client request and a server result, so a single
 * discriminated union would have duplicate discriminator values.
 */
export const protocolMessageSchema = z.union([clientMessageSchema, serverMessageSchema]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ProtocolMessage = z.infer<typeof protocolMessageSchema>;

export function encodeMessage(message: ProtocolMessage): string {
  return JSON.stringify(message);
}

export function serverMessage(message: ServerMessage): string {
  return JSON.stringify(message);
}

/** Decode and validate an incoming client message; invalid payloads return null. */
export function decodeMessage(raw: string | Buffer): ClientMessage | null {
  try {
    const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    const result = clientMessageSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export const HTTP_ROUTES = {
  listSessions: { method: "GET", path: "/api/sessions" },
  createSession: { method: "POST", path: "/api/sessions" },
  getSession: { method: "GET", path: "/api/sessions/:id" },
  sessionEvents: { method: "GET", path: "/api/sessions/:id/events" },
  sessionAction: { method: "POST", path: "/api/sessions/:id/action" },
  takeover: { method: "POST", path: "/api/sessions/:id/takeover" },
  pause: { method: "POST", path: "/api/sessions/:id/pause" },
  resume: { method: "POST", path: "/api/sessions/:id/resume" },
  closeSession: { method: "DELETE", path: "/api/sessions/:id" },
  health: { method: "GET", path: "/api/health" },
} as const;

export type HttpRoute = (typeof HTTP_ROUTES)[keyof typeof HTTP_ROUTES];
