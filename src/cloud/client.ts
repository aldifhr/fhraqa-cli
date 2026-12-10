import { basename } from "node:path";
import type { FhraqaConfig } from "@fhraqa/config";
import { AuthError, FhraqaError, toErrorMessage } from "../utils/errors.js";
import { fileSize, readJson, writeJson } from "../utils/fs.js";
import { nowIso } from "../utils/id.js";
import { SETTINGS_FILE } from "../utils/paths.js";
import { CredentialStore } from "./auth.js";
import type {
  CloudClient,
  CloudProject,
  CloudStatus,
  Credentials,
  RemoteRunRequest,
  SyncChange,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface RequestOptions {
  /** Additional headers merged over the defaults. */
  headers?: Record<string, string>;
  /** Overrides the built-in timeout signal. */
  signal?: AbortSignal;
  /** Overrides the default 15 second request timeout. */
  timeoutMs?: number;
}

/** `AbortSignal.timeout` is available on Node 20+, but guard it for older runtimes. */
function timeoutSignal(ms: number): AbortSignal | undefined {
  const ctor = AbortSignal as unknown as { timeout?: (milliseconds: number) => AbortSignal };
  return typeof ctor.timeout === "function" ? ctor.timeout(ms) : undefined;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

async function responseSnippet(response: Response, maxLength = 200): Promise<string> {
  try {
    const text = (await response.text()).replace(/\s+/g, " ").trim();
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
  } catch {
    return "";
  }
}

function asArray(data: unknown, key?: string): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  const obj = data as Record<string, unknown>;
  if (key && Array.isArray(obj[key])) return obj[key] as unknown[];
  for (const candidate of ["data", "results", "items", "records"]) {
    if (Array.isArray(obj[candidate])) return obj[candidate] as unknown[];
  }
  return [];
}

function extractAccount(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of ["account", "email", "username", "name"]) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
    if (candidate && typeof candidate === "object") {
      const nested = candidate as Record<string, unknown>;
      if (typeof nested.email === "string") return nested.email;
      if (typeof nested.name === "string") return nested.name;
    }
  }
  return undefined;
}

function countWorkers(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (!value || typeof value !== "object") return 0;
  const obj = value as Record<string, unknown>;
  for (const key of ["workers", "data", "results", "items"]) {
    if (Array.isArray(obj[key])) return (obj[key] as unknown[]).length;
  }
  for (const key of ["count", "total", "connectedWorkers"]) {
    if (typeof obj[key] === "number") return obj[key] as number;
  }
  return 0;
}

function normalizeProject(value: unknown): CloudProject | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string" || typeof obj.name !== "string") return null;
  return {
    id: obj.id,
    name: obj.name,
    ...(typeof obj.baseUrl === "string" ? { baseUrl: obj.baseUrl } : {}),
    ...(typeof obj.createdAt === "string" ? { createdAt: obj.createdAt } : {}),
  };
}

function normalizeChange(value: unknown): SyncChange | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const type = obj.type;
  const action = obj.action;
  if (type !== "scenario" && type !== "run" && type !== "artifact") return null;
  if (action !== "push" && action !== "pull" && action !== "skipped") return null;
  return {
    type,
    id: typeof obj.id === "string" ? obj.id : "",
    action,
    ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
  };
}

const RUN_STATUSES: readonly RemoteRunRequest["status"][] = [
  "queued",
  "running",
  "passed",
  "failed",
  "cancelled",
];

function normalizeRunRequest(value: unknown): RemoteRunRequest | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string") return null;
  const status = RUN_STATUSES.includes(obj.status as RemoteRunRequest["status"])
    ? (obj.status as RemoteRunRequest["status"])
    : "queued";
  return {
    id: obj.id,
    ...(typeof obj.suite === "string" ? { suite: obj.suite } : {}),
    ...(typeof obj.goal === "string" ? { goal: obj.goal } : {}),
    status,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : nowIso(),
    ...(obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
      ? { payload: obj.payload as Record<string, unknown> }
      : {}),
  };
}

export class HttpCloudClient implements CloudClient {
  readonly endpoint: string;
  private readonly store: CredentialStore;
  private cachedCredentials: Credentials | null = null;

  constructor(endpoint: string, store: CredentialStore = new CredentialStore()) {
    this.endpoint = endpoint.replace(/\/+$/, "");
    this.store = store;
  }

  private envToken(): string | undefined {
    const token = process.env.FHRAQA_TOKEN;
    return token && token.trim() ? token.trim() : undefined;
  }

  private async resolveToken(): Promise<string | undefined> {
    const env = this.envToken();
    if (env) return env;
    if (this.cachedCredentials) return this.cachedCredentials.token;
    const stored = await this.store.get();
    if (stored) {
      this.cachedCredentials = stored;
      return stored.token;
    }
    return undefined;
  }

  private async request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const url = `${this.endpoint}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...options.headers,
    };
    const token = await this.resolveToken();
    if (token) headers.authorization = `Bearer ${token}`;

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = options.signal ?? timeoutSignal(timeoutMs);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new FhraqaError(`Cloud request to ${this.endpoint} timed out after ${timeoutMs}ms`, {
          code: "CLOUD_TIMEOUT",
          hint: "Check your network connection and try again.",
        });
      }
      throw new FhraqaError(`Cannot reach fhraqa cloud at ${this.endpoint}: ${toErrorMessage(error)}`, {
        code: "CLOUD_UNREACHABLE",
        hint: "Check your network connection or the configured cloud endpoint.",
      });
    }

    if (!response.ok) {
      const snippet = await responseSnippet(response);
      const detail = snippet ? `: ${snippet}` : "";
      if (response.status === 401 || response.status === 403) {
        throw new AuthError(`Cloud authentication failed (${response.status})${detail}`, "Run fhraqa login");
      }
      throw new FhraqaError(`Cloud request failed (${response.status}) for ${method} ${path}${detail}`, {
        code: "CLOUD_ERROR",
      });
    }

    if (response.status === 204) return undefined as T;
    try {
      return (await response.json()) as T;
    } catch {
      return undefined as T;
    }
  }

  async login(token?: string): Promise<Credentials> {
    const resolved = token?.trim() || this.envToken();
    if (!resolved) {
      throw new AuthError("A token is required to log in", "Provide --token <token> or set FHRAQA_TOKEN.");
    }

    // Seed the cache so the verification request carries the new bearer token.
    this.cachedCredentials = { token: resolved, endpoint: this.endpoint, obtainedAt: nowIso() };
    const verified = await this.request<unknown>("POST", "/api/v1/auth/verify");
    const account = extractAccount(verified);
    const credentials: Credentials = {
      token: resolved,
      endpoint: this.endpoint,
      obtainedAt: nowIso(),
      ...(account ? { account } : {}),
    };
    await this.store.set(credentials);
    this.cachedCredentials = credentials;
    return credentials;
  }

  async logout(): Promise<void> {
    await this.store.clear();
    this.cachedCredentials = null;
  }

  async getCredentials(): Promise<Credentials | null> {
    const env = this.envToken();
    if (env) {
      if (this.cachedCredentials?.token === env) return this.cachedCredentials;
      return { token: env, endpoint: this.endpoint, obtainedAt: nowIso() };
    }
    if (this.cachedCredentials) return this.cachedCredentials;
    const stored = await this.store.get();
    if (stored) this.cachedCredentials = stored;
    return stored;
  }

  isAuthenticated(): boolean {
    return Boolean(this.envToken() || this.cachedCredentials?.token);
  }

  async status(): Promise<CloudStatus> {
    const settings = readJson<unknown>(SETTINGS_FILE);
    const lastSyncAt =
      settings && typeof settings === "object" && !Array.isArray(settings) && typeof (settings as Record<string, unknown>).lastSyncAt === "string"
        ? ((settings as Record<string, unknown>).lastSyncAt as string)
        : undefined;

    const credentials = await this.getCredentials();
    const account = credentials?.account;
    const build = (authenticated: boolean, connectedWorkers: number): CloudStatus => ({
      authenticated,
      endpoint: this.endpoint,
      ...(account ? { account } : {}),
      ...(lastSyncAt ? { lastSyncAt } : {}),
      connectedWorkers,
    });

    if (!credentials?.token) return build(false, 0);

    try {
      const [me, workers] = await Promise.all([
        this.request<unknown>("GET", "/api/v1/me"),
        this.request<unknown>("GET", "/api/v1/workers"),
      ]);
      return {
        authenticated: true,
        endpoint: this.endpoint,
        ...(extractAccount(me) ?? account ? { account: extractAccount(me) ?? account } : {}),
        ...(lastSyncAt ? { lastSyncAt } : {}),
        connectedWorkers: countWorkers(workers),
      };
    } catch {
      // Offline / HTTP failure: report best-effort status instead of throwing.
      return build(false, 0);
    }
  }

  async listProjects(): Promise<CloudProject[]> {
    const data = await this.request<unknown>("GET", "/api/v1/projects");
    return asArray(data, "projects")
      .map(normalizeProject)
      .filter((project): project is CloudProject => project !== null);
  }

  async pushScenarios(scenarios: unknown[]): Promise<SyncChange[]> {
    const data = await this.request<unknown>("POST", "/api/v1/scenarios/sync", { scenarios });
    return asArray(data, "changes")
      .map(normalizeChange)
      .filter((change): change is SyncChange => change !== null);
  }

  async pullScenarios(): Promise<unknown[]> {
    const data = await this.request<unknown>("GET", "/api/v1/scenarios");
    return asArray(data, "scenarios");
  }

  async pushRun(run: unknown): Promise<void> {
    await this.request("POST", "/api/v1/runs", run);
  }

  async pullRunRequests(): Promise<RemoteRunRequest[]> {
    const data = await this.request<unknown>("GET", "/api/v1/runs/requests");
    return asArray(data, "requests")
      .map(normalizeRunRequest)
      .filter((request): request is RemoteRunRequest => request !== null);
  }

  async updateJob(jobId: string, status: string, payload?: unknown): Promise<void> {
    await this.request("PATCH", `/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      status,
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  async uploadArtifact(runId: string, artifactPath: string, metadata?: Record<string, unknown>): Promise<void> {
    // Real multipart upload is unnecessary for this runtime: the cloud accepts a
    // JSON descriptor that points at the artifact already present on the worker.
    await this.request("POST", `/api/v1/runs/${encodeURIComponent(runId)}/artifacts`, {
      path: artifactPath,
      name: basename(artifactPath),
      sizeBytes: fileSize(artifactPath),
      metadata: metadata ?? {},
    });
  }
}

export function createCloudClient(config: FhraqaConfig): HttpCloudClient {
  return new HttpCloudClient(config.cloud.endpoint);
}
