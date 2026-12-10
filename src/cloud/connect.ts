import type { FhraqaConfig } from "@fhraqa/config";
import { AuthError, toErrorMessage } from "../utils/errors.js";
import { newId, nowIso, sleep } from "../utils/id.js";
import type { CloudClient, ConnectHandle, RemoteRunRequest } from "./types.js";

export interface ConnectDeps {
  client: CloudClient;
  config: FhraqaConfig;
  onJob: (job: RemoteRunRequest) => Promise<{ status: string; payload?: unknown }>;
  intervalMs?: number;
  onEvent?: (message: string) => void;
}

/**
 * Start a long-running local worker that polls the cloud for queued jobs.
 * The returned handle is available immediately; the poll loop runs in the
 * background and can be cancelled through `handle.stop()`.
 */
export async function connectWorker(deps: ConnectDeps): Promise<ConnectHandle> {
  const { client, onJob, intervalMs = 3000, onEvent } = deps;

  if (!client.isAuthenticated()) {
    throw new AuthError("Cannot connect worker: not authenticated", "Run fhraqa login first.");
  }

  const workerId = newId("worker");
  const startedAt = nowIso();
  const controller = new AbortController();
  let stopped = false;

  const emit = (message: string): void => {
    onEvent?.(message);
  };

  const handle: ConnectHandle = {
    workerId,
    endpoint: client.endpoint,
    startedAt,
    connected: true,
    processedJobs: 0,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      handle.connected = false;
      controller.abort();
      emit(`Worker ${workerId} stopped`);
    },
  };

  emit(`Worker ${workerId} connected to ${client.endpoint}`);

  const poll = async (): Promise<void> => {
    while (!stopped) {
      try {
        const jobs = await client.pullRunRequests();
        for (const job of jobs) {
          if (stopped) break;
          if (job.status !== "queued") continue;

          emit(`Worker ${workerId} processing job ${job.id}`);
          try {
            const result = await onJob(job);
            await client.updateJob(job.id, result.status, result.payload);
            handle.processedJobs += 1;
            emit(`Worker ${workerId} completed job ${job.id} (${result.status})`);
          } catch (error) {
            const message = toErrorMessage(error);
            emit(`Worker ${workerId} failed job ${job.id}: ${message}`);
            try {
              await client.updateJob(job.id, "failed", { error: message });
            } catch (updateError) {
              emit(`Worker ${workerId} could not update job ${job.id}: ${toErrorMessage(updateError)}`);
            }
          }
        }
      } catch (error) {
        // Transient poll failure: surface it and keep the worker alive.
        emit(`Worker ${workerId} poll failed: ${toErrorMessage(error)}`);
      }

      if (stopped) break;
      try {
        await sleep(intervalMs, controller.signal);
      } catch {
        // Aborted by stop() — exit the loop cleanly.
        break;
      }
    }
    handle.connected = false;
    emit(`Worker ${workerId} disconnected`);
  };

  void poll().catch((error: unknown) => {
    handle.connected = false;
    emit(`Worker ${workerId} stopped unexpectedly: ${toErrorMessage(error)}`);
  });

  return handle;
}
