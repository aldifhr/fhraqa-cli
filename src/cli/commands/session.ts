import { dirname, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import type { ActionName, BrowserAction } from "../../browser/types.js";
import { LocalSessionBridge } from "../../session/bridge.js";
import type { ActionResponse, SessionDescriptor } from "../../session/types.js";
import { FhraqaError, toErrorMessage } from "../../utils/errors.js";
import { ensureDir, readJson, writeJson } from "../../utils/fs.js";
import { newId } from "../../utils/id.js";
import { buildRuntime } from "../context.js";
import { banner, header, keyValue, printJson, table } from "../ui.js";

/** Raised for session lookup, ownership, and cross-process control problems. */
export class SessionError extends FhraqaError {
  constructor(message: string, hint?: string) {
    super(message, {
      code: "SESSION_ERROR",
      hint: hint ?? "Run `fhraqa app` to start the shared session workspace.",
    });
    this.name = "SessionError";
  }
}

interface PersistedSession {
  descriptor: SessionDescriptor;
  /** Process that created the session with a local (in-process) bridge. */
  pid?: number;
  /** Workspace server that owns the session, when one was running. */
  serverUrl?: string;
}

export interface SessionListOptions {
  json?: boolean;
}

export interface SessionCreateOptions {
  url?: string;
  actor?: string;
  headed?: boolean;
  json?: boolean;
}

export interface SessionShowOptions {
  json?: boolean;
}

export interface SessionActionOptions {
  kind: string;
  target?: string;
  value?: string;
  actor?: string;
  json?: boolean;
}

export interface SessionActorOptions {
  actor?: string;
  json?: boolean;
}

export interface SessionSimpleOptions {
  json?: boolean;
}

const ACTION_NAMES = new Set<string>([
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

/** Bridge kept for the lifetime of this process (for same-process callers). */
let localBridge: LocalSessionBridge | null = null;

function sessionFile(runtime: Awaited<ReturnType<typeof buildRuntime>>): string {
  return join(runtime.paths.localDir, "sessions.json");
}

function readRecords(file: string): PersistedSession[] {
  const stored = readJson<unknown>(file);
  if (!Array.isArray(stored)) return [];
  return stored.filter((entry): entry is PersistedSession => {
    if (!entry || typeof entry !== "object") return false;
    const candidate = entry as Partial<PersistedSession>;
    return Boolean(candidate.descriptor && typeof candidate.descriptor.id === "string");
  });
}

function writeRecords(file: string, records: PersistedSession[]): void {
  ensureDir(dirname(file));
  writeJson(file, records);
}

function findRecord(records: PersistedSession[], id: string): PersistedSession | undefined {
  return (
    records.find((record) => record.descriptor.id === id) ??
    records.find((record) => record.descriptor.id.startsWith(id))
  );
}

function serverCandidates(): string[] {
  const urls = new Set<string>();
  if (process.env.FHRAQA_SESSION_URL) urls.add(process.env.FHRAQA_SESSION_URL.replace(/\/$/, ""));
  urls.add(`http://127.0.0.1:${process.env.PORT ?? "3000"}`);
  return [...urls];
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 1200,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function findServer(): Promise<string | null> {
  for (const url of serverCandidates()) {
    try {
      const response = await fetchWithTimeout(`${url}/api/health`);
      if (response.ok) return url;
    } catch {
      // No workspace on this candidate.
    }
  }
  return null;
}

async function apiRequest<T>(
  baseUrl: string,
  path: string,
  method: "GET" | "POST" | "DELETE",
  body?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithTimeout(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new SessionError(`Cannot reach the session workspace: ${toErrorMessage(error)}`);
  }
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON errors are reported with the status code below.
  }
  if (!response.ok) {
    const detail =
      data && typeof data === "object" && "error" in data
        ? (data as { error?: { message?: string } }).error?.message
        : undefined;
    throw new SessionError(detail ?? `Workspace request failed with status ${response.status}`);
  }
  return data as T;
}

function parseAction(options: SessionActionOptions): BrowserAction {
  if (!ACTION_NAMES.has(options.kind)) {
    throw new SessionError(
      `Unknown action "${options.kind}"`,
      `Supported actions: ${[...ACTION_NAMES].join(", ")}.`,
    );
  }
  const action: BrowserAction = { name: options.kind as ActionName };
  if (options.target !== undefined) action.target = options.target;
  if (options.value !== undefined) action.value = options.value;
  if (action.name === "navigate" && !action.value && action.target) {
    action.value = action.target;
  }
  return action;
}

function printDescriptor(descriptor: SessionDescriptor): void {
  console.log(
    `  ${pc.green("●")} ${pc.bold(descriptor.id)}  ${pc.gray(descriptor.status)}  ${descriptor.url}`,
  );
}

export async function sessionList(options: SessionListOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const file = sessionFile(runtime);
  const records = readRecords(file);
  const serverUrl = await findServer();

  if (serverUrl) {
    try {
      const live = await apiRequest<SessionDescriptor[]>(serverUrl, "/api/sessions", "GET");
      for (const descriptor of live) {
        const index = records.findIndex((record) => record.descriptor.id === descriptor.id);
        const record: PersistedSession = { descriptor, serverUrl };
        if (index >= 0) records[index] = record;
        else records.push(record);
      }
      writeRecords(file, records);
    } catch (error) {
      // A persisted snapshot is still useful when the workspace is unhealthy.
      if (!options.json) console.error(pc.yellow(`  Workspace unavailable: ${toErrorMessage(error)}`));
    }
  }

  const descriptors = records.map((record) => record.descriptor);
  if (options.json) {
    printJson(descriptors);
    return;
  }
  console.log(banner());
  header("Browser sessions");
  table(
    ["ID", "Status", "URL", "Owner", "Actions", "Created"],
    descriptors.map((descriptor) => [
      descriptor.id,
      descriptor.status,
      descriptor.url,
      descriptor.ownerId ?? "—",
      descriptor.actions,
      new Date(descriptor.createdAt).toLocaleString(),
    ]),
  );
}

export async function sessionCreate(options: SessionCreateOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const file = sessionFile(runtime);
  const url = options.url ?? runtime.config.project.baseUrl ?? "about:blank";
  const actor = options.actor ?? "cli";
  const serverUrl = await findServer();

  let descriptor: SessionDescriptor;
  let record: PersistedSession;
  if (serverUrl) {
    descriptor = await apiRequest<SessionDescriptor>(serverUrl, "/api/sessions", "POST", {
      url,
      actor,
      role: "cli",
      headless: options.headed ? false : undefined,
    });
    record = { descriptor, serverUrl };
  } else {
    const bridge = new LocalSessionBridge(runtime.browser, {
      artifactsDir: runtime.paths.artifactsDir,
      config: runtime.config,
    });
    localBridge = bridge;
    try {
      descriptor = await bridge.create({
        url,
        actor,
        role: "cli",
        headless: options.headed ? false : undefined,
      });
      record = { descriptor, pid: process.pid };
    } finally {
      // The CLI process must not leave a browser running after it exits.
      await bridge.closeAll().catch(() => undefined);
      await runtime.browser.shutdownAll().catch(() => undefined);
      localBridge = null;
    }
  }

  const records = readRecords(file).filter(
    (entry) => entry.descriptor.id !== descriptor.id,
  );
  records.push(record);
  writeRecords(file, records);

  if (options.json) {
    printJson(record);
    return;
  }
  console.log(banner());
  header("Session created");
  keyValue([
    ["id", descriptor.id],
    ["url", descriptor.url],
    ["status", descriptor.status],
    ["owner", descriptor.ownerId ?? "—"],
    ["artifacts", descriptor.artifactDir],
    ["control", serverUrl ? `workspace ${serverUrl}` : "local process only"],
  ]);
  if (!serverUrl) {
    console.log(
      pc.gray(
        "  Cross-process actions need `fhraqa app` running. Recreate the session from the workspace to control it.",
      ),
    );
  }
}

export async function sessionShow(id: string, options: SessionShowOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const record = findRecord(readRecords(sessionFile(runtime)), id);
  if (!record) throw new SessionError(`Unknown session "${id}"`);

  let descriptor = record.descriptor;
  const serverUrl = record.serverUrl ?? (await findServer());
  if (serverUrl) {
    try {
      descriptor = await apiRequest<SessionDescriptor>(
        serverUrl,
        `/api/sessions/${encodeURIComponent(record.descriptor.id)}`,
        "GET",
      );
    } catch {
      // Fall back to the last persisted descriptor.
    }
  }

  if (options.json) {
    printJson(descriptor);
    return;
  }
  console.log(banner());
  header(`Session ${descriptor.id}`);
  keyValue([
    ["url", descriptor.url],
    ["status", descriptor.status],
    ["owner", descriptor.ownerId ?? "—"],
    ["role", descriptor.ownerRole ?? "—"],
    ["actions", descriptor.actions],
    ["artifacts", descriptor.artifactDir],
    ["created", descriptor.createdAt],
    ["updated", descriptor.updatedAt],
  ]);
}

async function withServerAction(
  serverUrl: string,
  id: string,
  path: string,
  body: unknown,
): Promise<SessionDescriptor | ActionResponse> {
  return apiRequest<SessionDescriptor | ActionResponse>(
    serverUrl,
    `/api/sessions/${encodeURIComponent(id)}${path}`,
    "POST",
    body,
  );
}

function crossProcessError(id: string): SessionError {
  return new SessionError(
    `Session ${id} belongs to another process and cannot be controlled here.`,
    "Run `fhraqa app` and create the session from the workspace to control it across commands.",
  );
}

export async function sessionAction(id: string, options: SessionActionOptions): Promise<void> {
  const action = parseAction(options);
  const runtime = await buildRuntime({ json: options.json });
  const file = sessionFile(runtime);
  const record = findRecord(readRecords(file), id);
  if (!record) throw new SessionError(`Unknown session "${id}"`);
  const descriptor = record.descriptor;
  const owner = options.actor ?? descriptor.ownerId ?? "cli";
  const requestId = newId("req");

  const serverUrl = record.serverUrl ?? (await findServer());
  let response: ActionResponse;
  if (serverUrl) {
    const raw = await withServerAction(serverUrl, descriptor.id, "/action", {
      actor: owner,
      action,
      requestId,
    });
    if (!("result" in raw)) throw new SessionError("Workspace returned an unexpected response");
    response = raw;
    record.serverUrl = serverUrl;
  } else if (record.pid === process.pid && localBridge) {
    response = await localBridge.execute({
      sessionId: descriptor.id,
      actor: owner,
      action,
      requestId,
    });
  } else {
    throw crossProcessError(descriptor.id);
  }

  if (!response.result.success) {
    throw new SessionError(response.result.error ?? "Action failed");
  }
  if (options.json) {
    printJson(response);
    return;
  }
  header(`Action ${response.result.action}`);
  keyValue([
    ["session", response.session.id],
    ["target", response.result.target ?? "—"],
    ["success", response.result.success],
    ["duration", `${response.result.durationMs}ms`],
    ["url", response.snapshot?.url ?? response.session.url],
  ]);
}

export async function sessionTakeover(id: string, options: SessionActorOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const file = sessionFile(runtime);
  const record = findRecord(readRecords(file), id);
  if (!record) throw new SessionError(`Unknown session "${id}"`);
  const actor = options.actor ?? "agent";
  const serverUrl = record.serverUrl ?? (await findServer());

  let ok: boolean;
  if (serverUrl) {
    const raw = await withServerAction(serverUrl, record.descriptor.id, "/takeover", { actor });
    if ("result" in raw) throw new SessionError("Workspace returned an unexpected response");
    ok = Boolean(raw.id);
    record.serverUrl = serverUrl;
  } else if (record.pid === process.pid && localBridge) {
    ok = await localBridge.takeOver(record.descriptor.id, actor);
  } else {
    throw crossProcessError(record.descriptor.id);
  }
  if (!ok) throw new SessionError(`Could not take over session ${record.descriptor.id}`);

  record.descriptor.ownerId = actor;
  record.descriptor.status = "active";
  writeRecords(file, readRecords(file).map((entry) =>
    entry.descriptor.id === record.descriptor.id ? record : entry,
  ));
  if (options.json) {
    printJson(record.descriptor);
    return;
  }
  console.log(pc.green("✔") + ` Session ${record.descriptor.id} taken over by ${actor}`);
}

async function changeState(
  id: string,
  options: SessionSimpleOptions,
  phase: "pause" | "resume",
): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const file = sessionFile(runtime);
  const record = findRecord(readRecords(file), id);
  if (!record) throw new SessionError(`Unknown session "${id}"`);
  const serverUrl = record.serverUrl ?? (await findServer());

  if (serverUrl) {
    const raw = await withServerAction(serverUrl, record.descriptor.id, `/${phase}`, undefined);
    if ("result" in raw) throw new SessionError("Workspace returned an unexpected response");
    record.descriptor = raw;
    record.serverUrl = serverUrl;
  } else if (record.pid === process.pid && localBridge) {
    if (phase === "pause") await localBridge.pause(record.descriptor.id);
    else await localBridge.resume(record.descriptor.id);
    record.descriptor.status = phase === "pause" ? "paused" : "active";
  } else {
    throw crossProcessError(record.descriptor.id);
  }

  writeRecords(file, readRecords(file).map((entry) =>
    entry.descriptor.id === record.descriptor.id ? record : entry,
  ));
  if (options.json) {
    printJson(record.descriptor);
    return;
  }
  console.log(pc.green("✔") + ` Session ${record.descriptor.id} ${phase === "pause" ? "paused" : "resumed"}`);
}

export function sessionPause(id: string, options: SessionSimpleOptions): Promise<void> {
  return changeState(id, options, "pause");
}

export function sessionResume(id: string, options: SessionSimpleOptions): Promise<void> {
  return changeState(id, options, "resume");
}

export async function sessionClose(id: string, options: SessionSimpleOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const file = sessionFile(runtime);
  const records = readRecords(file);
  const record = findRecord(records, id);
  if (!record) throw new SessionError(`Unknown session "${id}"`);
  const serverUrl = record.serverUrl ?? (await findServer());

  if (serverUrl) {
    await apiRequest<unknown>(
      serverUrl,
      `/api/sessions/${encodeURIComponent(record.descriptor.id)}`,
      "DELETE",
    );
  } else if (record.pid === process.pid && localBridge) {
    await localBridge.close(record.descriptor.id);
  } else {
    throw crossProcessError(record.descriptor.id);
  }

  const remaining = records.filter((entry) => entry.descriptor.id !== record.descriptor.id);
  writeRecords(file, remaining);
  if (options.json) {
    printJson({ ok: true, id: record.descriptor.id });
    return;
  }
  console.log(pc.green("✔") + ` Session ${record.descriptor.id} closed`);
}

export function registerSession(program: Command): void {
  const session = program.command("session").description("Inspect and control shared browser sessions");

  session
    .command("list")
    .description("List known browser sessions")
    .option("--json", "machine-readable output")
    .action(sessionList);

  session
    .command("create")
    .description("Open a browser session for the shared workspace")
    .option("-u, --url <url>", "URL to navigate to (defaults to project.baseUrl)")
    .option("--actor <actor>", "initial session owner (default: cli)")
    .option("--headed", "show the browser window")
    .option("--json", "machine-readable output")
    .action((options: SessionCreateOptions) => sessionCreate(options));

  session
    .command("show <id>")
    .description("Show a session descriptor")
    .option("--json", "machine-readable output")
    .action(sessionShow);

  session
    .command("action <id>")
    .description("Run one action against a session")
    .requiredOption("-k, --kind <action>", "action name (navigate, click, fill, …)")
    .option("--target <target>", "selector, ref, or URL")
    .option("--value <value>", "value to type or fill")
    .option("--actor <actor>", "acting identity")
    .option("--json", "machine-readable output")
    .action(sessionAction);

  session
    .command("takeover <id>")
    .description("Force ownership of a session")
    .requiredOption("--actor <actor>", "new owner identity")
    .option("--json", "machine-readable output")
    .action(sessionTakeover);

  session
    .command("pause <id>")
    .description("Pause a session")
    .option("--json", "machine-readable output")
    .action(sessionPause);

  session
    .command("resume <id>")
    .description("Resume a paused session")
    .option("--json", "machine-readable output")
    .action(sessionResume);

  session
    .command("close <id>")
    .description("Close a session")
    .option("--json", "machine-readable output")
    .action(sessionClose);
}
