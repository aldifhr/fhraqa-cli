import type { BrowserPage, ElementDescriptor, PageSnapshot } from "../browser/types.js";
import { clamp, asNumber, asRecord, asString, scoreElement } from "./localProvider.js";
import type { AIProvider, ElementResolution, ElementResolver } from "./types.js";

function emptySnapshot(url = ""): PageSnapshot {
  return {
    url,
    title: "",
    timestamp: new Date().toISOString(),
    elements: [],
    accessibilityTree: "",
    dom: "",
    frames: 0,
  };
}

function describe(element: ElementDescriptor): string {
  return `${element.ref} (${element.role ?? element.tag}${element.name ? ` "${element.name}"` : ""})`;
}

/** Resolves natural-language element descriptions against a page snapshot. */
export class ScoringElementResolver implements ElementResolver {
  private readonly provider?: AIProvider;

  constructor(provider?: AIProvider) {
    this.provider = provider;
  }

  async resolve(page: BrowserPage, instruction: string, snapshot?: PageSnapshot): Promise<ElementResolution> {
    let current = snapshot;
    if (!current) {
      try {
        current = await page.snapshot();
      } catch {
        current = emptySnapshot();
      }
    }
    const elements = current.elements ?? [];
    const scored = elements
      .map((element, index) => ({ element, index, score: scoreElement(instruction, element) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);

    let reasoning = `Scored ${elements.length} element(s) for "${instruction}"; best match ${
      scored[0] ? describe(scored[0].element) : "none"
    }.`;

    const shouldAskProvider =
      this.provider?.isConfigured() === true && this.provider.name !== "local";
    if (shouldAskProvider && scored.length > 0) {
      try {
        const response = await this.provider!.completeJson<unknown>({
          task: "resolve",
          system:
            "You are an element resolver. Choose the element ref that best matches the instruction. " +
            "Return ref, selector, confidence (0..1), reasoning and candidates.",
          prompt: `Instruction: ${instruction}\nPage: ${current.url}\nTitle: ${current.title}`,
          temperature: 0,
          hints: {
            instruction,
            candidates: scored.slice(0, 5).map((item) => item.element),
            snapshotSummary: `URL ${current.url}; title "${current.title}"`,
          },
        });
        const record = asRecord(response);
        const ref = asString(record?.ref);
        const providerConfidence = clamp(asNumber(record?.confidence, 0));
        const match = scored.find((item) => item.element.ref === ref);
        if (match) {
          match.score = clamp(match.score * 0.7 + providerConfidence * 0.3);
          scored.sort((a, b) => b.score - a.score || a.index - b.index);
          reasoning += ` AI provider suggested ${ref} with confidence ${providerConfidence.toFixed(2)}.`;
        }
      } catch {
        // Scoring heuristics remain authoritative when the provider fails.
      }
    }

    const best = scored[0];
    return {
      ...(best?.element.ref ? { ref: best.element.ref } : {}),
      ...(best ? { selector: best.element.selector ?? best.element.ref } : {}),
      confidence: best?.score ?? 0,
      reasoning: scored.length === 0 ? `${reasoning} No candidates found.` : reasoning,
      candidates: scored.slice(0, 5).map((item) => item.element),
    };
  }
}
