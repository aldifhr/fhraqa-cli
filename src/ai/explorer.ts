import type {
  ActionResult,
  BrowserPage,
  BrowserSession,
  ElementDescriptor,
  PageSnapshot,
} from "../browser/types.js";
import { newId, nowIso, sleep } from "../utils/id.js";
import { ScoringElementResolver } from "./elementResolver.js";
import { asArray, asRecord, asString } from "./localProvider.js";
import type {
  AIProvider,
  BrowserExplorer,
  ElementResolver,
  ExplorationFinding,
  ExplorationGoal,
  ExplorationResult,
  ExplorationStep,
  PageObservation,
  TestStep,
} from "./types.js";

interface QueueItem {
  url: string;
  depth: number;
  /** SPA navigation: click this control on `url` instead of only navigating. */
  via?: { target: string; label: string };
  /** Dedupe key: a URL alone is not unique for SPA views. */
  key: string;
}

/** Labels that look like navigation, and labels that could mutate data. */
const NAVIGATION_LABEL =
  /\b(products?|transactions?|reports?|settings?|dashboard|orders?|customers?|inventory|home|profile|account|users?|analytics|payments?|history|overview|pos)\b/i;
const DESTRUCTIVE_LABEL =
  /\b(sign ?out|log ?out|delete|remove|checkout|pay|purchase|place order|submit|save|update|add to cart|clear|reset|cancel|archive|refund)\b/i;

function compactText(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function pathOf(rawUrl: string, base: string): string {
  try {
    return new URL(rawUrl, base || undefined).pathname;
  } catch {
    return rawUrl;
  }
}

function normalizeUrl(raw: string, base: string): string | null {
  try {
    const url = new URL(raw, base || undefined);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function emptySnapshot(url: string): PageSnapshot {
  return {
    url,
    title: "",
    timestamp: nowIso(),
    elements: [],
    accessibilityTree: "",
    dom: "",
    frames: 0,
  };
}

function failedResult(url: string, error: string): ActionResult {
  return {
    action: "navigate",
    target: url,
    success: false,
    durationMs: 0,
    timestamp: nowIso(),
    details: {},
    error,
  };
}

function hasAccessibleName(element: ElementDescriptor): boolean {
  const attrs = element.attributes ?? {};
  return Boolean(
    (element.name && element.name.trim()) ||
      (element.text && element.text.trim()) ||
      attrs["aria-label"]?.trim() ||
      attrs["aria-labelledby"]?.trim() ||
      attrs.title?.trim() ||
      attrs.placeholder?.trim(),
  );
}

function isLabeledInput(element: ElementDescriptor): boolean {
  const attrs = element.attributes ?? {};
  const type = (attrs.type ?? "").toLowerCase();
  if (["hidden", "submit", "button", "reset", "image"].includes(type)) return true;
  return hasAccessibleName(element) || Boolean(attrs.name?.trim() || attrs.id?.trim());
}

/** Breadth-first exploration of same-origin pages using the browser abstraction only. */
export class HeuristicExplorer implements BrowserExplorer {
  private readonly aiProvider?: AIProvider;
  private readonly elementResolver: ElementResolver;

  constructor(options: { aiProvider?: AIProvider; elementResolver?: ElementResolver } = {}) {
    this.aiProvider = options.aiProvider;
    this.elementResolver = options.elementResolver ?? new ScoringElementResolver(options.aiProvider);
  }

  async explore(
    session: BrowserSession,
    goal: ExplorationGoal,
    onProgress?: (event: ExplorationStep) => void,
  ): Promise<ExplorationResult> {
    const startedAt = nowIso();
    const pagesVisited: PageObservation[] = [];
    const steps: ExplorationStep[] = [];
    const findings: ExplorationFinding[] = [];
    const coverage: string[] = [];
    const artifacts: string[] = [];
    const findingKeys = new Set<string>();
    const queued = new Set<string>();
    const maxDepth = Math.max(0, goal.maxDepth ?? 2);
    const maxSteps = Math.max(1, goal.maxSteps ?? 12);

    let origin = "";
    try {
      origin = new URL(goal.url).origin;
    } catch {
      origin = "";
    }

    const addFinding = (finding: Omit<ExplorationFinding, "id">): void => {
      const key = `${finding.category}|${finding.title}|${finding.detail}`;
      if (findingKeys.has(key)) return;
      findingKeys.add(key);
      findings.push({ ...finding, id: newId("finding") });
    };

    const analyzePage = (snapshot: PageSnapshot, url: string, page: BrowserPage | undefined): void => {
      const counts: Record<string, number> = {};
      const limitedAdd = (category: ExplorationFinding["category"], finding: Omit<ExplorationFinding, "id">): void => {
        counts[category] = (counts[category] ?? 0) + 1;
        if (counts[category] <= 8) addFinding(finding);
      };

      let consoleEntries: ReturnType<BrowserPage["consoleEntries"]> = [];
      let networkEntries: ReturnType<BrowserPage["networkEntries"]> = [];
      if (page) {
        try {
          consoleEntries = page.consoleEntries();
        } catch {
          consoleEntries = [];
        }
        try {
          networkEntries = page.networkEntries();
        } catch {
          networkEntries = [];
        }
      }

      for (const entry of consoleEntries) {
        if (entry.type !== "error") continue;
        limitedAdd("bug", {
          severity: "medium",
          category: "bug",
          title: `Console error on ${pathOf(url, goal.url)}`,
          detail: compactText(entry.text, 400) || "Empty console error entry.",
          url,
          evidence: [entry.text, entry.location?.url ?? url].filter(Boolean),
        });
      }

      for (const entry of networkEntries) {
        const status = entry.status ?? 0;
        if (status < 400) continue;
        if (status === 404 && /favicon/i.test(entry.url)) continue;
        limitedAdd("bug", {
          severity: status >= 500 ? "high" : "medium",
          category: "bug",
          title: `HTTP ${status} response for ${entry.method} ${pathOf(entry.url, url)}`,
          detail: `${entry.method} ${entry.url} returned ${status}${entry.statusText ? ` ${entry.statusText}` : ""}.`,
          url,
          evidence: [entry.url, entry.error ?? `${status} ${entry.statusText ?? ""}`].filter(Boolean),
        });
      }

      for (const element of snapshot.elements ?? []) {
        if (!element.visible) continue;
        const tag = (element.tag ?? "").toLowerCase();
        if (tag === "img" && !asString(element.attributes?.alt).trim()) {
          limitedAdd("accessibility", {
            severity: "low",
            category: "accessibility",
            title: "Image without alternative text",
            detail: `Image ${element.ref} has no alt attribute, so screen readers cannot describe it.`,
            url,
            evidence: [element.ref, element.selector ?? "<img>"],
            suggestedStep: {
              kind: "note",
              instruction: `Add alternative text to image ${element.ref}`,
              text: "Provide a descriptive alt attribute for this image.",
            },
          });
        } else if ((tag === "button" || element.role === "button") && !hasAccessibleName(element)) {
          limitedAdd("accessibility", {
            severity: "medium",
            category: "accessibility",
            title: "Button without an accessible name",
            detail: `Button ${element.ref} exposes no name, text, aria-label or title.`,
            url,
            evidence: [element.ref, element.selector ?? "<button>"],
            suggestedStep: {
              kind: "note",
              instruction: `Give button ${element.ref} an accessible name`,
              text: "Set visible text or an aria-label on the button.",
            },
          });
        } else if (
          ["input", "textarea", "select"].includes(tag) &&
          !isLabeledInput(element)
        ) {
          limitedAdd("accessibility", {
            severity: "medium",
            category: "accessibility",
            title: "Form input without a label",
            detail: `Field ${element.ref} has no associated label, aria-label or placeholder.`,
            url,
            evidence: [element.ref, element.selector ?? `<${tag}>`],
            suggestedStep: {
              kind: "note",
              instruction: `Label field ${element.ref}`,
              text: "Associate a visible label or aria-label with this field.",
            },
          });
        }
      }
    };

    const takeScreenshot = async (page: BrowserPage | undefined, index: number): Promise<void> => {
      if (!page) return;
      try {
        const artifact = await page.screenshot({ name: `explore-${index}` });
        if (artifact?.path && !artifacts.includes(artifact.path)) artifacts.push(artifact.path);
      } catch {
        // Screenshots are best-effort; exploration continues without them.
      }
    };

    let browserPage: BrowserPage | undefined;
    try {
      browserPage = await session.page();
    } catch {
      browserPage = undefined;
    }

    let initial = normalizeUrl(goal.url, goal.url) ?? goal.url;

    // Optional sign-in so exploration can reach authenticated parts of the app.
    if (browserPage && goal.credentials) {
      const record = (step: TestStep, result: ActionResult, reasoning: string, pageUrl: string): void => {
        const event: ExplorationStep = { index: steps.length + 1, step, result, reasoning, pageUrl };
        steps.push(event);
        onProgress?.(event);
      };
      const navigate = await browserPage.act({ name: "navigate", target: goal.url });
      await browserPage.waitForLoadState("load").catch(() => undefined);
      let loginSnapshot = await browserPage.snapshot();
      record(
        { kind: "action", instruction: `Sign in at ${goal.url}`, action: "navigate", target: goal.url },
        navigate,
        "Opening the application before signing in.",
        loginSnapshot.url,
      );

      const identity = goal.credentials.email ?? goal.credentials.username ?? "";
      const signIns: Array<{ instruction: string; value: string; kind: string }> = [
        { instruction: "email or username field", value: identity, kind: "identity" },
        { instruction: "password field", value: goal.credentials.password, kind: "password" },
      ];
      for (const field of signIns) {
        const resolution = await this.elementResolver.resolve(browserPage, field.instruction, loginSnapshot);
        const target = resolution.selector ?? resolution.ref;
        if (!target) {
          addFinding({
            severity: "medium",
            category: "ux",
            title: `Could not find the ${field.instruction}`,
            detail: `No element matched "${field.instruction}" on ${loginSnapshot.url}.`,
            url: loginSnapshot.url,
            evidence: resolution.candidates.slice(0, 3).map((element) => element.ref),
          });
          continue;
        }
        const step: TestStep = {
          kind: "action",
          instruction: `Fill the ${field.instruction}`,
          action: "fill",
          target,
          // Never echo the password into findings or logs.
          value: field.kind === "password" ? "<redacted>" : field.value,
        };
        const result = await browserPage.act({ name: "fill", target, value: field.value });
        record(step, result, `Resolved the ${field.instruction} to ${target}.`, loginSnapshot.url);
        loginSnapshot = await browserPage.snapshot();
      }

      const submit = await this.elementResolver.resolve(browserPage, "sign in submit button", loginSnapshot);
      const submitTarget = submit.selector ?? submit.ref;
      if (submitTarget) {
        const step: TestStep = {
          kind: "action",
          instruction: "Submit the sign-in form",
          action: "click",
          target: submitTarget,
        };
        const result = await browserPage.act({ name: "click", target: submitTarget });
        record(step, result, "Submitting the sign-in form.", loginSnapshot.url);
        await sleep(1500);
        await browserPage.waitForLoadState("load").catch(() => undefined);
      }

      const after = await browserPage.snapshot();
      const stillOnLogin =
        /password/i.test(after.dom) &&
        (after.elements ?? []).some(
          (element) => (element.attributes?.type ?? "").toLowerCase() === "password" && element.visible,
        );
      if (stillOnLogin) {
        addFinding({
          severity: "high",
          category: "bug",
          title: "Sign-in did not appear to succeed",
          detail: `The password field is still visible at ${after.url} after submitting the sign-in form. Check the credentials or the error message shown by the app.`,
          url: after.url,
          evidence: [after.url, "password field still visible after submit"],
        });
      } else {
        addFinding({
          severity: "info",
          category: "observation",
          title: "Signed in successfully",
          detail: `Authenticated exploration started at ${after.url}.`,
          url: after.url,
          evidence: [after.url],
        });
        initial = normalizeUrl(after.url, goal.url) ?? initial;
      }
      await takeScreenshot(browserPage, steps.length);
    }

    queued.add(initial);
    const queue: QueueItem[] = [{ url: initial, depth: 0, key: initial }];

    while (queue.length > 0 && steps.length < maxSteps) {
      const item = queue.shift()!;
      let result: ActionResult;
      if (browserPage) {
        try {
          result = await browserPage.act({ name: "navigate", target: item.url });
          await browserPage.waitForLoadState("load");
          if (item.via && result.success) {
            result = await browserPage.act({ name: "click", target: item.via.target });
            await sleep(600);
          }
        } catch (error) {
          result = failedResult(item.url, error instanceof Error ? error.message : String(error));
        }
      } else {
        result = failedResult(item.url, "No browser page is available.");
      }

      let snapshot: PageSnapshot;
      if (browserPage && result.success) {
        try {
          snapshot = await browserPage.snapshot();
        } catch (error) {
          snapshot = emptySnapshot(item.url);
          result = { ...result, success: false, error: error instanceof Error ? error.message : String(error) };
        }
      } else {
        snapshot = emptySnapshot(item.url);
      }

      const pageUrl = snapshot.url || item.url;
      const viewLabel = item.via ? `${pageUrl} [${item.via.label}]` : pageUrl;
      pagesVisited.push({ url: viewLabel, title: snapshot.title || "(no title)", snapshot });
      if (!coverage.includes(viewLabel)) coverage.push(viewLabel);

      const step: TestStep = item.via
        ? { kind: "action", instruction: `Open "${item.via.label}"`, action: "click", target: item.via.target }
        : { kind: "action", instruction: `Navigate to ${item.url}`, action: "navigate", target: item.url };
      const event: ExplorationStep = {
        index: steps.length + 1,
        step,
        result,
        reasoning: `Breadth-first exploration at depth ${item.depth}.`,
        pageUrl,
      };
      steps.push(event);
      onProgress?.(event);

      if (!result.success) {
        addFinding({
          severity: "high",
          category: "bug",
          title: `Page failed to load: ${pageUrl}`,
          detail: result.error ?? `Navigation to ${item.url} was unsuccessful.`,
          url: pageUrl,
          evidence: [item.url, result.error ?? "navigation returned success=false"],
          suggestedStep: {
            kind: "note",
            instruction: `Verify that ${item.url} is reachable`,
            text: "Check the base URL and server availability.",
          },
        });
      }

      await takeScreenshot(browserPage, steps.length);
      analyzePage(snapshot, pageUrl, browserPage);

      if (pagesVisited.length === 1 && browserPage && goal.task.trim().length > 0) {
        try {
          const resolution = await this.elementResolver.resolve(browserPage, goal.task, snapshot);
          if (resolution.confidence >= 0.4 && resolution.ref) {
            addFinding({
              severity: "info",
              category: "observation",
              title: `Element relevant to the exploration goal: ${resolution.ref}`,
              detail: `The element ${resolution.ref} matched "${goal.task}" with score ${resolution.confidence.toFixed(2)}.`,
              url: pageUrl,
              evidence: [resolution.reasoning, ...resolution.candidates.slice(0, 3).map((element) => element.ref)],
              suggestedStep: {
                kind: "note",
                instruction: `Inspect ${resolution.ref} for ${goal.task}`,
                text: resolution.reasoning,
              },
            });
          }
        } catch {
          // Element resolution is optional during exploration.
        }
      }

      if (item.depth < maxDepth) {
        let spaViews = 0;
        for (const element of snapshot.elements ?? []) {
          const tag = (element.tag ?? "").toLowerCase();
          if (!element.visible || !element.enabled) continue;

          if (element.role === "link" || tag === "a") {
            const href = asString(element.attributes?.href);
            if (!href || /^(?:javascript|mailto|tel):/i.test(href)) continue;
            const next = normalizeUrl(href, pageUrl);
            if (!next || (origin && !next.startsWith(origin))) continue;
            if (queued.has(next)) continue;
            queued.add(next);
            queue.push({ url: next, depth: item.depth + 1, key: next });
            continue;
          }

          // SPA navigation: tabs, menu items and nav buttons. Guardrails keep
          // exploration from triggering destructive or transactional actions.
          const label = [element.name, element.text].filter(Boolean).join(" ").trim();
          if (!label || label.length > 60) continue;
          const looksNavigable =
            element.role === "tab" ||
            element.role === "menuitem" ||
            element.role === "button" ||
            tag === "button";
          if (!looksNavigable || !NAVIGATION_LABEL.test(label) || DESTRUCTIVE_LABEL.test(label)) continue;
          if (spaViews >= 8) break;
          const target = element.selector ?? element.ref;
          if (!target) continue;
          const key = `${pageUrl}#${label}`;
          if (queued.has(key)) continue;
          queued.add(key);
          spaViews += 1;
          queue.push({ url: pageUrl, depth: item.depth + 1, via: { target, label }, key });
        }
      }
    }

    let summary = `Explored ${pagesVisited.length} page(s) for "${goal.task}" and recorded ${findings.length} finding(s).`;
    if (this.aiProvider?.isConfigured() === true && this.aiProvider.name !== "local") {
      try {
        const response = await this.aiProvider.completeJson<unknown>({
          task: "explore",
          system: "Summarise the browser exploration and return only useful, actionable findings.",
          prompt: goal.task,
          temperature: 0.2,
          hints: {
            pages: pagesVisited.map((page) => ({ url: page.url, title: page.title })),
            findings,
          },
        });
        const record = asRecord(response);
        if (record) {
          const aiSummary = asString(record.summary);
          if (aiSummary) summary = aiSummary;
          for (const value of asArray(record.findings)) {
            const item = asRecord(value);
            if (!item) continue;
            const title = asString(item.title);
            if (!title) continue;
            const severity = asString(item.severity);
            const category = asString(item.category);
            addFinding({
              severity: (["info", "low", "medium", "high", "critical"].includes(severity)
                ? severity
                : "info") as ExplorationFinding["severity"],
              category: (["bug", "ux", "security", "accessibility", "observation"].includes(category)
                ? category
                : "observation") as ExplorationFinding["category"],
              title,
              detail: asString(item.detail) || title,
              url: asString(item.url) || goal.url,
              evidence: asArray(item.evidence).map((entry) => asString(entry)).filter(Boolean),
            });
          }
        }
      } catch {
        // Heuristic summary is always available.
      }
    }

    try {
      const all = await session.artifacts().list();
      for (const artifact of all) {
        if (artifact.createdAt >= startedAt && artifact.path && !artifacts.includes(artifact.path)) {
          artifacts.push(artifact.path);
        }
      }
    } catch {
      // Artifact listing is optional.
    }

    const finishedAt = nowIso();
    return {
      id: newId("explore"),
      goal,
      startedAt,
      finishedAt,
      pagesVisited,
      steps,
      findings,
      coverage,
      summary,
      artifacts,
    };
  }
}
