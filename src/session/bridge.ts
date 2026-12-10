import { join } from "node:path";
import type { FhraqaConfig } from "@fhraqa/config";
import type { BrowserManager } from "../browser/manager.js";
import type {
  ActionResult,
  BrowserLaunchOptions,
  PageSnapshot,
} from "../browser/types.js";
import type {
  ActionRequest,
  ActionResponse,
  SessionBridge,
  SessionCreateOptions,
  SessionDescriptor,
  SessionEvent,
  SessionEventType,
} from "./types.js";
import { newId, nowIso } from "../utils/id.js";
import { toErrorMessage } from "../utils/errors.js";

/** Generate a unique id for a session event. */
export function sessionEventId(): string {
  return newId("event");
}

const MAX_EVENTS = 500;

interface SessionRecord {
  descriptor: SessionDescriptor;
  session: Awaited<ReturnType<BrowserManager["session"]>>;
  listeners: Set<(event: SessionEvent) => void>;
  events: SessionEvent[];
  lockOwner?: string;
  paused: boolean;
}

function launchOptions(config?: FhraqaConfig, headless?: boolean): BrowserLaunchOptions {
  return {
    engine: config?.browser.engine ?? "chromium",
    headless: headless ?? config?.browser.headless ?? true,
    viewport: config?.browser.viewport ?? { width: 1280, height: 720 },
    slowMo: config?.browser.slowMo ?? 0,
    deviceScaleFactor: config?.browser.deviceScaleFactor,
    channel: config?.browser.channel,
    timeout: config?.execution.timeout,
    trace: config?.execution.trace,
    video: config?.execution.video,
  };
}

function failedResult(request: ActionRequest, error: unknown): ActionResult {
  return {
    action: request.action.name,
    target: request.action.target,
    value: request.action.value,
    success: false,
    durationMs: 0,
    timestamp: nowIso(),
    details: {},
    error: toErrorMessage(error),
  };
}

function unknownDescriptor(id: string): SessionDescriptor {
  const timestamp = nowIso();
  return {
    id,
    url: "",
    status: "closed",
    createdAt: timestamp,
    updatedAt: timestamp,
    artifactDir: "",
    actions: 0,
  };
}

/**
 * In-process registry that owns browser sessions and their shared event log.
 * Both the CLI and the HTTP/WebSocket server talk to this one bridge so that
 * control and live observations stay consistent.
 */
export class LocalSessionBridge implements SessionBridge {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly artifactsDir?: string;
  private readonly config?: FhraqaConfig;

  constructor(
    private readonly browser: BrowserManager,
    options: { artifactsDir?: string; config?: FhraqaConfig } = {},
  ) {
    this.artifactsDir = options.artifactsDir ?? options.config?.artifacts.dir;
    this.config = options.config;
  }

  async create(options: SessionCreateOptions): Promise<SessionDescriptor> {
    const id = newId("session");
    const timestamp = nowIso();
    const artifactDir =
      this.artifactsDir ?? join(process.cwd(), ".fhraqa", "artifacts", id);
    const descriptor: SessionDescriptor = {
      id,
      url: options.url ?? this.config?.project.baseUrl ?? "about:blank",
      status: "active",
      ownerId: options.actor,
      ownerRole: options.role,
      createdAt: timestamp,
      updatedAt: timestamp,
      artifactDir,
      actions: 0,
    };
    const record: SessionRecord = {
      descriptor,
      session: await this.browser.session(
        launchOptions(this.config, options.headless),
        this.artifactsDir,
      ),
      listeners: new Set(),
      events: [],
      paused: false,
    };
    this.sessions.set(id, record);

    try {
      const page = await record.session.page();
      const result = await page.navigate(descriptor.url);
      descriptor.url = await page.url();
      if (!result.success) {
        this.emit(record, "error", options.actor, result.error ?? "Navigation failed");
      }
    } catch (error) {
      this.emit(record, "error", options.actor, toErrorMessage(error));
    }

    this.emit(record, "created", options.actor, descriptor);
    await this.emitSnapshot(record, options.actor);
    return { ...descriptor };
  }

  async list(): Promise<SessionDescriptor[]> {
    return [...this.sessions.values()]
      .map((record) => ({ ...record.descriptor }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get(id: string): Promise<SessionDescriptor | null> {
    const record = this.sessions.get(id);
    return record ? { ...record.descriptor } : null;
  }

  async acquireLock(id: string, owner: string): Promise<boolean> {
    const record = this.sessions.get(id);
    if (!record) return false;
    if (record.descriptor.status === "closed") {
      this.emit(record, "error", owner, `Session ${id} is closed`);
      return false;
    }
    if (record.lockOwner && record.lockOwner !== owner) {
      this.emit(record, "error", owner, `Session ${id} is locked by ${record.lockOwner}`);
      return false;
    }
    record.lockOwner = owner;
    record.descriptor.ownerId = owner;
    record.descriptor.updatedAt = nowIso();
    this.emit(record, "state", owner, { locked: true, owner });
    return true;
  }

  async releaseLock(id: string, owner: string): Promise<boolean> {
    const record = this.sessions.get(id);
    if (!record) return false;
    if (record.lockOwner && record.lockOwner !== owner) {
      this.emit(record, "error", owner, `Session ${id} is locked by ${record.lockOwner}`);
      return false;
    }
    record.lockOwner = undefined;
    record.descriptor.ownerId = undefined;
    record.descriptor.updatedAt = nowIso();
    this.emit(record, "state", owner, { locked: false });
    return true;
  }

  async takeOver(id: string, owner: string): Promise<boolean> {
    const record = this.sessions.get(id);
    if (!record) return false;
    if (record.descriptor.status === "closed") {
      this.emit(record, "error", owner, `Session ${id} is closed`);
      return false;
    }
    const previous = record.lockOwner ?? record.descriptor.ownerId;
    record.lockOwner = owner;
    record.descriptor.ownerId = owner;
    record.paused = false;
    record.descriptor.status = "active";
    record.descriptor.updatedAt = nowIso();
    this.emit(record, "takeover", owner, { owner, previous });
    return true;
  }

  async execute(request: ActionRequest): Promise<ActionResponse> {
    const record = this.sessions.get(request.sessionId);
    if (!record) {
      return {
        requestId: request.requestId,
        result: failedResult(request, `Session ${request.sessionId} does not exist`),
        session: unknownDescriptor(request.sessionId),
      };
    }

    try {
      if (record.descriptor.status === "closed") {
        throw new Error(`Session ${request.sessionId} is closed`);
      }
      if (record.paused || record.descriptor.status === "paused") {
        throw new Error(`Session ${request.sessionId} is paused`);
      }
      if (record.lockOwner && record.lockOwner !== request.actor) {
        throw new Error(
          `Session ${request.sessionId} is locked by ${record.lockOwner}; use takeover or release the lock`,
        );
      }

      const page = await record.session.page();
      const result = await page.act(request.action);
      record.descriptor.actions += 1;
      record.descriptor.updatedAt = nowIso();
      this.emit(request.sessionId, "action", request.actor, {
        requestId: request.requestId,
        result,
      });
      if (!result.success) {
        this.emit(request.sessionId, "error", request.actor, result.error ?? "Action failed");
      }

      const snapshot = await this.emitSnapshot(record, request.actor);
      return {
        requestId: request.requestId,
        result,
        snapshot,
        session: { ...record.descriptor },
      };
    } catch (error) {
      this.emit(record, "error", request.actor, toErrorMessage(error));
      return {
        requestId: request.requestId,
        result: failedResult(request, error),
        session: { ...record.descriptor },
      };
    }
  }

  async snapshot(id: string): Promise<PageSnapshot> {
    const record = this.sessions.get(id);
    if (!record) throw new Error(`Session ${id} does not exist`);
    return record.session.page().then((page) => page.snapshot());
  }

  events(id: string, since?: string): SessionEvent[] {
    const record = this.sessions.get(id);
    if (!record) return [];
    const events = since
      ? record.events.filter((event) => event.timestamp > since)
      : record.events;
    return [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  subscribe(id: string, listener: (event: SessionEvent) => void): () => void {
    const record = this.sessions.get(id);
    if (!record) return () => undefined;
    record.listeners.add(listener);
    return () => record.listeners.delete(listener);
  }

  async pause(id: string): Promise<void> {
    const record = this.require(id);
    if (record.descriptor.status === "closed") throw new Error(`Session ${id} is closed`);
    record.paused = true;
    record.descriptor.status = "paused";
    record.descriptor.updatedAt = nowIso();
    this.emit(record, "pause", record.descriptor.ownerId ?? "cli", {
      status: record.descriptor.status,
    });
  }

  async resume(id: string): Promise<void> {
    const record = this.require(id);
    if (record.descriptor.status === "closed") throw new Error(`Session ${id} is closed`);
    record.paused = false;
    record.descriptor.status = "active";
    record.descriptor.updatedAt = nowIso();
    this.emit(record, "resume", record.descriptor.ownerId ?? "cli", {
      status: record.descriptor.status,
    });
  }

  async close(id: string): Promise<void> {
    const record = this.require(id);
    if (record.descriptor.status === "closed") return;
    await record.session.close().catch(() => undefined);
    record.descriptor.status = "closed";
    record.descriptor.updatedAt = nowIso();
    this.emit(record, "closed", record.descriptor.ownerId ?? "cli", {
      id,
    });
    record.listeners.clear();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }

  private require(id: string): SessionRecord {
    const record = this.sessions.get(id);
    if (!record) throw new Error(`Session ${id} does not exist`);
    return record;
  }

  private async emitSnapshot(record: SessionRecord, actor: string): Promise<PageSnapshot> {
    const snapshot = await record.session.page().then((page) => page.snapshot());
    this.emit(record, "snapshot", actor, snapshot);
    return snapshot;
  }

  private emit(
    target: string | SessionRecord,
    type: SessionEventType,
    actor: string,
    payload: unknown,
  ): void {
    const record = typeof target === "string" ? this.sessions.get(target) : target;
    if (!record) return;
    const event: SessionEvent = {
      id: sessionEventId(),
      sessionId: record.descriptor.id,
      type,
      timestamp: nowIso(),
      actor,
      payload,
    };
    record.events.push(event);
    if (record.events.length > MAX_EVENTS) {
      record.events.splice(0, record.events.length - MAX_EVENTS);
    }
    for (const listener of record.listeners) {
      try {
        listener(event);
      } catch {
        // A broken consumer must not break the session log or other listeners.
      }
    }
  }
}
