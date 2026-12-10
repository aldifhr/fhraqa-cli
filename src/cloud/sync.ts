import { join } from "node:path";
import type { FhraqaConfig } from "@fhraqa/config";
import type { RunRecord, ScenarioSource, TestParser, RunStore } from "../engine/types.js";
import { FhraqaError, toErrorMessage } from "../utils/errors.js";
import { readJson, writeJson } from "../utils/fs.js";
import { nowIso } from "../utils/id.js";
import { SETTINGS_FILE } from "../utils/paths.js";
import type { CloudClient, SyncChange, SyncResult } from "./types.js";

export interface SyncDeps {
  client: CloudClient;
  parser: TestParser;
  store: RunStore;
  config: FhraqaConfig;
  projectRoot: string;
}

function extractScenarioId(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const nested = obj.scenario && typeof obj.scenario === "object" ? (obj.scenario as Record<string, unknown>) : null;
  for (const candidate of [obj.id, nested?.id]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
  }
  return null;
}

function safeFileName(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "scenario";
}

function recordCount(changes: SyncChange[], action: SyncChange["action"]): number {
  return changes.filter((change) => change.action === action).length;
}

export async function syncProject(deps: SyncDeps): Promise<SyncResult> {
  const { client, parser, store, config, projectRoot } = deps;
  const changes: SyncChange[] = [];

  // 1. Parse local scenarios and push them to the cloud.
  let localScenarios: ScenarioSource[];
  try {
    localScenarios = await parser.parseAll({
      dir: config.tests.dir,
      pattern: config.tests.pattern,
      baseDir: projectRoot,
    });
  } catch (error) {
    throw new FhraqaError(`Scenario sync failed: cannot parse local scenarios: ${toErrorMessage(error)}`, {
      code: "SYNC_ERROR",
    });
  }

  let pushChanges: SyncChange[];
  try {
    pushChanges = await client.pushScenarios(localScenarios.map((source) => source.scenario));
  } catch (error) {
    throw new FhraqaError(`Scenario sync failed: ${toErrorMessage(error)}`, { code: "SYNC_ERROR" });
  }
  if (pushChanges.length > 0) {
    changes.push(...pushChanges);
  } else {
    // Older servers may not report per-item changes; assume everything was pushed.
    for (const source of localScenarios) {
      changes.push({ type: "scenario", id: source.scenario.id || source.id, action: "push" });
    }
  }

  // 2. Pull remote scenarios that are not already present locally.
  const localIds = new Set<string>();
  for (const source of localScenarios) {
    localIds.add(source.id);
    localIds.add(source.scenario.id);
  }

  let remoteScenarios: unknown[];
  try {
    remoteScenarios = await client.pullScenarios();
  } catch (error) {
    throw new FhraqaError(`Scenario sync failed: ${toErrorMessage(error)}`, { code: "SYNC_ERROR" });
  }
  for (const remote of remoteScenarios) {
    const id = extractScenarioId(remote);
    if (!id) {
      changes.push({ type: "scenario", id: "", action: "skipped", reason: "Remote scenario has no id" });
      continue;
    }
    if (localIds.has(id)) {
      changes.push({ type: "scenario", id, action: "skipped", reason: "Already present locally" });
      continue;
    }
    const target = join(projectRoot, ".fhraqa", "imported", `${safeFileName(id)}.json`);
    try {
      writeJson(target, remote);
    } catch (error) {
      throw new FhraqaError(`Scenario sync failed: cannot write imported scenario ${id}: ${toErrorMessage(error)}`, {
        code: "SYNC_ERROR",
      });
    }
    localIds.add(id);
    changes.push({ type: "scenario", id, action: "pull" });
  }

  // 3. Push all locally stored runs and count them as "run" push changes.
  let runs: RunRecord[];
  try {
    runs = await store.list();
  } catch (error) {
    throw new FhraqaError(`Scenario sync failed: cannot list local runs: ${toErrorMessage(error)}`, {
      code: "SYNC_ERROR",
    });
  }
  for (const run of runs) {
    try {
      await client.pushRun(run);
    } catch (error) {
      throw new FhraqaError(`Scenario sync failed while pushing run ${run.id}: ${toErrorMessage(error)}`, {
        code: "SYNC_ERROR",
      });
    }
    changes.push({ type: "run", id: run.id, action: "push" });
  }

  // 4. Persist the sync timestamp for `cloud status`.
  const syncedAt = nowIso();
  const settingsRaw = readJson<unknown>(SETTINGS_FILE);
  const settings =
    settingsRaw && typeof settingsRaw === "object" && !Array.isArray(settingsRaw)
      ? (settingsRaw as Record<string, unknown>)
      : {};
  writeJson(SETTINGS_FILE, { ...settings, lastSyncAt: syncedAt });

  return {
    pushed: recordCount(changes, "push"),
    pulled: recordCount(changes, "pull"),
    skipped: recordCount(changes, "skipped"),
    changes,
    syncedAt,
  };
}
