import type { BrowserPage, ElementDescriptor, PageSnapshot } from "../browser/types.js";
import {
  asString,
  elementSearchText,
  extractQuotedValue,
  inferAssertionType,
  scoreElement,
} from "./localProvider.js";
import type { AssertionEvaluator, AssertionOutcome, AssertionStep } from "./types.js";

const ASSERTION_TYPES = new Set([
  "urlContains",
  "urlNotContains",
  "urlEquals",
  "textVisible",
  "textNotVisible",
  "elementVisible",
  "elementHidden",
  "elementExists",
  "titleContains",
  "custom",
]);

function compact(text: string, max = 240): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function bodyText(snapshot: PageSnapshot): string {
  const dom = snapshot.dom
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#\d+);/g, " ");
  return compact(`${dom} ${snapshot.accessibilityTree} ${(snapshot.elements ?? []).map(elementSearchText).join(" ")}`);
}

function expectedFrom(instruction: string): string {
  const quoted = extractQuotedValue(instruction);
  if (quoted) return quoted;
  const cleaned = instruction
    .replace(/^(?:verify|assert|check|expect|confirm|ensure|validate|should see|must see)\s+/i, "")
    .replace(/^(?:that|the|a|an)\s+/i, "")
    .replace(/[.!?;:]+$/, "")
    .trim();
  return cleaned.split(/\s+/).filter(Boolean).slice(0, 6).join(" ") || "expected result";
}

function describe(element: ElementDescriptor): string {
  const label = element.name || element.text || element.attributes?.["aria-label"] || element.tag;
  return `${element.ref} ${element.tag}${element.role ? `[${element.role}]` : ""}${label ? ` "${compact(label, 60)}"` : ""}`;
}

function matchingElements(snapshot: PageSnapshot, query: string): ElementDescriptor[] {
  return (snapshot.elements ?? [])
    .map((element, index) => ({ element, index, score: scoreElement(query, element) }))
    .filter((item) => item.score >= 0.15)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((item) => item.element);
}

function snippetAround(text: string, needle: string): string {
  const index = text.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return compact(text, 240);
  const start = Math.max(0, index - 60);
  return compact(`${start > 0 ? "…" : ""}${text.slice(start, index + needle.length + 80)}`);
}

/** Evaluates assertions using only page snapshot data — no network required. */
export class SnapshotAssertionEvaluator implements AssertionEvaluator {
  async evaluate(_page: BrowserPage, step: AssertionStep, snapshot: PageSnapshot): Promise<AssertionOutcome> {
    const details = step as unknown as { assertion?: unknown; target?: unknown; expected?: unknown };
    // Keep the authored case: assertion names are camelCase (urlContains).
    const requested = asString(details.assertion);
    const assertion = ASSERTION_TYPES.has(requested) ? requested : inferAssertionType(step.instruction);
    const query = asString(details.target) || expectedFrom(step.instruction);
    // An explicitly authored value (even "") wins over text inferred from the instruction.
    const expected = details.expected !== undefined ? asString(details.expected) : expectedFrom(step.instruction);
    const text = bodyText(snapshot);
    const needle = expected.toLowerCase();
    const elements = matchingElements(snapshot, query || expected);
    const refs = elements.slice(0, 4).map(describe);

    let passed = false;
    let actual = compact(text, 240);
    let reasoning = `Checked "${step.instruction}" against the snapshot.`;
    let evidence: string[] = [];

    switch (assertion) {
      case "urlContains":
      case "urlEquals": {
        actual = snapshot.url;
        passed = assertion === "urlEquals" ? snapshot.url === expected : snapshot.url.toLowerCase().includes(needle);
        evidence = [snapshot.url];
        reasoning = passed
          ? `The page URL ${assertion === "urlEquals" ? "equals" : "contains"} "${expected}".`
          : `The page URL "${snapshot.url}" does not ${assertion === "urlEquals" ? "equal" : "contain"} "${expected}".`;
        break;
      }
      case "urlNotContains": {
        actual = snapshot.url;
        passed = !snapshot.url.toLowerCase().includes(needle);
        evidence = [snapshot.url];
        reasoning = passed
          ? `The page URL no longer contains "${expected}".`
          : `The page URL "${snapshot.url}" still contains "${expected}".`;
        break;
      }
      case "titleContains": {
        actual = snapshot.title;
        passed = snapshot.title.toLowerCase().includes(needle);
        evidence = [snapshot.title || "(empty title)"];
        reasoning = passed ? `The page title contains "${expected}".` : `The page title "${snapshot.title}" does not contain "${expected}".`;
        break;
      }
      case "textVisible":
      case "textNotVisible": {
        const found = text.toLowerCase().includes(needle) || elements.some((element) => {
          const candidate = `${element.name ?? ""} ${element.text ?? ""}`.toLowerCase();
          return candidate.includes(needle) && element.visible;
        });
        passed = assertion === "textVisible" ? found : !found;
        actual = found ? snippetAround(text, expected) : compact(text, 240);
        evidence = found ? (refs.length > 0 ? refs : [snippetAround(text, expected)]) : [`No visible occurrence of "${expected}" found.`];
        reasoning =
          assertion === "textVisible"
            ? found
              ? `Expected text "${expected}" was visible on the page.`
              : `Expected text "${expected}" was not visible on the page.`
            : found
              ? `Text "${expected}" was still visible although it should be absent.`
              : `Text "${expected}" was absent as expected.`;
        break;
      }
      case "elementVisible":
      case "elementExists":
      case "elementHidden": {
        const visible = elements.filter((element) => element.visible);
        passed = assertion === "elementHidden" ? elements.length === 0 || visible.length === 0 : visible.length > 0;
        actual = refs.length > 0 ? refs.join("; ") : `No element matched "${query}".`;
        evidence = refs.length > 0 ? refs : [`No element matched "${query}".`, compact(text, 160)];
        reasoning =
          assertion === "elementHidden"
            ? passed
              ? `No matching visible element was found for "${query}".`
              : `A matching element is still visible for "${query}".`
            : passed
              ? `Found ${visible.length} visible element(s) matching "${query}".`
              : `No visible element matched "${query}".`;
        break;
      }
      case "custom":
      default: {
        passed = expected ? text.toLowerCase().includes(needle) : true;
        actual = expected ? snippetAround(text, expected) : compact(text, 240);
        evidence = [actual];
        reasoning = expected
          ? `Custom assertion looked for "${expected}" in the rendered page text.`
          : "Custom assertion had no expected value; treated as satisfied by inspection.";
        break;
      }
    }

    return { passed, actual, expected, reasoning, evidence };
  }
}
