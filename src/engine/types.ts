import type { TestScenario, TestStep, FailureInvestigation } from "../ai/types.js";
import type { ActionResult } from "../browser/types.js";

export type RunStatus = "queued" | "running" | "passed" | "failed" | "cancelled";
export type StepStatus = "passed" | "failed" | "skipped";

export interface AssertionExecution {
  passed: boolean;
  actual: string;
  expected?: string;
  reasoning: string;
  evidence: string[];
}

export interface StepExecution {
  index: number;
  step: TestStep;
  status: StepStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  actionResult?: ActionResult;
  assertion?: AssertionExecution;
  error?: string;
  artifacts: string[];
  reasoning?: string;
  attempts: number;
}

export interface TestExecution {
  id: string;
  scenario: TestScenario;
  status: RunStatus;
  steps: StepExecution[];
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  attempts: number;
  error?: string;
  investigation?: FailureInvestigation;
}

export interface RunSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
}

export interface RunRecord {
  id: string;
  status: RunStatus;
  mode: "single" | "suite";
  suite?: string;
  label?: string;
  baseUrl?: string;
  runGroupId?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  executions: TestExecution[];
  summary: RunSummary;
  artifacts: string[];
  configSnapshot?: Record<string, unknown>;
}

export interface RetryPolicy {
  retries: number;
  delayMs: number;
  shouldRetry?: (execution: TestExecution) => boolean;
}

export type RunProgressEventType =
  | "run-start"
  | "test-start"
  | "step-start"
  | "step-end"
  | "test-end"
  | "run-end"
  | "log";

export interface RunProgressEvent {
  type: RunProgressEventType;
  runId: string;
  message: string;
  testId?: string;
  stepIndex?: number;
  data?: unknown;
}

export interface RunOptions {
  baseUrl?: string;
  /** Number of tests executed concurrently (each gets its own browser session). */
  parallel?: number;
  /** Delay between browser steps, in milliseconds. */
  slowMo?: number;
  /** Correlates several CLI invocations into one logical run group. */
  runGroupId?: string;
  retries?: number;
  retryDelay?: number;
  timeout?: number;
  headed?: boolean;
  engine?: "chromium" | "firefox" | "webkit";
  tags?: string[];
  label?: string;
  /** Streaming callback used by the CLI for live output. */
  onProgress?: (event: RunProgressEvent) => void;
  /** Signal used by `runs cancel`. */
  signal?: AbortSignal;
}

export interface ScenarioSource {
  id: string;
  scenario: TestScenario;
  path?: string;
  suite?: string;
}

export interface TestParser {
  parseAll(options?: { dir?: string; pattern?: string; baseDir?: string }): Promise<ScenarioSource[]>;
  parseFile(path: string): Promise<ScenarioSource[]>;
  parseModule(module: unknown, path?: string): ScenarioSource[];
}

export interface RunStore {
  dir: string;
  save(run: RunRecord): Promise<void>;
  get(id: string): Promise<RunRecord | null>;
  list(options?: { limit?: number; status?: RunStatus; runGroupId?: string }): Promise<RunRecord[]>;
  delete(id: string): Promise<boolean>;
  resolveId(prefix: string): Promise<string | null>;
}

export interface TestRunner {
  run(scenarios: TestScenario[], options?: RunOptions): Promise<RunRecord>;
  runSuite(name: string, scenarios: TestScenario[], options?: RunOptions): Promise<RunRecord>;
  cancel(runId: string): Promise<boolean>;
  activeRuns(): string[];
}
