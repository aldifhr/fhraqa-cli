export interface Credentials {
  token: string;
  endpoint: string;
  account?: string;
  obtainedAt: string;
  expiresAt?: string;
  refreshToken?: string;
}

export interface CloudProject {
  id: string;
  name: string;
  baseUrl?: string;
  createdAt?: string;
}

export interface RemoteRunRequest {
  id: string;
  suite?: string;
  goal?: string;
  status: "queued" | "running" | "passed" | "failed" | "cancelled";
  createdAt: string;
  payload?: Record<string, unknown>;
}

export interface SyncChange {
  type: "scenario" | "run" | "artifact";
  id: string;
  action: "push" | "pull" | "skipped";
  reason?: string;
}

export interface SyncResult {
  pushed: number;
  pulled: number;
  skipped: number;
  changes: SyncChange[];
  syncedAt: string;
}

export interface CloudStatus {
  authenticated: boolean;
  endpoint: string;
  account?: string;
  projectId?: string;
  lastSyncAt?: string;
  connectedWorkers: number;
}

export interface ConnectHandle {
  workerId: string;
  endpoint: string;
  startedAt: string;
  connected: boolean;
  processedJobs: number;
  stop(): Promise<void>;
}

export interface CloudClient {
  readonly endpoint: string;
  isAuthenticated(): boolean;
  login(token?: string): Promise<Credentials>;
  logout(): Promise<void>;
  getCredentials(): Promise<Credentials | null>;
  status(): Promise<CloudStatus>;
  listProjects(): Promise<CloudProject[]>;
  pushScenarios(scenarios: unknown[]): Promise<SyncChange[]>;
  pullScenarios(): Promise<unknown[]>;
  pushRun(run: unknown): Promise<void>;
  pullRunRequests(): Promise<RemoteRunRequest[]>;
  updateJob(jobId: string, status: string, payload?: unknown): Promise<void>;
  uploadArtifact(runId: string, artifactPath: string, metadata?: Record<string, unknown>): Promise<void>;
}
