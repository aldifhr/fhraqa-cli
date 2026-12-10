import { toErrorMessage } from "../utils/errors.js";
import { nowIso, sleep } from "../utils/id.js";
import type { RetryPolicy, TestExecution } from "./types.js";

export interface RetryResult<T> {
  value: T;
  attempts: number;
  lastError?: unknown;
}

/**
 * Build the minimal execution object handed to a policy's `shouldRetry`
 * callback. The callback only needs status/error/attempt information.
 */
function syntheticExecution(error: unknown, attempts: number): TestExecution {
  const now = nowIso();
  return {
    id: "",
    scenario: {
      id: "",
      name: "",
      goal: "",
      tags: [],
      steps: [],
      source: "imported",
      createdAt: now,
    },
    status: "failed",
    steps: [],
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    attempts,
    error: error === undefined ? undefined : toErrorMessage(error),
  };
}

/**
 * Run `fn` up to `retries + 1` times. A retry happens only when `fn` throws or
 * when `isSuccess` rejects the returned value. On exhaustion the last value
 * (or `undefined` when every attempt threw) is returned alongside `lastError`
 * so callers can decide how to handle the failure.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policy: RetryPolicy,
  isSuccess?: (value: T) => boolean,
): Promise<RetryResult<T>> {
  const retries = Math.max(0, Math.floor(policy.retries ?? 0));
  const delay = Math.max(0, policy.delayMs ?? 0);
  let lastError: unknown;
  let lastValue: T | undefined;
  let attempts = 0;

  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    attempts = attempt;
    try {
      const value = await fn(attempt);
      lastValue = value;
      if (!isSuccess || isSuccess(value)) return { value, attempts };
      lastError = new Error(`Attempt ${attempt} did not satisfy the success condition`);
    } catch (error) {
      lastError = error;
    }

    if (attempt > retries) break;
    if (policy.shouldRetry) {
      let retry = false;
      try {
        retry = policy.shouldRetry(syntheticExecution(lastError, attempts));
      } catch {
        retry = false;
      }
      if (!retry) break;
    }
    if (delay > 0) await sleep(delay);
  }

  return { value: lastValue as T, attempts, lastError };
}

export default withRetry;
