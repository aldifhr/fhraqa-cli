/** A single entry in a snapshot's ref table. */
export interface RefEntry {
  ref: string;
  selector: string;
}

/**
 * Maps the stable refs used in a snapshot (`ref@1`) to the CSS/XPath selector
 * they were generated from. A fresh map is produced for every snapshot so refs
 * are only meaningful for the snapshot that produced them.
 */
export class RefMap {
  private selectorToRef = new Map<string, string>();
  private refToSelector = new Map<string, string>();
  private next = 1;

  /** Clear all refs and restart numbering at 1. */
  reset(): void {
    this.selectorToRef.clear();
    this.refToSelector.clear();
    this.next = 1;
  }

  /** Register a selector, reusing an existing ref for an identical selector. */
  put(selector: string): string {
    const existing = this.selectorToRef.get(selector);
    if (existing !== undefined) return existing;
    const ref = `ref@${this.next++}`;
    this.selectorToRef.set(selector, ref);
    this.refToSelector.set(ref, selector);
    return ref;
  }

  /**
   * Resolve a ref to its selector. Values that are not refs are selectors
   * already and are returned unchanged. Unknown refs resolve to `""` so
   * callers can detect them without building an invalid locator.
   */
  get(refOrSelector: string): string {
    if (refOrSelector.startsWith("ref@")) {
      return this.refToSelector.get(refOrSelector) ?? "";
    }
    return refOrSelector;
  }

  has(ref: string): boolean {
    return this.refToSelector.has(ref);
  }

  entries(): RefEntry[] {
    return [...this.selectorToRef].map(([selector, ref]) => ({ ref, selector }));
  }
}
