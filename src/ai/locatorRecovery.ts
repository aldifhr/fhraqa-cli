import type { BrowserPage, PageSnapshot } from "../browser/types.js";
import type { ElementResolver, LocatorRecovery, RecoverySuggestion } from "./types.js";

/** Finds a replacement locator by scoring the page snapshot against intent. */
export class ScoringLocatorRecovery implements LocatorRecovery {
  private readonly resolver: ElementResolver;

  constructor(resolver: ElementResolver) {
    this.resolver = resolver;
  }

  async recover(
    page: BrowserPage,
    failedSelector: string,
    snapshot: PageSnapshot,
    intent: string,
  ): Promise<RecoverySuggestion | null> {
    const selectorWords = failedSelector
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[^a-zA-Z0-9\s-]/g, " ")
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const query = `${intent} ${selectorWords}`.replace(/\s+/g, " ").trim();
    const resolution = await this.resolver.resolve(page, query || failedSelector || intent, snapshot);
    if (resolution.confidence < 0.2 || (!resolution.ref && !resolution.selector)) return null;
    return {
      ...(resolution.selector ? { selector: resolution.selector } : {}),
      ...(resolution.ref ? { ref: resolution.ref } : {}),
      confidence: resolution.confidence,
      reasoning: `Replaced failed selector "${failedSelector}" using "${query}"; ${resolution.reasoning}`,
    };
  }
}
