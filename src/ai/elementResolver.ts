import type { BrowserPage, ElementDescriptor, PageSnapshot } from "../browser/types.js";
import { sleep } from "../utils/id.js";
import {
  clamp,
  asNumber,
  asRecord,
  asString,
  elementSearchText,
  scoreElement,
  tokenize,
} from "./localProvider.js";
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
    const wanted = new Set(tokenize(instruction));

    /**
     * A candidate must share at least one exact word with the instruction.
     * Without this, partial-substring noise can make "Add to cart" match a
     * "Login" button when the snapshot is stale or the element is absent.
     */
    const hasExactOverlap = (element: ElementDescriptor): boolean => {
      const words = new Set(tokenize(elementSearchText(element)));
      for (const word of wanted) {
        if (word.length > 2 && words.has(word)) return true;
      }
      return false;
    };

    let candidates = elements.filter(hasExactOverlap);
    // A caller-supplied snapshot can be stale right after a navigation or SPA
    // render. If nothing matches, poll the live page briefly before giving up.
    if (candidates.length === 0 && snapshot) {
      for (let attempt = 0; attempt < 3 && candidates.length === 0; attempt += 1) {
        await sleep(attempt === 0 ? 0 : 400);
        try {
          current = await page.snapshot({ fresh: true });
          elements.splice(0, elements.length, ...(current.elements ?? []));
          candidates = elements.filter(hasExactOverlap);
        } catch {
          break; // Keep the original snapshot; resolution reports no match.
        }
      }
    }
    const scored = candidates
      .map((element) => ({ element, index: elements.indexOf(element), score: scoreElement(instruction, element) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);

    let reasoning =
      candidates.length === elements.length
        ? `Scored ${elements.length} element(s) for "${instruction}"; best match ${scored[0] ? describe(scored[0].element) : "none"}.`
        : `Scored ${elements.length} element(s) for "${instruction}", ${candidates.length} share a word with it; best match ${scored[0] ? describe(scored[0].element) : "none"}.`;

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
          // The model decides; heuristics only supplied the candidate set.
          match.score = clamp(Math.max(match.score, providerConfidence));
          scored.sort((a, b) => b.score - a.score || a.index - b.index);
          const position = scored.indexOf(match);
          if (position > 0) {
            scored.splice(position, 1);
            scored.unshift(match);
          }
          reasoning += ` AI provider selected ${ref} with confidence ${providerConfidence.toFixed(2)}.`;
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
