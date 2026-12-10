import type { PageSnapshot } from "../browser/types.js";
import { asArray, asRecord, asString } from "./localProvider.js";
import type {
  AIProvider,
  FailureInvestigation,
  FailureInvestigator,
  TestStep,
} from "./types.js";

interface CauseRule {
  pattern: RegExp;
  cause: string;
  fix: string;
}

const CAUSE_RULES: CauseRule[] = [
  {
    pattern: /timeout|timed out|deadline/i,
    cause: "The page or element took too long to respond; the page may be slow or the locator too weak.",
    fix: "Increase the action timeout or wait for the page to settle before retrying.",
  },
  {
    pattern: /detach|stale|no longer attached/i,
    cause: "The DOM changed between the snapshot and the action, leaving the element stale.",
    fix: "Take a fresh snapshot and re-resolve the element immediately before the action.",
  },
  {
    pattern: /strict|violation|multiple elements|ambiguous|not unique/i,
    cause: "The selector matched more than one element (strict mode violation).",
    fix: "Use a more specific selector or an exact accessible name.",
  },
  {
    pattern: /net::err|network|econnrefused|failed to fetch|socket/i,
    cause: "The browser could not reach the server (network error).",
    fix: "Verify the application is running and that the configured base URL is reachable.",
  },
  {
    pattern: /401|403|unauthoriz|forbidden|session expired/i,
    cause: "Authentication is missing or expired.",
    fix: "Sign in again or refresh the session credentials before retrying.",
  },
  {
    pattern: /not visible|hidden|intercepted|covered|overlay|display none/i,
    cause: "The element is hidden or covered by an overlay and cannot receive input.",
    fix: "Dismiss the overlay or scroll the element into view, then retry.",
  },
  {
    pattern: /not found|no element|cannot find|failed to locate/i,
    cause: "No element matched the selector; the page structure may have changed.",
    fix: "Re-run exploration to refresh the snapshot and update the locator.",
  },
];

function logEntries(logs: unknown[] | undefined): string[] {
  const entries: string[] = [];
  for (const value of logs ?? []) {
    const record = asRecord(value);
    if (record) {
      const type = asString(record.type).toLowerCase();
      const text = asString(record.text) || asString(record.message);
      if (text && (type === "error" || type === "warning" || type === "")) entries.push(`${type || "log"}: ${text}`);
    } else if (typeof value === "string" && value.trim()) {
      entries.push(value.trim());
    }
  }
  return entries.slice(0, 8);
}

/** Produces deterministic, evidence-rich explanations for failed steps. */
export class HeuristicFailureInvestigator implements FailureInvestigator {
  private readonly provider?: AIProvider;

  constructor(provider?: AIProvider) {
    this.provider = provider;
  }

  async investigate(context: {
    step: TestStep;
    error: string;
    snapshot?: PageSnapshot;
    logs?: unknown[];
  }): Promise<FailureInvestigation> {
    const error = context.error || "Unknown error";
    const lower = error.toLowerCase();
    const causes: string[] = [];
    const fixes: string[] = [];
    for (const rule of CAUSE_RULES) {
      if (rule.pattern.test(lower)) {
        causes.push(rule.cause);
        fixes.push(rule.fix);
      }
    }
    if (causes.length === 0) {
      causes.push("The action failed unexpectedly in the current page state.");
      fixes.push("Inspect the snapshot and error details, then adjust the step or locator.");
    }

    const evidence: string[] = [`Error: ${error.slice(0, 400)}`, `Step: ${context.step.instruction}`];
    if (context.snapshot?.url) evidence.push(`URL: ${context.snapshot.url}`);
    if (context.snapshot?.title) evidence.push(`Title: ${context.snapshot.title}`);
    evidence.push(...logEntries(context.logs));

    const summary = `Failed to ${context.step.instruction}: ${error.slice(0, 160)}`;
    let result: FailureInvestigation = {
      summary,
      likelyCauses: causes.slice(0, 6),
      evidence: [...new Set(evidence)].slice(0, 12),
      recommendedFixes: fixes.slice(0, 6),
    };

    if (this.provider?.isConfigured() === true && this.provider.name !== "local") {
      try {
        const response = await this.provider.completeJson<unknown>({
          task: "investigate",
          system:
            "You are a test failure investigator. Identify likely causes and concrete fixes. " +
            "Return summary, likelyCauses, evidence and recommendedFixes as arrays of strings.",
          prompt: `A test step failed.\nStep: ${context.step.instruction}\nError: ${error}`,
          temperature: 0.2,
          hints: {
            error,
            step: { kind: context.step.kind, instruction: context.step.instruction },
            snapshotSummary: context.snapshot
              ? `URL ${context.snapshot.url}; title "${context.snapshot.title}"; ${context.snapshot.elements?.length ?? 0} element(s)`
              : "no snapshot",
            logs: logEntries(context.logs),
          },
        });
        const record = asRecord(response);
        if (!record) return result;
        const aiSummary = asString(record.summary);
        const aiCauses = asArray(record.likelyCauses).map((item) => asString(item)).filter(Boolean);
        const aiFixes = asArray(record.recommendedFixes).map((item) => asString(item)).filter(Boolean);
        const aiEvidence = asArray(record.evidence).map((item) => asString(item)).filter(Boolean);
        result = {
          summary: aiSummary || summary,
          likelyCauses: [...new Set([...result.likelyCauses, ...aiCauses])].slice(0, 8),
          recommendedFixes: [...new Set([...result.recommendedFixes, ...aiFixes])].slice(0, 8),
          evidence: [...new Set([...result.evidence, ...aiEvidence])].slice(0, 12),
        };
      } catch {
        // Heuristic investigation is always available offline.
      }
    }

    return {
      ...result,
      likelyCauses: result.likelyCauses.length > 0 ? result.likelyCauses : ["The failure reason could not be determined."],
      recommendedFixes:
        result.recommendedFixes.length > 0 ? result.recommendedFixes : ["Review the snapshot and retry the step."],
      evidence: result.evidence.length > 0 ? result.evidence : ["No additional evidence available."],
    };
  }
}
