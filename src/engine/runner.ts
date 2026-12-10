import type {
  ActionName,
  ActionResult,
  BrowserAction,
  BrowserLaunchOptions,
  BrowserPage,
  BrowserSession,
  PageSnapshot,
} from "../browser/types.js";
import type {
  ActionStep,
  AssertionOutcome,
  AssertionStep,
  FailureInvestigation,
  TestScenario,
  TestStep,
} from "../ai/types.js";
import { join } from "node:path";
import type { RuntimeContext } from "../runtime/context.js";
import { toErrorMessage } from "../utils/errors.js";
import { writeJson } from "../utils/fs.js";
import { elapsed, newId, nowIso, sleep } from "../utils/id.js";
import { log, symbols } from "../utils/logger.js";
import { evaluateSimpleAssertion, inferAssertion } from "./assertions.js";
import { withRetry } from "./retry.js";
import type {
  AssertionExecution,
  RunProgressEvent,
  RunProgressEventType,
  RunRecord,
  RunOptions,
  RunStore,
  RetryPolicy,
  StepExecution,
  TestExecution,
  TestRunner,
} from "./types.js";

const ACTION_NAMES = new Set<ActionName>([
  "navigate", "click", "dblclick", "type", "fill", "select", "scroll", "hover",
  "press", "check", "uncheck", "screenshot", "wait", "evaluate",
  "upload", "download", "mock", "unmock", "saveAuth", "loadAuth",
  "goBack", "goForward", "refresh", "cookie", "header", "localStorage", "dialog",
  "waitForUrl", "checkPageContains", "checkPageDoesNotContain", "rightClick",
  "focus", "blur", "keyDown", "keyUp",
]);

const SECRET_KEY = /(key|token|secret|password|credential|authorization)/i;

function configSnapshot(config: unknown): Record<string, unknown> {
  const seen = new WeakSet<object>();
  const clean = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) return value.map(clean);
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) continue;
      result[key] = clean(nested);
    }
    return result;
  };
  return clean(config) as Record<string, unknown>;
}

/**
 * Resolve a navigation target against the configured base URL. Absolute URLs
 * and non-HTTP schemes are kept as-is; `/path` and `path` become full URLs.
 */
export function resolveNavigateTarget(target: string | undefined, baseUrl: string | undefined): string | undefined {
  if (!target || !baseUrl) return target;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target;
  try {
    return new URL(target, baseUrl).toString();
  } catch {
    return target;
  }
}

function toBrowserAction(name: string, args: Record<string, unknown>): BrowserAction {
  const action: BrowserAction = {
    name: ACTION_NAMES.has(name as ActionName) ? (name as ActionName) : "click",
  };
  if (typeof args.target === "string") action.target = args.target;
  if (typeof args.value === "string") action.value = args.value;
  if (typeof args.key === "string") action.key = args.key;
  if (typeof args.amount === "number") action.amount = args.amount;
  if (typeof args.timeout === "number") action.timeout = args.timeout;
  if (typeof args.force === "boolean") action.force = args.force;
  if (args.direction === "up" || args.direction === "down" ||
      args.direction === "left" || args.direction === "right") {
    action.direction = args.direction;
  }
  return action;
}

function fallbackAction(step: ActionStep, snapshot?: PageSnapshot): BrowserAction {
  const instruction = step.instruction.toLowerCase();
  let name: ActionName = "click";
  if (/\b(navigate|go to|goto|open|visit|load)\b/.test(instruction)) name = "navigate";
  else if (/\b(double.?click|dblclick)\b/.test(instruction)) name = "dblclick";
  else if (/\b(type|enter|input)\b/.test(instruction)) name = "type";
  else if (/\bfill\b/.test(instruction)) name = "fill";
  else if (/\b(press|keypress|keyboard)\b/.test(instruction)) name = "press";
  else if (/\bselect\b/.test(instruction)) name = "select";
  else if (/\buncheck\b/.test(instruction)) name = "uncheck";
  else if (/\bcheck\b/.test(instruction)) name = "check";
  else if (/\bhover\b/.test(instruction)) name = "hover";
  else if (/\bscroll\b/.test(instruction)) name = "scroll";
  else if (/\bscreenshot\b/.test(instruction)) name = "screenshot";
  else if (/\bwait\b/.test(instruction)) name = "wait";
  else if (/\bevaluate\b/.test(instruction)) name = "evaluate";

  const args: Record<string, unknown> = {};
  if (step.target) args.target = step.target;
  if (step.value !== undefined) args.value = step.value;
  if (step.key) args.key = step.key;
  if (step.action && ACTION_NAMES.has(step.action as ActionName)) name = step.action as ActionName;

  if (name === "navigate" && typeof args.target !== "string") {
    const url = /(https?:\/\/\S+|\/(?:[\w.-]+\/?)+)/.exec(step.instruction);
    if (url) args.target = url[1];
    else if (snapshot?.url) args.target = snapshot.url;
  }
  return toBrowserAction(name, args);
}

/**
 * Race a promise against a timeout. The original promise always gets a
 * rejection handler so a late failure can never become an unhandled rejection.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Operation timed out after ${ms}ms`));
    }, ms);
    function onAbort(): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    promise.then(
      (value) => { if (!settled) { settled = true; cleanup(); resolve(value); } },
      (error: unknown) => { if (!settled) { settled = true; cleanup(); reject(error); } },
    );
  });
}

function emptySnapshot(): PageSnapshot {
  return {
    url: "",
    title: "",
    timestamp: nowIso(),
    elements: [],
    accessibilityTree: "",
    dom: "",
    frames: 0,
  };
}

export class DefaultTestRunner implements TestRunner {
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly ctx: RuntimeContext & { store: RunStore }) {}

  async run(scenarios: TestScenario[], options: RunOptions = {}): Promise<RunRecord> {
    return this.runInternal(scenarios, options, "single");
  }

  async runSuite(name: string, scenarios: TestScenario[], options: RunOptions = {}): Promise<RunRecord> {
    return this.runInternal(scenarios, options, "suite", name);
  }

  async cancel(runId: string): Promise<boolean> {
    const controller = this.controllers.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  activeRuns(): string[] {
    return [...this.controllers.keys()];
  }

  private async runInternal(
    scenarios: TestScenario[],
    options: RunOptions,
    mode: RunRecord["mode"],
    suite?: string,
  ): Promise<RunRecord> {
    const runId = newId("run");
    const createdAt = nowIso();
    const baseUrl = options.baseUrl ?? this.ctx.config.project.baseUrl;
    const run: RunRecord = {
      id: runId,
      status: "running",
      mode,
      ...(suite ? { suite } : {}),
      ...(options.label ? { label: options.label } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(options.runGroupId ? { runGroupId: options.runGroupId } : {}),
      createdAt,
      updatedAt: createdAt,
      executions: [],
      summary: { total: scenarios.length, passed: 0, failed: 0, skipped: 0, durationMs: 0 },
      artifacts: [],
      configSnapshot: configSnapshot(this.ctx.config),
    };

    const controller = new AbortController();
    const combined = new AbortController();
    const relay = (): void => {
      if (!combined.signal.aborted) combined.abort();
    };
    const onInternal = (): void => relay();
    const onExternal = (): void => relay();
    controller.signal.addEventListener("abort", onInternal, { once: true });
    options.signal?.addEventListener("abort", onExternal, { once: true });
    if (options.signal?.aborted) relay();
    this.controllers.set(runId, controller);

    try {
      await this.ctx.store.save(run);
      this.writeProgress(run);
      this.progress(run, options, "run-start", `Run started with ${scenarios.length} test(s)`, {
        data: { mode, suite, total: scenarios.length },
      });
      log.info(`${symbols.run} ${suite ? `Suite ${suite}` : "Run"} started (${scenarios.length} test${scenarios.length === 1 ? "" : "s"})`);

      const parallel = Math.max(
        1,
        Math.min(
          Math.floor(options.parallel ?? this.ctx.config.execution.parallel) || 1,
          scenarios.length,
        ),
      );

      if (parallel <= 1) {
        for (const scenario of scenarios) {
          if (combined.signal.aborted) break;
          this.progress(run, options, "test-start", `Starting test: ${scenario.name}`, { testId: scenario.id });
          log.debug(`Starting test ${scenario.name} (${scenario.id})`);

          const execution = await this.executeWithRetries(scenario, run, options, combined.signal);
          run.executions.push(execution);
          this.updateSummary(run);
          run.updatedAt = nowIso();
          if (combined.signal.aborted) run.status = "cancelled";
          await this.ctx.store.save(run);
      this.writeProgress(run);

          this.progress(run, options, "test-end", `Test ${execution.status}: ${scenario.name}`, {
            testId: execution.id,
            data: { status: execution.status, attempts: execution.attempts },
          });
          log.info(
            `  ${execution.status === "passed" ? symbols.pass : execution.status === "failed" ? symbols.fail : symbols.skip} ` +
            `${scenario.name} (${execution.status}${execution.attempts > 1 ? `, ${execution.attempts} attempts` : ""})`,
          );

          if (combined.signal.aborted) break;
          if (execution.status === "failed" && this.ctx.config.execution.stopOnFirstFailure) break;
        }
      } else {
        // Bounded worker pool. Each test owns its browser session, so tests are
        // isolated; run-record writes are serialized to avoid file races.
        const executions: Array<TestExecution | undefined> = new Array(scenarios.length);
        let nextIndex = 0;
        let stop = false;
        let saveChain: Promise<void> = Promise.resolve();
        log.info(`${symbols.run} Running with ${parallel} parallel workers`);

        const persist = (): Promise<void> => {
          saveChain = saveChain
            .then(() => this.ctx.store.save(run))
            .then(() => this.writeProgress(run))
            .catch((error: unknown) => log.debug(`Run save failed: ${toErrorMessage(error)}`));
          return saveChain;
        };

        const worker = async (): Promise<void> => {
          while (!combined.signal.aborted && !stop) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= scenarios.length) return;
            const scenario = scenarios[index]!;
            this.progress(run, options, "test-start", `Starting test: ${scenario.name}`, { testId: scenario.id });

            const execution = await this.executeWithRetries(scenario, run, options, combined.signal);
            executions[index] = execution;
            run.executions = executions.filter((entry): entry is TestExecution => Boolean(entry));
            this.updateSummary(run);
            run.updatedAt = nowIso();
            if (combined.signal.aborted) run.status = "cancelled";
            await persist();

            this.progress(run, options, "test-end", `Test ${execution.status}: ${scenario.name}`, {
              testId: execution.id,
              data: { status: execution.status, attempts: execution.attempts },
            });
            log.info(
              `  ${execution.status === "passed" ? symbols.pass : execution.status === "failed" ? symbols.fail : symbols.skip} ` +
              `${scenario.name} (${execution.status}${execution.attempts > 1 ? `, ${execution.attempts} attempts` : ""})`,
            );
            if (execution.status === "failed" && this.ctx.config.execution.stopOnFirstFailure) stop = true;
          }
        };

        await Promise.all(Array.from({ length: parallel }, () => worker()));
        await saveChain;
      }

      const finishedAt = nowIso();
      run.finishedAt = finishedAt;
      run.updatedAt = finishedAt;
      this.updateSummary(run);
      run.status = combined.signal.aborted
        ? "cancelled"
        : run.summary.failed > 0
          ? "failed"
          : "passed";
      await this.ctx.store.save(run);
      this.writeProgress(run);
      this.progress(run, options, "run-end", `Run ${run.status}`, { data: { summary: run.summary } });
      log.info(`${run.status === "passed" ? symbols.pass : run.status === "failed" ? symbols.fail : symbols.skip} Run ${run.status}`);
      return run;
    } catch (error) {
      // Only fatal setup/persistence errors reach here. Always persist first.
      run.status = combined.signal.aborted ? "cancelled" : "failed";
      run.finishedAt = nowIso();
      run.updatedAt = run.finishedAt;
      this.updateSummary(run);
      try {
        await this.ctx.store.save(run);
      this.writeProgress(run);
      } catch (saveError) {
        log.debug(`Failed to persist failed run: ${toErrorMessage(saveError)}`);
      }
      this.progress(run, options, "run-end", `Run ended with error: ${toErrorMessage(error)}`);
      if (combined.signal.aborted) return run;
      throw error;
    } finally {
      controller.signal.removeEventListener("abort", onInternal);
      options.signal?.removeEventListener("abort", onExternal);
      this.controllers.delete(runId);
    }
  }

  private async executeWithRetries(
    scenario: TestScenario,
    run: RunRecord,
    options: RunOptions,
    signal: AbortSignal,
  ): Promise<TestExecution> {
    const retries = options.retries ?? this.ctx.config.execution.retries;
    const delayMs = options.retryDelay ?? this.ctx.config.execution.retryDelay;
    const policy: RetryPolicy = {
      retries,
      delayMs,
      shouldRetry: (execution) => execution.status === "failed",
    };
    const { value } = await withRetry(
      (attempt) => this.executeScenario(scenario, run, options, signal, attempt),
      policy,
      (execution) => execution.status !== "failed",
    );
    if (!value) {
      return {
        id: newId("test"),
        scenario,
        status: "failed",
        steps: [],
        startedAt: nowIso(),
        durationMs: 0,
        attempts: 1,
        error: "Scenario execution produced no result",
      };
    }
    return value;
  }

  private async executeScenario(
    scenario: TestScenario,
    run: RunRecord,
    options: RunOptions,
    signal: AbortSignal,
    attempt: number,
  ): Promise<TestExecution> {
    const startedAt = nowIso();
    const execution: TestExecution = {
      id: newId("test"),
      scenario,
      status: "running",
      steps: [],
      startedAt,
      durationMs: 0,
      attempts: attempt,
    };
    let session: BrowserSession | undefined;
    let page: BrowserPage | undefined;
    let lastSnapshot: PageSnapshot | undefined;

    try {
      if (signal.aborted) {
        execution.status = "cancelled";
        return execution;
      }
      session = await this.ctx.browser.session(this.launchOptions(options), this.ctx.paths.artifactsDir);
      const context = await session.context();
      page = await context.newPage();

      const baseUrl = options.baseUrl ?? this.ctx.config.project.baseUrl;
      if (baseUrl) {
        try {
          await withTimeout(page.navigate(baseUrl), this.timeoutMs(options), signal);
        } catch (error) {
          log.debug(`Could not navigate to base URL ${baseUrl}: ${toErrorMessage(error)}`);
        }
      }

      for (let index = 0; index < scenario.steps.length; index += 1) {
        if (signal.aborted) {
          execution.status = "cancelled";
          break;
        }
        const step = scenario.steps[index];
        const { stepExecution, snapshot } = await this.executeStep(
          page, step, index, run, execution, options, signal,
        );
        if (snapshot) lastSnapshot = snapshot;
        execution.steps.push(stepExecution);

        if (stepExecution.status === "failed") {
          await this.captureFailureArtifacts(page, run, stepExecution, execution);
        }
        this.progress(run, options, "step-end", `Step ${index + 1} ${stepExecution.status}: ${step.instruction}`, {
          testId: execution.id,
          stepIndex: index,
          data: { status: stepExecution.status, attempts: stepExecution.attempts },
        });
        log.debug(`  step ${index + 1}: ${stepExecution.status}`);

        // Soft assertions never stop the run; they fail the test at completion.
        const softAssertion = step.kind === "assertion" && step.soft === true;
        if (stepExecution.status === "failed" && !step.optional && !softAssertion &&
            this.ctx.config.execution.stopOnFirstFailure) {
          break;
        }
      }

      if (signal.aborted) execution.status = "cancelled";
      if (execution.status !== "cancelled") {
        const failed = execution.steps.some((entry) => entry.status === "failed" && !entry.step.optional);
        execution.status = failed ? "failed" : "passed";
      }
      if (execution.status === "failed") {
        await this.investigate(page, execution, lastSnapshot);
      }
    } catch (error) {
      execution.status = signal.aborted ? "cancelled" : "failed";
      execution.error = toErrorMessage(error);
      if (execution.status === "failed") {
        await this.investigate(page, execution, lastSnapshot, execution.error);
      }
    } finally {
      if (session) {
        try {
          await session.close();
        } catch (error) {
          log.debug(`Failed to close browser session: ${toErrorMessage(error)}`);
        }
      }
      this.finishExecution(execution, startedAt);
    }
    return execution;
  }

  private async executeStep(
    page: BrowserPage,
    step: TestStep,
    index: number,
    run: RunRecord,
    execution: TestExecution,
    options: RunOptions,
    signal: AbortSignal,
  ): Promise<{ stepExecution: StepExecution; snapshot?: PageSnapshot }> {
    const startedAt = nowIso();
    const stepExecution: StepExecution = {
      index,
      step,
      status: "passed",
      startedAt,
      finishedAt: startedAt,
      durationMs: 0,
      artifacts: [],
      attempts: 1,
    };
    this.progress(run, options, "step-start", `Step ${index + 1}: ${step.instruction}`, {
      testId: execution.id,
      stepIndex: index,
    });

    let snapshot: PageSnapshot = emptySnapshot();
    try {
      snapshot = await withTimeout(page.snapshot(), this.timeoutMs(options), signal);
    } catch (error) {
      log.debug(`Snapshot failed before step ${index + 1}: ${toErrorMessage(error)}`);
    }

    try {
      switch (step.kind) {
        case "action": {
          let plan: { action: string; args: Record<string, unknown>; reasoning: string };
          try {
            const planned = await withTimeout(
              this.ctx.ai.actionPlanner.plan(page, step, snapshot),
              this.actionTimeoutMs(options),
              signal,
            );
            plan = { action: planned.action, args: planned.args ?? {}, reasoning: planned.reasoning ?? "" };
          } catch (error) {
            log.debug(`Action planning failed for step ${index + 1}: ${toErrorMessage(error)}`);
            const fallback = fallbackAction(step, snapshot);
            plan = {
              action: fallback.name,
              args: { target: fallback.target, value: fallback.value, key: fallback.key },
              reasoning: `Fallback action inferred from instruction: ${fallback.name}`,
            };
          }
          stepExecution.reasoning = plan.reasoning;

          let action = toBrowserAction(plan.action, plan.args);
          if (action.name === "evaluate" && !this.ctx.config.execution.allowEvaluate) {
            throw new Error(
              "The evaluate action is disabled because it runs arbitrary JavaScript. " +
                "Enable it explicitly with `fhraqa config set execution.allowEvaluate true`.",
            );
          }
          if (action.name === "navigate") {
            const base = options.baseUrl ?? this.ctx.config.project.baseUrl;
            const resolved = resolveNavigateTarget(action.target?.trim() || undefined, base) ?? base;
            if (resolved) action = { ...action, target: resolved, value: resolved };
          }
          let result: ActionResult = await withTimeout(
            page.act(action),
            this.actionTimeoutMs(options),
            signal,
          );
          stepExecution.actionResult = result;
          stepExecution.error = result.error;

          if (!result.success && step.target) {
            try {
              const recovery = await withTimeout(
                this.ctx.ai.locatorRecovery.recover(page, step.target, snapshot, step.instruction),
                this.actionTimeoutMs(options),
                signal,
              );
              const replacement = recovery?.selector ?? recovery?.ref;
              if (replacement) {
                action = { ...action, target: replacement };
                stepExecution.attempts = 2;
                result = await withTimeout(page.act(action), this.actionTimeoutMs(options), signal);
                stepExecution.actionResult = result;
                stepExecution.error = result.error;
                stepExecution.reasoning = `${plan.reasoning} Recovery: ${recovery?.reasoning ?? ""}`.trim();
              }
            } catch (error) {
              log.debug(`Locator recovery failed for step ${index + 1}: ${toErrorMessage(error)}`);
            }
          }
          stepExecution.status = result.success ? "passed" : "failed";
          if (result.success) {
            // Let a navigation or SPA render triggered by the action settle
            // before the next step snapshots the page. networkidle catches
            // client-side rendering that `load` misses; bounded so long-polling
            // apps never hang the run.
            await withTimeout(page.waitForLoadState("networkidle"), 5_000, signal).catch(() => undefined);
          }
          break;
        }
        case "assertion": {
          let outcome: AssertionOutcome;
          try {
            outcome = await withTimeout(
              this.ctx.ai.assertionEvaluator.evaluate(page, step, snapshot),
              this.actionTimeoutMs(options),
              signal,
            );
          } catch (error) {
            log.debug(`AI assertion evaluation failed for step ${index + 1}: ${toErrorMessage(error)}`);
            const simple = evaluateSimpleAssertion(
              inferAssertion(step as AssertionStep),
              {
                url: snapshot.url,
                title: snapshot.title,
                text: snapshot.accessibilityTree,
                elements: snapshot.elements,
              },
              step.target,
              step.expected,
            );
            outcome = { ...simple, expected: step.expected, evidence: [] };
          }
          const assertion: AssertionExecution = {
            passed: outcome.passed,
            actual: outcome.actual,
            ...(outcome.expected !== undefined ? { expected: outcome.expected } : {}),
            reasoning: outcome.reasoning,
            evidence: Array.isArray(outcome.evidence) ? outcome.evidence : [],
          };
          stepExecution.assertion = assertion;
          stepExecution.reasoning = outcome.reasoning;
          stepExecution.status = outcome.passed ? "passed" : "failed";
          if (!outcome.passed) stepExecution.error = outcome.reasoning;
          break;
        }
        case "wait": {
          await sleep(step.ms ?? 1000, signal);
          break;
        }
        case "note": {
          log.info(`  ${symbols.run} ${step.text ?? step.instruction}`);
          break;
        }
      }
    } catch (error) {
      stepExecution.status = signal.aborted ? "skipped" : "failed";
      stepExecution.error = toErrorMessage(error);
    }

    if (stepExecution.status === "failed" && step.optional) stepExecution.status = "skipped";
    stepExecution.finishedAt = nowIso();
    stepExecution.durationMs = elapsed(startedAt, stepExecution.finishedAt);
    return { stepExecution, snapshot };
  }

  private async captureFailureArtifacts(
    page: BrowserPage,
    run: RunRecord,
    stepExecution: StepExecution,
    execution: TestExecution,
  ): Promise<void> {
    if (!this.ctx.config.execution.screenshotOnFailure) return;
    try {
      const artifact = await page.screenshot({
        name: `${run.id}-${execution.id}-step-${stepExecution.index}`,
      });
      stepExecution.artifacts.push(artifact.path);
      run.artifacts.push(artifact.path);
    } catch (error) {
      log.debug(`Failed to capture failure screenshot: ${toErrorMessage(error)}`);
    }
  }

  private async investigate(
    page: BrowserPage | undefined,
    execution: TestExecution,
    snapshot: PageSnapshot | undefined,
    fallbackError?: string,
  ): Promise<void> {
    const failed = execution.steps.find((entry) => entry.status === "failed");
    const error = failed?.error ?? failed?.assertion?.reasoning ?? fallbackError ?? "Test step failed";
    const step: TestStep = failed?.step ?? {
      kind: "note",
      instruction: execution.scenario.goal || execution.scenario.name,
    };
    try {
      const investigation: FailureInvestigation = await this.ctx.ai.failureInvestigator.investigate({
        step,
        error,
        ...(snapshot ? { snapshot } : {}),
        ...(page ? { logs: page.consoleEntries() } : {}),
      });
      execution.investigation = investigation;
    } catch (investigationError) {
      log.debug(`Failure investigation failed: ${toErrorMessage(investigationError)}`);
    }
  }

  private finishExecution(execution: TestExecution, startedAt: string): TestExecution {
    const finishedAt = nowIso();
    execution.finishedAt = finishedAt;
    execution.durationMs = elapsed(startedAt, finishedAt);
    return execution;
  }

  /**
   * Live progress file next to the run record, so CI, editors and coding
   * agents can poll a run while it executes without reading a partial JSON.
   */
  private writeProgress(run: RunRecord): void {
    try {
      const tests = run.executions.map((execution) => ({
        id: execution.id,
        name: execution.scenario.name,
        status: execution.status,
        steps: {
          total: execution.steps.length,
          passed: execution.steps.filter((step) => step.status === "passed").length,
          failed: execution.steps.filter((step) => step.status === "failed").length,
        },
        currentStep: execution.steps[execution.steps.length - 1]?.step.instruction,
      }));
      writeJson(join(this.ctx.store.dir, `${run.id}.progress.json`), {
        runId: run.id,
        status: run.status,
        ...(run.runGroupId ? { runGroupId: run.runGroupId } : {}),
        createdAt: run.createdAt,
        updatedAt: nowIso(),
        summary: run.summary,
        completed: run.executions.length,
        total: run.summary.total,
        tests,
      });
    } catch (error) {
      log.debug(`Could not write progress file: ${toErrorMessage(error)}`);
    }
  }

  private updateSummary(run: RunRecord): void {
    run.summary.total = run.executions.length;
    run.summary.passed = run.executions.filter((entry) => entry.status === "passed").length;
    run.summary.failed = run.executions.filter((entry) => entry.status === "failed").length;
    run.summary.skipped = run.executions.filter((entry) => entry.status === "cancelled").length;
    run.summary.durationMs = elapsed(run.createdAt, nowIso());
  }

  private launchOptions(options: RunOptions): BrowserLaunchOptions {
    const config = this.ctx.config;
    return {
      engine: options.engine ?? config.browser.engine,
      headless: options.headed === undefined ? config.browser.headless : !options.headed,
      viewport: { ...config.browser.viewport },
      slowMo: options.slowMo ?? config.browser.slowMo,
      deviceScaleFactor: config.browser.deviceScaleFactor,
      channel: config.browser.channel,
      timeout: options.timeout ?? config.execution.timeout,
      trace: config.execution.trace,
      video: config.execution.video,
      videoDir: this.ctx.paths.artifactsDir,
    };
  }

  private timeoutMs(options: RunOptions): number {
    return options.timeout ?? this.ctx.config.execution.timeout;
  }

  private actionTimeoutMs(options: RunOptions): number {
    return options.timeout ?? this.ctx.config.execution.actionTimeout;
  }

  private progress(
    run: RunRecord,
    options: RunOptions,
    type: RunProgressEventType,
    message: string,
    extra: Partial<RunProgressEvent> = {},
  ): void {
    const event: RunProgressEvent = { type, runId: run.id, message, ...extra };
    try {
      options.onProgress?.(event);
    } catch (error) {
      log.debug(`Progress callback failed: ${toErrorMessage(error)}`);
    }
  }
}

export default DefaultTestRunner;
