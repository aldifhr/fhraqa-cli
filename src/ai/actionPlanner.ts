import type { BrowserPage, PageSnapshot } from "../browser/types.js";
import {
  asNumber,
  asRecord,
  asString,
  clamp,
  extractQuotedValue,
  extractUrl,
  inferActionName,
} from "./localProvider.js";
import type { ActionPlan, ActionPlanner, AIProvider, ElementResolver, TestStep } from "./types.js";

const ALLOWED_ACTIONS = new Set([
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
  "upload",
  "download",
  "mock",
  "unmock",
  "saveAuth",
  "loadAuth",
  "goBack",
  "goForward",
  "refresh",
  "cookie",
  "header",
  "localStorage",
  "dialog",
  "waitForUrl",
  "checkPageContains",
  "checkPageDoesNotContain",
  "rightClick",
  "focus",
  "blur",
  "keyDown",
  "keyUp",
]);

/** Actions that operate on plain strings (URLs, paths, JSON) rather than elements. */
const NON_ELEMENT_ACTIONS = new Set([
  "navigate",
  "wait",
  "screenshot",
  "evaluate",
  "scroll",
  "mock",
  "unmock",
  "saveAuth",
  "loadAuth",
  "goBack",
  "goForward",
  "refresh",
  "cookie",
  "header",
  "localStorage",
  "dialog",
  "waitForUrl",
  "checkPageContains",
  "checkPageDoesNotContain",
  "blur",
  "keyDown",
  "keyUp",
]);

function snapshotSummary(snapshot: PageSnapshot): string {
  return `URL ${snapshot.url}; title "${snapshot.title}"; ${snapshot.elements?.length ?? 0} element(s)`;
}

const HTML_TAG =
  /^(?:a|button|div|span|input|form|main|nav|header|footer|section|article|aside|body|html|table|tr|td|th|ul|ol|li|p|h[1-6]|img|label|select|option|textarea|iframe|svg)$/i;

/**
 * True when a target is already actionable (a ref, CSS/XPath selector or tag).
 * Natural-language descriptions such as `textbox named "Email"` are not
 * selectors and must be resolved against the snapshot first.
 */
export function looksLikeSelector(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^ref@\d+$/.test(trimmed)) return true;
  if (/^(#|\.|\[|\/\/)/.test(trimmed)) return true;
  if (/[\[\]>=:]/.test(trimmed)) return true;
  if (/[#.]\w/.test(trimmed)) return true;
  return HTML_TAG.test(trimmed);
}

/** Turns a natural-language action step into a concrete browser action plan. */
export class HeuristicActionPlanner implements ActionPlanner {
  private readonly resolver: ElementResolver;
  private readonly provider?: AIProvider;

  constructor(resolver: ElementResolver, provider?: AIProvider) {
    this.resolver = resolver;
    this.provider = provider;
  }

  async plan(page: BrowserPage, step: TestStep, snapshot: PageSnapshot): Promise<ActionPlan> {
    const instruction = step.instruction;
    const details = step as unknown as { action?: unknown; target?: unknown; value?: unknown; key?: unknown; metadata?: unknown };
    // Match case-insensitively but keep the canonical camelCase name
    // (saveAuth, loadAuth) used by the browser runtime.
    const requested = asString(details.action).toLowerCase();
    const canonical = [...ALLOWED_ACTIONS].find((name) => name.toLowerCase() === requested);
    let action = canonical ?? inferActionName(instruction);
    const quoted = extractQuotedValue(instruction);
    const url = extractUrl(instruction);
    const metadata = asRecord(details.metadata) ?? {};
    const args: Record<string, unknown> = {};

    let resolution: Awaited<ReturnType<ElementResolver["resolve"]>> | undefined;
    const needsElement = !NON_ELEMENT_ACTIONS.has(action);
    const staticTarget = asString(details.target);
    const targetIsSelector = staticTarget !== undefined && looksLikeSelector(staticTarget);
    if (needsElement && !targetIsSelector) {
      try {
        const query = [instruction, staticTarget].filter(Boolean).join(" ");
        resolution = await this.resolver.resolve(page, query, snapshot);
      } catch {
        resolution = undefined;
      }
    }

    if (action === "navigate") {
      const target = url ?? staticTarget ?? quoted;
      if (target) args.target = target;
    } else {
      const resolved = resolution?.selector ?? resolution?.ref;
      const target = targetIsSelector
        ? staticTarget
        : resolved ?? staticTarget ?? (needsElement ? quoted : undefined);
      if (target) args.target = target;
    }

    if (action === "fill" || action === "type" || action === "select" || action === "upload" ||
        action === "download" || action === "mock" || action === "saveAuth" || action === "loadAuth") {
      const value = asString(details.value) || quoted || "";
      if (value) args.value = value;
    }
    if (action === "press") {
      const keyMatch = instruction.match(/\bpress\s+(?:the\s+)?([A-Za-z]+)/i);
      const key = asString(details.key) || quoted || keyMatch?.[1] || "Enter";
      args.key = key;
    }
    if (action === "scroll") {
      const direction = instruction.match(/\b(up|down|left|right)\b/i)?.[1]?.toLowerCase();
      if (direction) args.direction = direction;
      const amount = instruction.match(/\b(\d+)\s*(?:px|pixels?)?\b/i)?.[1];
      if (amount) args.amount = Number(amount);
    }
    if (action === "wait" && asNumber(metadata.amount, 0) > 0) args.amount = metadata.amount;
    if (asNumber(metadata.timeout, 0) > 0) args.timeout = metadata.timeout;
    if (metadata.force === true) args.force = true;

    let confidence = ALLOWED_ACTIONS.has(requested) ? 0.9 : 0.68;
    if (resolution) confidence = clamp(confidence * 0.7 + resolution.confidence * 0.3);
    let reasoning =
      `Planned "${action}" from "${instruction}"` +
      (resolution ? ` using ${resolution.ref ?? resolution.selector ?? "no element"} (score ${resolution.confidence.toFixed(2)})` : "") +
      ".";

    if (this.provider?.isConfigured() === true && this.provider.name !== "local") {
      try {
        const response = await this.provider.completeJson<unknown>({
          task: "act",
          system:
            "You are a browser action planner. Return action (one of the supported browser action names) " +
            "and args with target, value and/or key. Do not invent selectors that are not on the page.",
          prompt: `Instruction: ${instruction}\nStep kind: ${step.kind}\nPage: ${snapshot.url}`,
          temperature: 0,
          hints: { instruction, snapshotSummary: snapshotSummary(snapshot) },
        });
        const record = asRecord(response);
        const suggested = asString(record?.action).toLowerCase();
        if (ALLOWED_ACTIONS.has(suggested)) {
          action = suggested;
          const providerArgs = asRecord(record?.args) ?? {};
          for (const key of ["target", "value", "key", "direction"]) {
            const value = asString(providerArgs[key]);
            if (value) args[key] = value;
          }
          if (asNumber(providerArgs.amount, 0) !== 0) args.amount = providerArgs.amount;
          confidence = clamp(asNumber(record?.confidence, confidence));
          reasoning += ` AI provider suggested "${action}".`;
        }
      } catch {
        // Heuristic plan stays in effect.
      }
    }

    return { action, args, reasoning, confidence: clamp(confidence) };
  }
}
