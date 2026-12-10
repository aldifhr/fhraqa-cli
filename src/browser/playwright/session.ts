import type {
  Browser as NativeBrowser,
  BrowserContext as NativeBrowserContext,
} from "playwright-core";
import type {
  ArtifactCollector,
  BrowserContext,
  BrowserPage,
  BrowserSession,
} from "../types.js";
import { PlaywrightContext } from "./context.js";

/** Owns the browser lifecycle for one launched session. */
export class PlaywrightSession implements BrowserSession {
  private readonly contextWrapper: PlaywrightContext;
  private closed = false;

  constructor(
    private readonly sessionId: string,
    private readonly browser: NativeBrowser,
    context: NativeBrowserContext,
    private readonly collector: ArtifactCollector,
    private readonly provider: string,
    private readonly closeHook?: (phase: "before" | "after") => void | Promise<void>,
  ) {
    this.contextWrapper = new PlaywrightContext(
      `${sessionId}-ctx`,
      context,
      collector,
    );
  }

  id(): string {
    return this.sessionId;
  }

  providerName(): string {
    return this.provider;
  }

  async context(): Promise<BrowserContext> {
    return this.contextWrapper;
  }

  async page(): Promise<BrowserPage> {
    return this.contextWrapper.primaryPage();
  }

  artifacts(): ArtifactCollector {
    return this.collector;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.closeHook) {
      await Promise.resolve(this.closeHook("before")).catch(() => undefined);
    }
    await this.contextWrapper.close().catch(() => undefined);
    await this.browser.close().catch(() => undefined);
    if (this.closeHook) {
      await Promise.resolve(this.closeHook("after")).catch(() => undefined);
    }
  }
}
