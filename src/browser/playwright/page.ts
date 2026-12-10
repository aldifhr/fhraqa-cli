import { dirname, isAbsolute, join } from "node:path";
import type {
  ConsoleMessage,
  Locator,
  Page,
  Request,
} from "playwright-core";
import type {
  ActionResult,
  ArtifactCollector,
  BrowserAction,
  BrowserPage,
  ConsoleEntry,
  ElementDescriptor,
  NetworkEntry,
  PageSnapshot,
  ScreenshotArtifact,
  ScreenshotOptions,
  SnapshotOptions,
} from "../types.js";
import { toErrorMessage } from "../../utils/errors.js";
import { ensureDir, fileSize } from "../../utils/fs.js";
import { newId } from "../../utils/id.js";
import { inspectPage } from "./inspector.js";
import { RefMap } from "./refMap.js";

const DEFAULT_ACTION_TIMEOUT = 10_000;
const DEFAULT_NAV_TIMEOUT = 30_000;

function consoleType(raw: ReturnType<ConsoleMessage["type"]>): ConsoleEntry["type"] {
  switch (raw) {
    case "log":
    case "info":
    case "warning":
    case "error":
    case "debug":
      return raw;
    default:
      return "other";
  }
}

function capHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers).slice(0, 20)) {
    result[key] = value.slice(0, 300);
  }
  return result;
}

function jsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/** Playwright-backed implementation of the provider-agnostic BrowserPage. */
export class PlaywrightPage implements BrowserPage {
  private currentRefMap = new RefMap();
  private readonly consoleLog: ConsoleEntry[] = [];
  private readonly networkLog: NetworkEntry[] = [];
  private readonly requestEntries = new Map<Request, NetworkEntry>();
  private readonly requestStarts = new Map<Request, number>();
  private cachedSnapshot: PageSnapshot | null = null;

  constructor(
    private readonly pageId: string,
    private readonly page: Page,
    private readonly collector: ArtifactCollector,
  ) {
    this.page.on("console", (message) => {
      const location = message.location();
      this.consoleLog.push({
        type: consoleType(message.type()),
        text: message.text(),
        location: location.url
          ? { url: location.url, line: location.line, column: location.column }
          : undefined,
        timestamp: new Date(message.timestamp() || Date.now()).toISOString(),
      });
    });

    this.page.on("pageerror", (error) => {
      this.consoleLog.push({
        type: "error",
        text: error.message,
        timestamp: new Date().toISOString(),
      });
    });

    this.page.on("request", (request) => {
      const entry: NetworkEntry = {
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        timestamp: new Date().toISOString(),
        requestHeaders: capHeaders(request.headers()),
      };
      this.networkLog.push(entry);
      this.requestEntries.set(request, entry);
      this.requestStarts.set(request, Date.now());
    });

    this.page.on("response", (response) => {
      const request = response.request();
      const entry = this.requestEntries.get(request);
      const started = this.requestStarts.get(request);
      if (!entry) return;
      entry.status = response.status();
      entry.statusText = response.statusText();
      entry.responseHeaders = capHeaders(response.headers());
      if (started !== undefined) entry.durationMs = Math.max(0, Date.now() - started);
    });

    this.page.on("requestfailed", (request) => {
      const entry = this.requestEntries.get(request);
      const started = this.requestStarts.get(request);
      if (!entry) return;
      entry.error = request.failure()?.errorText ?? "request failed";
      if (started !== undefined) entry.durationMs = Math.max(0, Date.now() - started);
    });
  }

  /** Access to the underlying page, used only by the context wrapper. */
  nativePage(): Page {
    return this.page;
  }

  id(): string {
    return this.pageId;
  }

  async url(): Promise<string> {
    return this.page.url();
  }

  async title(): Promise<string> {
    try {
      return await this.page.title();
    } catch {
      return "";
    }
  }

  isClosed(): boolean {
    return this.page.isClosed();
  }

  private failure(
    action: string,
    target: string | undefined,
    started: number,
    error: unknown,
  ): ActionResult {
    return {
      action,
      target,
      success: false,
      durationMs: Math.max(0, Date.now() - started),
      timestamp: new Date().toISOString(),
      details: {},
      error: toErrorMessage(error),
    };
  }

  private success(
    action: BrowserAction,
    started: number,
    details: Record<string, unknown>,
  ): ActionResult {
    return {
      action: action.name,
      target: action.target,
      value: action.value,
      success: true,
      durationMs: Math.max(0, Date.now() - started),
      timestamp: new Date().toISOString(),
      details,
    };
  }

  private resolveSelector(refOrSelector?: string): string | null {
    if (!refOrSelector) return null;
    if (refOrSelector.startsWith("ref@")) {
      const resolved = this.currentRefMap.get(refOrSelector);
      return resolved || null;
    }
    return refOrSelector;
  }

  private locatorFor(selector: string): Locator {
    const isXPath = selector.startsWith("//") || selector.startsWith("(//");
    return this.page.locator(isXPath ? `xpath=${selector}` : selector);
  }

  async navigate(url: string): Promise<ActionResult> {
    const started = Date.now();
    const redirectedFrom = this.page.url();
    try {
      const response = await this.page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: DEFAULT_NAV_TIMEOUT,
      });
      this.cachedSnapshot = null;
      return {
        action: "navigate",
        target: url,
        success: true,
        durationMs: Math.max(0, Date.now() - started),
        timestamp: new Date().toISOString(),
        details: {
          status: response?.status() ?? 0,
          url: this.page.url(),
          ...(redirectedFrom && redirectedFrom !== "about:blank"
            ? { redirectedFrom }
            : {}),
        },
      };
    } catch (error) {
      return this.failure("navigate", url, started, error);
    }
  }

  async reload(): Promise<ActionResult> {
    const started = Date.now();
    try {
      const response = await this.page.reload({
        waitUntil: "domcontentloaded",
        timeout: DEFAULT_NAV_TIMEOUT,
      });
      this.cachedSnapshot = null;
      return {
        action: "reload",
        target: this.page.url(),
        success: true,
        durationMs: Math.max(0, Date.now() - started),
        timestamp: new Date().toISOString(),
        details: { status: response?.status() ?? 0, url: this.page.url() },
      };
    } catch (error) {
      return this.failure("reload", this.page.url(), started, error);
    }
  }

  async goBack(): Promise<ActionResult> {
    const started = Date.now();
    try {
      const response = await this.page.goBack({
        waitUntil: "domcontentloaded",
        timeout: DEFAULT_NAV_TIMEOUT,
      });
      this.cachedSnapshot = null;
      return {
        action: "goBack",
        target: this.page.url(),
        success: true,
        durationMs: Math.max(0, Date.now() - started),
        timestamp: new Date().toISOString(),
        details: { status: response?.status() ?? 0, url: this.page.url() },
      };
    } catch (error) {
      return this.failure("goBack", this.page.url(), started, error);
    }
  }

  async snapshot(options?: SnapshotOptions): Promise<PageSnapshot> {
    if (!options && this.cachedSnapshot) return this.cachedSnapshot;
    const { snapshot, refMap } = await inspectPage(this.page, options);
    this.currentRefMap = refMap;
    this.cachedSnapshot = snapshot;
    return snapshot;
  }

  async accessibilityTree(): Promise<string> {
    return (await this.snapshot()).accessibilityTree;
  }

  async dom(options?: SnapshotOptions): Promise<string> {
    return (await this.snapshot(options)).dom;
  }

  async findElement(refOrSelector: string): Promise<ElementDescriptor | null> {
    const selector = this.resolveSelector(refOrSelector);
    if (!selector) return null;
    try {
      const locator = this.locatorFor(selector).first();
      if ((await locator.count()) === 0) return null;
      const found = (await locator.evaluate((el: Element, css: string) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const attributes: Record<string, string> = {};
        for (const key of [
          "id",
          "name",
          "type",
          "placeholder",
          "aria-label",
          "aria-expanded",
          "href",
          "value",
          "class",
        ]) {
          const value =
            key === "value" && "value" in el
              ? String((el as HTMLInputElement).value ?? "")
              : el.getAttribute(key);
          if (value) attributes[key] = value.slice(0, 200);
        }
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute("type") ?? "").toLowerCase();
        let checked: boolean | undefined;
        if (tag === "input" && (type === "checkbox" || type === "radio")) {
          checked = (el as HTMLInputElement).checked;
        } else if (el.hasAttribute("aria-checked")) {
          checked = el.getAttribute("aria-checked") === "true";
        }
        const id = el.getAttribute("id");
        return {
          tag,
          role: el.getAttribute("role") ?? undefined,
          name:
            el.getAttribute("aria-label")?.trim() ||
            el.getAttribute("title")?.trim() ||
            el.textContent?.trim().slice(0, 240) ||
            undefined,
          text: el.textContent?.trim().slice(0, 240) || undefined,
          selector: css,
          xpath: id ? `//*[@id='${id.replace(/'/g, "\\'")}']` : undefined,
          attributes,
          boundingBox: {
            x: Math.round(rect.x * 100) / 100,
            y: Math.round(rect.y * 100) / 100,
            width: Math.round(rect.width * 100) / 100,
            height: Math.round(rect.height * 100) / 100,
          },
          visible:
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            Number(style.opacity) > 0 &&
            rect.width > 0 &&
            rect.height > 0,
          enabled:
            !el.hasAttribute("disabled") &&
            el.getAttribute("aria-disabled") !== "true" &&
            !el.closest("fieldset[disabled]"),
          focused: document.activeElement === el,
          checked,
        };
      }, selector)) as Omit<ElementDescriptor, "ref">;

      const ref = refOrSelector.startsWith("ref@")
        ? refOrSelector
        : this.currentRefMap.get(selector) || `selector:${selector}`;
      return { ref, ...found };
    } catch {
      return null;
    }
  }

  async act(action: BrowserAction): Promise<ActionResult> {
    const started = Date.now();
    try {
      let details: Record<string, unknown> = {};

      switch (action.name) {
        case "navigate": {
          const url = action.value ?? action.target ?? "";
          const result = await this.navigate(url);
          return { ...result, action: "navigate", target: url };
        }
        case "screenshot": {
          const artifact = await this.screenshot({
            name: action.target ?? "screenshot",
            fullPage: Boolean(action.metadata?.fullPage),
          });
          details = {
            id: artifact.id,
            path: artifact.path,
            fullPage: artifact.fullPage,
          };
          break;
        }
        case "wait": {
          const waitMs = Math.max(0, action.amount ?? 0);
          await this.page.waitForTimeout(waitMs);
          details = { waitedMs: waitMs };
          break;
        }
        case "evaluate": {
          const expression = action.value ?? "";
          const fn = new Function(`"use strict"; return (${expression});`) as () => unknown;
          details = { value: jsonSafe(await this.page.evaluate(fn)) };
          break;
        }
        case "press": {
          const key = action.key ?? action.value ?? "";
          await this.page.keyboard.press(key);
          details = { key };
          this.cachedSnapshot = null;
          break;
        }
        case "scroll": {
          const pixels = action.amount ?? 100;
          const direction = action.direction ?? "down";
          const dx = direction === "right" ? pixels : direction === "left" ? -pixels : 0;
          const dy = direction === "down" ? pixels : direction === "up" ? -pixels : 0;
          const selector = action.target ? this.resolveSelector(action.target) : null;
          if (selector) {
            await this.locatorFor(selector).hover({ timeout: action.timeout ?? DEFAULT_ACTION_TIMEOUT });
          }
          await this.page.mouse.wheel(dx, dy);
          details = { dx, dy, selector: selector ?? undefined };
          break;
        }
        default: {
          const selector = this.resolveSelector(action.target);
          if (!selector) {
            throw new Error(`Could not resolve target "${action.target ?? ""}"`);
          }
          const locator = this.locatorFor(selector);
          const timeout = action.timeout ?? DEFAULT_ACTION_TIMEOUT;
          const force = action.force ?? false;
          const text = action.value ?? "";
          switch (action.name) {
            case "click":
              await locator.click({ timeout, force });
              details = { selector };
              break;
            case "dblclick":
              await locator.dblclick({ timeout, force });
              details = { selector };
              break;
            case "hover":
              await locator.hover({ timeout, force });
              details = { selector };
              break;
            case "type":
              await locator.pressSequentially(text, { timeout });
              details = { selector, text };
              break;
            case "fill":
              await locator.fill(text, { timeout, force });
              details = { selector, text };
              break;
            case "select":
              await locator.selectOption(text, { timeout });
              details = { selector, value: text };
              break;
            case "check":
              await locator.check({ timeout, force });
              details = { selector };
              break;
            case "uncheck":
              await locator.uncheck({ timeout, force });
              details = { selector };
              break;
            default:
              details = { selector };
          }
          this.cachedSnapshot = null;
        }
      }

      return this.success(action, started, details);
    } catch (error) {
      return this.failure(action.name, action.target, started, error);
    }
  }

  async screenshot(options?: ScreenshotOptions): Promise<ScreenshotArtifact> {
    const id = newId("art");
    const name = options?.name ?? "screenshot";
    const slug = name
      .toLowerCase()
      .replace(/\.(png|jpe?g|webp|gif)$/, "")
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "screenshot";
    const requested = options?.path;
    const path = requested
      ? isAbsolute(requested)
        ? requested
        : join(this.collector.dir, requested)
      : join(this.collector.dir, `${id}-${slug}.png`);
    const fullPage = options?.fullPage ?? false;
    ensureDir(dirname(path));

    await this.page.screenshot({ fullPage, path });
    const artifact: ScreenshotArtifact = {
      kind: "screenshot",
      id,
      name,
      path,
      createdAt: new Date().toISOString(),
      sizeBytes: fileSize(path),
      fullPage,
    };
    await this.collector.add(artifact);
    return artifact;
  }

  consoleEntries(): ConsoleEntry[] {
    return [...this.consoleLog];
  }

  networkEntries(): NetworkEntry[] {
    return [...this.networkLog];
  }

  clearMonitor(): void {
    this.consoleLog.length = 0;
    this.networkLog.length = 0;
    this.requestEntries.clear();
    this.requestStarts.clear();
  }

  async waitForLoadState(
    state?: "load" | "domcontentloaded" | "networkidle",
  ): Promise<void> {
    try {
      await this.page.waitForLoadState(state ?? "load");
    } catch {
      // A navigation may have raced with the wait; callers can retry.
    }
  }

  async close(): Promise<void> {
    await this.page.close().catch(() => undefined);
  }
}
