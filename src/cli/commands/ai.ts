import { dirname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import type { BrowserPage, PageSnapshot } from "../../browser/types.js";
import type { TestScenario, TestStep } from "../../ai/types.js";
import type { RunRecord, StepExecution, TestExecution } from "../../engine/types.js";
import { FhraqaError, NotFoundError, toErrorMessage } from "../../utils/errors.js";
import { ensureDir, listFiles, readJson, readText, writeJson } from "../../utils/fs.js";
import { nowIso } from "../../utils/id.js";
import { banner, bullet, header, hint, keyValue, printJson, section, statusLabel, stepLine, table } from "../ui.js";
import { buildRuntime, resolveRun, type Runtime } from "../context.js";
import { HeuristicPlanner } from "../../ai/planner.js";
import { selectChangedSources } from "../../ai/selection.js";
import { exploreCommand, type ExploreOptions } from "./explore.js";

interface ConsoleRecord {
  type: string;
  text: string;
}

interface ArtifactInspection {
  consoleEntries: ConsoleRecord[];
  consoleErrors: number;
  consoleWarnings: number;
  networkFailures: number;
  snapshot?: PageSnapshot;
  files: string[];
}

type FailureCategory =
  | "locator"
  | "assertion"
  | "timeout"
  | "network"
  | "authentication"
  | "application"
  | "unknown";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (record) {
    const text = record.text ?? record.message;
    if (typeof text === "string") return text;
  }
  return null;
}

function collectConsole(value: unknown): ConsoleRecord[] {
  if (!Array.isArray(value)) return [];
  const entries: ConsoleRecord[] = [];
  for (const item of value) {
    const text = asText(item);
    if (!text) continue;
    const record = asRecord(item);
    entries.push({
      type: String(record?.type ?? record?.level ?? "log").toLowerCase(),
      text: text.slice(0, 300),
    });
  }
  return entries;
}

function inspectArtifacts(paths: string[]): ArtifactInspection {
  const result: ArtifactInspection = {
    consoleEntries: [],
    consoleErrors: 0,
    consoleWarnings: 0,
    networkFailures: 0,
    files: [],
  };
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readText(path);
    if (text === null) continue;
    result.files.push(path);

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }

    if (parsed !== undefined) {
      const record = asRecord(parsed);
      if (record) {
        if (typeof record.url === "string" && Array.isArray(record.elements)) {
          result.snapshot = parsed as PageSnapshot;
        }
        const data = asRecord(record.data);
        result.consoleEntries.push(
          ...collectConsole(record.consoleEntries ?? record.console ?? record.logs ?? data?.consoleEntries),
        );
        const network = record.networkEntries ?? record.network ?? data?.networkEntries ?? data?.network;
        if (Array.isArray(network)) {
          for (const item of network) {
            const entry = asRecord(item);
            if (entry && (entry.error || (typeof entry.status === "number" && entry.status >= 400))) {
              result.networkFailures += 1;
            }
          }
        }
      } else if (Array.isArray(parsed)) {
        result.consoleEntries.push(...collectConsole(parsed));
      }
    } else {
      for (const line of text.split(/\r?\n/)) {
        if (!/\b(error|warn(ing)?)\b/i.test(line)) continue;
        result.consoleEntries.push({
          type: /error/i.test(line) ? "error" : "warning",
          text: line.trim().slice(0, 300),
        });
      }
    }
  }
  result.consoleErrors = result.consoleEntries.filter((entry) => entry.type === "error").length;
  result.consoleWarnings = result.consoleEntries.filter((entry) => entry.type.startsWith("warn")).length;
  return result;
}

function emptySnapshot(url?: string): PageSnapshot {
  return {
    url: url ?? "",
    title: "",
    timestamp: nowIso(),
    elements: [],
    accessibilityTree: "",
    dom: "",
    frames: 0,
  };
}

async function resolveSnapshot(
  runtime: Runtime,
  paths: string[],
): Promise<{ snapshot: PageSnapshot; source: string }> {
  const direct = inspectArtifacts(paths).snapshot;
  if (direct) return { snapshot: direct, source: "step artifacts" };

  const candidates = listFiles(runtime.paths.artifactsDir)
    .filter((file) => /\.json$/i.test(file))
    .sort()
    .reverse()
    .slice(0, 50);
  for (const file of candidates) {
    const data = readJson<unknown>(file);
    const record = asRecord(data);
    if (record && typeof record.url === "string" && Array.isArray(record.elements)) {
      return { snapshot: data as PageSnapshot, source: file };
    }
  }
  return { snapshot: emptySnapshot(runtime.config.project.baseUrl), source: "no snapshot artifact" };
}

function failedStepOf(execution: TestExecution): StepExecution {
  const failed = execution.steps.find((step) => step.status === "failed");
  if (failed) return failed;
  return {
    index: 0,
    step: { kind: "note", instruction: execution.scenario.goal || execution.scenario.name },
    status: "failed",
    startedAt: execution.startedAt,
    finishedAt: execution.finishedAt ?? nowIso(),
    durationMs: 0,
    artifacts: [],
    attempts: 1,
    error: execution.error ?? "Test execution failed without a failed step.",
  };
}

async function findRun(runtime: Runtime, id?: string): Promise<RunRecord> {
  if (id) return resolveRun(runtime, id);
  const failed = await runtime.engine.store.list({ limit: 1, status: "failed" });
  if (failed.length > 0) return failed[0];
  const latest = await runtime.engine.store.list({ limit: 1 });
  if (latest.length > 0) return latest[0];
  throw new NotFoundError("Run", "Run `fhraqa test run` first, or pass --id <run-id>.");
}

function classifyFailure(
  error: string,
  step: TestStep,
  evidence: ArtifactInspection,
): { category: FailureCategory; confidence: number; rationale: string } {
  const text = `${error} ${step.instruction}`.toLowerCase();
  const result = (category: FailureCategory, confidence: number, rationale: string) => ({ category, confidence, rationale });
  if (/401|403|unauthoriz|forbidden|session expired|signed out/i.test(text)) {
    return result("authentication", 0.9, "Error text points to a missing or expired session.");
  }
  if (/net::|econnrefused|failed to fetch|socket|network|connection refused/i.test(text) || evidence.networkFailures > 0) {
    return result("network", 0.85, `Network evidence: ${evidence.networkFailures} failed request(s).`);
  }
  if (/timeout|timed out|deadline|waitfor/i.test(text)) {
    return result("timeout", 0.85, "Error text indicates a timeout while waiting for the page.");
  }
  if (step.kind === "assertion" || /assert|expected|actual|mismatch/i.test(text)) {
    return result("assertion", step.kind === "assertion" ? 0.9 : 0.6, "An assertion did not match the observed page state.");
  }
  if (step.kind === "action" && (("target" in step && Boolean(step.target)) || /locator|selector|not found|strict|stale|detach/i.test(text))) {
    return result("locator", 0.8, "An action could not resolve or interact with its target element.");
  }
  if (evidence.consoleErrors > 0) {
    return result("application", 0.6, `${evidence.consoleErrors} console error(s) were captured from the artifacts.`);
  }
  return result("unknown", 0.4, "No decisive signal found in the available evidence.");
}

export async function aiGenerateCommand(options: {
  task?: string;
  output?: string;
  suite?: string;
  json?: boolean;
  promptOnly?: boolean;
  fromResponse?: string;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const task = options.task?.trim();
  if (!task) {
    throw new FhraqaError("A --task description is required to generate a scenario.", {
      code: "INVALID_ARGUMENT",
      hint: "Example: fhraqa ai generate --task 'verify sign in with valid credentials'",
    });
  }
  const plannerRequest = {
    task,
    context: { baseUrl: runtime.config.project.baseUrl },
    maxSteps: runtime.config.ai.maxSteps,
  };

  if (options.promptOnly) {
    const planner = runtime.ai.planner;
    const request =
      planner instanceof HeuristicPlanner ? planner.buildCompletionRequest(plannerRequest) : null;
    if (!request) {
      throw new FhraqaError("The configured planner cannot render a prompt.", { code: "AI_PROMPT_UNAVAILABLE" });
    }
    if (options.json) {
      printJson({ system: request.system, prompt: request.prompt, jsonSchema: request.jsonSchema });
    } else {
      console.log(`# System\n${request.system}\n\n# User\n${request.prompt}`);
      hint("Send this to any model, then run: fhraqa ai generate --from-response <file> --task \"...\"");
    }
    return;
  }

  let planned: TestScenario;
  if (options.fromResponse) {
    const path = isAbsolute(options.fromResponse)
      ? options.fromResponse
      : join(runtime.paths.root, options.fromResponse);
    const response = readJson<unknown>(path);
    if (response === null) {
      throw new FhraqaError(`Could not read a JSON response from ${path}.`, {
        code: "NOT_FOUND",
        hint: "Save the model's JSON reply (goal, name, tags, steps) to a file first.",
      });
    }
    planned =
      runtime.ai.planner instanceof HeuristicPlanner
        ? runtime.ai.planner.fromModelOutput(response, task, runtime.config.ai.maxSteps)
        : await runtime.ai.planner.plan(plannerRequest);
    if (!options.json) hint(`Normalized the model response from ${path}.`);
  } else {
    planned = await runtime.ai.planner.plan(plannerRequest);
  }
  const tags = [
    ...new Set([...planned.tags, ...(options.suite ? [options.suite, `suite:${options.suite}`] : [])]),
  ];
  const scenario: TestScenario = {
    ...planned,
    tags,
    ...(options.suite ? { metadata: { ...(planned.metadata ?? {}), suite: options.suite } } : {}),
  };
  const target = options.output
    ? isAbsolute(options.output)
      ? options.output
      : join(runtime.paths.root, options.output)
    : join(runtime.paths.testsDir, `${scenario.id}.test.json`);
  ensureDir(dirname(target));
  writeJson(target, scenario);

  if (options.json) {
    printJson({ scenario, path: target });
    return;
  }

  console.log(banner());
  header("AI generated scenario");
  keyValue([
    ["id", scenario.id],
    ["name", scenario.name],
    ["goal", scenario.goal],
    ["tags", scenario.tags.join(", ") || "—"],
    ["path", target],
  ]);
  section("Steps");
  for (const [index, step] of scenario.steps.entries()) {
    stepLine(index + 1, "passed", `${pc.bold(step.kind)}  ${step.instruction}`);
  }
  hint(`Run it with: fhraqa test run ${scenario.id}`);
}

export async function aiAnalyzeCommand(options: { id?: string; json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const run = await findRun(runtime, options.id);
  const failures = [];

  for (const execution of run.executions) {
    if (execution.status !== "failed") continue;
    const failedStep = failedStepOf(execution);
    const step = failedStep.step;
    const error = failedStep.error ?? execution.error ?? "Test step failed";
    const artifactPaths = [...new Set([...failedStep.artifacts, ...run.artifacts])];
    const inspection = inspectArtifacts(artifactPaths);
    if (!inspection.snapshot) {
      const found = await resolveSnapshot(runtime, artifactPaths);
      inspection.snapshot = found.snapshot;
      if (found.source !== "no snapshot artifact") inspection.files.push(found.source);
    }

    const investigation = await runtime.ai.failureInvestigator.investigate({
      step,
      error,
      ...(inspection.snapshot ? { snapshot: inspection.snapshot } : {}),
      ...(inspection.consoleEntries.length > 0 ? { logs: inspection.consoleEntries } : {}),
    });
    const classification = classifyFailure(error, step, inspection);
    const extraEvidence = [
      `Failing step: ${step.instruction}`,
      `Console errors: ${inspection.consoleErrors}; console warnings: ${inspection.consoleWarnings}`,
      `Network failures: ${inspection.networkFailures}`,
      ...inspection.files.map((file) => `Artifact: ${file}`),
    ];

    failures.push({
      executionId: execution.id,
      scenarioId: execution.scenario.id,
      scenarioName: execution.scenario.name,
      status: execution.status,
      stepIndex: failedStep.index,
      step: { kind: step.kind, instruction: step.instruction, ...("target" in step ? { target: step.target } : {}) },
      error,
      classification,
      evidence: {
        error,
        failingStep: `${failedStep.index + 1}: ${step.instruction}`,
        consoleErrors: inspection.consoleErrors,
        consoleWarnings: inspection.consoleWarnings,
        networkFailures: inspection.networkFailures,
        artifactCount: inspection.files.length,
        artifacts: inspection.files,
      },
      investigation: {
        summary: investigation.summary,
        likelyCauses: investigation.likelyCauses,
        evidence: [...new Set([...investigation.evidence, ...extraEvidence])],
        recommendedFixes: investigation.recommendedFixes,
      },
    });
  }

  if (options.json) {
    printJson({
      runId: run.id,
      status: run.status,
      failures,
      message: failures.length === 0 ? "This run has no failed executions." : undefined,
    });
    return;
  }

  header(`AI failure analysis ${run.id}`);
  keyValue([
    ["run status", statusLabel(run.status)],
    ["failed executions", failures.length],
  ]);
  if (failures.length === 0) {
    console.log(pc.gray("\n  No failed executions in this run; there is nothing to investigate."));
    return;
  }

  table(
    ["Test", "Step", "Category", "Console errors", "Network failures"],
    failures.map((failure) => [
      failure.scenarioName,
      failure.stepIndex + 1,
      failure.classification.category,
      failure.evidence.consoleErrors,
      failure.evidence.networkFailures,
    ]),
  );

  for (const failure of failures) {
    section(`Failed: ${failure.scenarioName}`);
    console.log(`  ${pc.red("failed")}  step ${failure.stepIndex + 1} [${failure.step.kind}] ${failure.step.instruction}`);
    console.log(`  ${pc.gray("error")}  ${failure.error}`);
    console.log(
      pc.gray(
        `  classification: ${failure.classification.category} (${failure.classification.confidence.toFixed(2)}) — ${failure.classification.rationale}`,
      ),
    );
    console.log(
      pc.gray(
        `  evidence: console ${failure.evidence.consoleErrors} error(s), ${failure.evidence.consoleWarnings} warning(s); network ${failure.evidence.networkFailures} failure(s); ${failure.evidence.artifactCount} artifact(s)`,
      ),
    );
    console.log(`\n  ${pc.bold(failure.investigation.summary)}`);
    for (const cause of failure.investigation.likelyCauses) bullet(cause);
    section("Recommended fixes");
    for (const fix of failure.investigation.recommendedFixes) bullet(fix);
  }
}

interface ApplyResult {
  applied: boolean;
  note: string;
}

function findScenarioDocument(doc: unknown, scenarioId: string): { steps: unknown[] } | null {
  const candidates: unknown[] = Array.isArray(doc) ? doc : [doc];
  const outer = asRecord(doc);
  if (outer && Array.isArray(outer.scenarios)) candidates.push(...outer.scenarios);
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (record?.id === scenarioId && Array.isArray(record.steps)) return { steps: record.steps };
  }
  return null;
}

async function applyRepair(
  runtime: Runtime,
  scenarioId: string,
  stepIndex: number,
  suggestion: string,
): Promise<ApplyResult> {
  const sources = await runtime.engine.parser.parseAll();
  const match = sources.find(
    (source) => source.scenario.id === scenarioId && source.path?.toLowerCase().endsWith(".json"),
  );
  const path = match?.path ?? join(runtime.paths.testsDir, `${scenarioId}.json`);
  const doc = readJson<unknown>(path);
  if (doc === null) {
    return { applied: false, note: `No JSON definition found at ${path}; the original file was left untouched.` };
  }
  const scenario = findScenarioDocument(doc, scenarioId);
  if (!scenario) {
    return { applied: false, note: `Scenario ${scenarioId} was not found in ${path}; nothing was changed.` };
  }
  const step = asRecord(scenario.steps[stepIndex]);
  if (!step) {
    return { applied: false, note: `Step ${stepIndex + 1} was not found in ${path}; nothing was changed.` };
  }
  if (step.kind !== "action") {
    return { applied: false, note: `Step ${stepIndex + 1} is not an action; only action targets are updated.` };
  }
  step.target = suggestion;
  writeJson(path, doc);
  return {
    applied: true,
    note: `Updated only the action target of step ${stepIndex + 1} in ${path}. Expectations were preserved.`,
  };
}

export async function aiRepairCommand(options: {
  id?: string;
  output?: string;
  apply?: boolean;
  json?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const run = await findRun(runtime, options.id);
  const execution = run.executions.find((entry) => entry.status === "failed");
  if (!execution) {
    throw new FhraqaError(`Run ${run.id} has no failed execution to repair.`, {
      code: "NO_FAILURE",
      hint: "Pass --id for a failed run, or run `fhraqa ai analyze` first.",
    });
  }
  const failedStep = failedStepOf(execution);
  const step = failedStep.step;
  const original =
    ("target" in step && typeof step.target === "string" ? step.target : "") ||
    failedStep.actionResult?.target ||
    "";
  const artifactPaths = [...new Set([...failedStep.artifacts, ...run.artifacts])];
  const { snapshot, source } = await resolveSnapshot(runtime, artifactPaths);

  // Locator recovery scores the provided snapshot; the page is only a type-level
  // dependency here, so a minimal adapter avoids launching an unnecessary browser.
  const page = {
    snapshot: async () => snapshot,
    findElement: async () => null,
  } as unknown as BrowserPage;

  let recoveryError: string | undefined;
  let recovery: Awaited<ReturnType<typeof runtime.ai.locatorRecovery.recover>> = null;
  try {
    recovery = await runtime.ai.locatorRecovery.recover(page, original, snapshot, step.instruction);
  } catch (error) {
    recoveryError = toErrorMessage(error);
  }
  const suggestion = recovery?.selector ?? recovery?.ref ?? original;
  const reasoning = recovery
    ? `${recovery.reasoning} Snapshot source: ${source}.`
    : `No confident replacement found (${source})${recoveryError ? `: ${recoveryError}` : ""}; original locator retained for human review.`;

  const proposal = {
    runId: run.id,
    scenarioId: execution.scenario.id,
    stepIndex: failedStep.index,
    original,
    suggestion,
    reasoning,
    requiresHumanReview: true,
    preservesExpectations: true,
    confidence: recovery?.confidence ?? 0,
  };

  const target = options.output
    ? isAbsolute(options.output)
      ? options.output
      : join(runtime.paths.root, options.output)
    : join(runtime.paths.localDir, "repairs", `${run.id}.json`);
  ensureDir(dirname(target));
  writeJson(target, proposal);

  const applied: ApplyResult = options.apply
    ? await applyRepair(runtime, proposal.scenarioId, proposal.stepIndex, suggestion)
    : { applied: false, note: "--apply was not passed; the original definition was not modified." };

  if (options.json) {
    printJson({ proposal, path: target, applied: applied.applied, note: applied.note });
    return;
  }

  header(`AI repair proposal ${run.id}`);
  keyValue([
    ["path", target],
    ["scenario", proposal.scenarioId],
    ["step", proposal.stepIndex + 1],
    ["original", original || "—"],
    ["suggested", suggestion || "—"],
    ["confidence", proposal.confidence.toFixed(2)],
    ["requires human review", "yes"],
    ["expectations preserved", "yes"],
  ]);
  section("Reasoning");
  console.log(`  ${proposal.reasoning}`);
  section("Apply");
  console.log(`  ${applied.applied ? pc.green("✔") : pc.yellow("•")} ${applied.note}`);
  hint("Expectations, assertions and all non-target fields were left unchanged.");
  if (!options.apply) hint("Re-run with --apply to write the suggested target into the definition JSON.");
}

export async function aiSelectCommand(options: {
  base?: string;
  budget?: string;
  json?: boolean;
}): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const sources = await runtime.engine.parser.parseAll();
  if (sources.length === 0) {
    throw new FhraqaError("No test scenarios to select from.", { code: "NOT_FOUND", hint: "Run `fhraqa ai generate` or add YAML definitions." });
  }
  const result = selectChangedSources(sources, {
    cwd: runtime.paths.root,
    base: options.base,
    budget: options.budget !== undefined ? Number(options.budget) : undefined,
  });

  if (options.json) {
    printJson({
      base: result.base,
      changedFiles: result.changedFiles,
      fallback: result.fallback,
      reason: result.reason,
      selected: result.scores.filter((entry) => result.selected.some((source) => source.scenario.id === entry.id)),
    });
    return;
  }

  header("AI test selection");
  keyValue([
    ["base", result.base],
    ["changed files", result.changedFiles.length],
    ["selected", result.selected.length],
    ["fallback", result.fallback ? pc.yellow("yes") : "no"],
  ]);
  console.log(`\n  ${result.reason}`);
  if (result.scores.length > 0) {
    table(
      ["ID", "Name", "Score", "Why"],
      result.scores.map((entry) => [
        entry.id,
        entry.name,
        entry.score,
        entry.reasons.join("; ") || "—",
      ]),
    );
  }
  for (const file of result.changedFiles.slice(0, 10)) hint(`changed: ${file}`);
  if (result.selected.length > 0) hint(`Run them: fhraqa test run --changed${options.base ? ` ${options.base}` : ""}`);
}

export async function aiExploreCommand(options: {
  url?: string;
  task?: string;
  maxSteps?: string;
  headed?: boolean;
  json?: boolean;
  saveScenario?: boolean;
  email?: string;
  password?: string;
}): Promise<void> {
  if (!options.task?.trim()) {
    throw new FhraqaError("A --task description is required for exploration.", {
      code: "INVALID_ARGUMENT",
      hint: "Example: fhraqa ai explore --task 'find broken links in the checkout flow'",
    });
  }
  const delegated: ExploreOptions = {
    ...(options.url ? { url: options.url } : {}),
    task: options.task,
    ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
    ...(options.headed ? { headed: options.headed } : {}),
    ...(options.json ? { json: options.json } : {}),
    ...(options.saveScenario ? { saveScenario: options.saveScenario } : {}),
    ...(options.email ? { email: options.email } : {}),
    ...(options.password ? { password: options.password } : {}),
  };
  await exploreCommand(delegated);
}

export function registerAi(program: Command): void {
  const ai = program.command("ai").description("Generate, analyze and repair tests with AI assistance");

  ai
    .command("generate")
    .description("Generate a test scenario from a natural-language task")
    .option("--task <task>", "what the scenario should verify")
    .option("-o, --output <path>", "where to write the scenario JSON")
    .option("--suite <name>", "tag the scenario with this suite")
    .option("--prompt-only", "print the planner prompt instead of calling a model")
    .option("--from-response <file>", "normalize a JSON reply produced by any model")
    .option("--json", "machine-readable output")
    .action(aiGenerateCommand);

  ai
    .command("analyze")
    .description("Investigate failed executions using AI evidence")
    .option("--id <run-id>", "run to analyze (defaults to the latest failed run)")
    .option("--json", "machine-readable output")
    .action(aiAnalyzeCommand);

  ai
    .command("repair")
    .description("Propose a corrected locator for a failed step")
    .option("--id <run-id>", "failed run to repair (defaults to the latest failed run)")
    .option("-o, --output <path>", "where to write the repair proposal JSON")
    .option("--apply", "update the action target in the definition JSON")
    .option("--json", "machine-readable output")
    .action(aiRepairCommand);

  ai
    .command("select")
    .description("Select the tests most likely to catch regressions from the current git diff")
    .option("--base <ref>", "base branch, tag or commit to diff against")
    .option("--budget <n>", "soft cap on the number of selected tests")
    .option("--json", "machine-readable output")
    .action(aiSelectCommand);

  ai
    .command("explore")
    .description("Autonomously explore an application (alias of `fhraqa explore`)")
    .requiredOption("--task <task>", "natural-language exploration goal")
    .option("-u, --url <url>", "starting URL (defaults to project.baseUrl)")
    .option("--max-steps <n>", "maximum interaction steps")
    .option("--headed", "run with a visible browser window")
    .option("--email <email>", "sign in with this email before exploring")
    .option("--password <password>", "sign-in password (or set FHRAQA_TEST_PASSWORD)")
    .option("--save-scenario", "persist the observed path as a reusable test scenario")
    .option("--json", "machine-readable output")
    .action(aiExploreCommand);
}
