import type {
  BrowserContext as NativeBrowserContext,
  Page as NativePage,
} from "playwright-core";
import type {
  ArtifactCollector,
  BrowserContext,
  BrowserPage,
} from "../types.js";
import { PlaywrightPage } from "./page.js";

/** Wraps a Playwright BrowserContext without leaking Playwright to callers. */
export class PlaywrightContext implements BrowserContext {
  private readonly wrapped = new Map<NativePage, PlaywrightPage>();
  private counter = 0;
  private closed = false;

  constructor(
    private readonly contextId: string,
    private readonly context: NativeBrowserContext,
    private readonly collector: ArtifactCollector,
  ) {}

  private wrap(page: NativePage): PlaywrightPage {
    const existing = this.wrapped.get(page);
    if (existing) return existing;
    const wrapper = new PlaywrightPage(
      `${this.contextId}-page-${++this.counter}`,
      page,
      this.collector,
    );
    this.wrapped.set(page, wrapper);
    return wrapper;
  }

  id(): string {
    return this.contextId;
  }

  async pages(): Promise<BrowserPage[]> {
    for (const native of this.context.pages()) this.wrap(native);
    for (const [native] of this.wrapped) {
      if (native.isClosed()) this.wrapped.delete(native);
    }
    return [...this.wrapped.values()];
  }

  async newPage(): Promise<BrowserPage> {
    return this.wrap(await this.context.newPage());
  }

  async primaryPage(): Promise<BrowserPage> {
    const existing = await this.pages();
    return existing[0] ?? this.newPage();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.context.close().catch(() => undefined);
    this.wrapped.clear();
  }

  async storageState(): Promise<Record<string, unknown>> {
    const state = await this.context.storageState();
    return state as unknown as Record<string, unknown>;
  }
}
