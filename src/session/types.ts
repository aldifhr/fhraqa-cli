import type { BrowserAction, ActionResult, PageSnapshot } from "../browser/types.js";

export type SessionRole = "cli" | "browser-ui" | "agent" | "mcp";

export type SessionStatus = "active" | "paused" | "closed";

export interface SessionDescriptor {
  id: string;
  url: string;
  status: SessionStatus;
  ownerId?: string;
  ownerRole?: SessionRole;
  createdAt: string;
  updatedAt: string;
  artifactDir: string;
  actions: number;
}

export type SessionEventType =
  | "created"
  | "action"
  | "snapshot"
  | "log"
  | "state"
  | "takeover"
  | "pause"
  | "resume"
  | "error"
  | "closed";

export interface SessionEvent {
  id: string;
  sessionId: string;
  type: SessionEventType;
  timestamp: string;
  actor: string;
  payload: unknown;
}

export interface ActionRequest {
  sessionId: string;
  action: BrowserAction;
  actor: string;
  requestId: string;
}

export interface ActionResponse {
  requestId: string;
  result: ActionResult;
  snapshot?: PageSnapshot;
  session: SessionDescriptor;
}

export interface SessionCreateOptions {
  url?: string;
  actor: string;
  role: SessionRole;
  headless?: boolean;
  viewport?: { width: number; height: number };
}

export interface SessionBridge {
  create(options: SessionCreateOptions): Promise<SessionDescriptor>;
  list(): Promise<SessionDescriptor[]>;
  get(id: string): Promise<SessionDescriptor | null>;
  acquireLock(id: string, owner: string): Promise<boolean>;
  releaseLock(id: string, owner: string): Promise<boolean>;
  execute(request: ActionRequest): Promise<ActionResponse>;
  snapshot(id: string): Promise<PageSnapshot>;
  events(id: string, since?: string): SessionEvent[];
  subscribe(id: string, listener: (event: SessionEvent) => void): () => void;
  takeOver(id: string, owner: string): Promise<boolean>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  close(id: string): Promise<void>;
  closeAll(): Promise<void>;
}
