import type { AssertionStep } from "../ai/types.js";
import type { ElementDescriptor } from "../browser/types.js";

export interface SimpleAssertionFacts {
  url: string;
  title: string;
  text: string;
  elements: ElementDescriptor[];
}

export interface SimpleAssertionResult {
  passed: boolean;
  actual: string;
  reasoning: string;
}

const MAX_ACTUAL = 300;

function cap(value: string): string {
  return value.length > MAX_ACTUAL ? value.slice(0, MAX_ACTUAL) : value;
}

function lower(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

/**
 * Infer a stable assertion name from the natural-language instruction of a
 * step. An explicit `assertion` field always wins; otherwise keywords are
 * checked in priority order (most specific first).
 */
export function inferAssertion(step: AssertionStep): string {
  if (step.assertion) return step.assertion;
  const text = lower(step.instruction);
  const has = (...needles: string[]): boolean => needles.some((needle) => text.includes(needle));

  if (has("url")) {
    if (has("equal", "exact", "should be", " is ", "matches")) return "urlEquals";
    return "urlContains";
  }
  if (has("title")) {
    return "titleContains";
  }
  if (has("element", "button", "link", "field", "input")) {
    if (has("not visible", "invisible", "hidden", "not displayed", "disappear")) return "elementHidden";
    if (has("exist", "present", "found")) return "elementExists";
    if (has("visible", "displayed", "appear", "show")) return "elementVisible";
  }
  if (has("not visible", "invisible", "hidden", "not displayed", "disappear", "not show")) {
    return "textNotVisible";
  }
  if (has("not contain", "not include", "doesn't contain", "does not contain", "absent", "missing")) {
    return "textNotVisible";
  }
  if (has("visible", "displayed", "appear", "show")) return "textVisible";
  if (has("contain", "include", "see ", "read ", "text")) return "textVisible";
  if (has("exist", "present", "found")) return "elementExists";
  return "custom";
}

function findElement(elements: ElementDescriptor[], needle: string): ElementDescriptor | undefined {
  const wanted = lower(needle).trim();
  if (!wanted) return undefined;
  return elements.find((element) => {
    if (lower(element.ref) === wanted) return true;
    if (wanted && lower(element.selector).includes(wanted)) return true;
    if (lower(element.name).includes(wanted)) return true;
    if (lower(element.tag) === wanted) return true;
    if (element.text && lower(element.text).includes(wanted)) return true;
    return Object.values(element.attributes ?? {}).some((value) => lower(value).includes(wanted));
  });
}

function describeElement(element: ElementDescriptor | undefined): string {
  if (!element) return "no matching element";
  const name = element.name ? ` name="${element.name}"` : "";
  const text = element.text ? ` text="${element.text}"` : "";
  return cap(`<${element.tag}${name}${text}> visible=${element.visible} enabled=${element.enabled}`);
}

/**
 * Pure, deterministic fallback evaluator. The AI assertion evaluator is used
 * by the runner when available; this function is the offline/simple path and
 * is intentionally free of side effects.
 */
export function evaluateSimpleAssertion(
  kind: string,
  facts: SimpleAssertionFacts,
  target?: string,
  expected?: string,
): SimpleAssertionResult {
  const url = typeof facts.url === "string" ? facts.url : "";
  const title = typeof facts.title === "string" ? facts.title : "";
  const text = typeof facts.text === "string" ? facts.text : "";
  const elements = Array.isArray(facts.elements) ? facts.elements : [];
  const needle = target ?? expected ?? "";
  const wanted = needle.trim();
  const result = (passed: boolean, actual: string, reasoning: string): SimpleAssertionResult => ({
    passed,
    actual: cap(actual),
    reasoning,
  });

  switch (kind) {
    case "urlContains":
      return result(
        wanted.length > 0 && lower(url).includes(lower(wanted)),
        url,
        wanted ? `Checked whether the URL contains "${wanted}" (case-insensitive).` : "No URL fragment was provided.",
      );
    case "urlNotContains":
      return result(
        wanted.length > 0 && !lower(url).includes(lower(wanted)),
        url,
        wanted ? `Checked that the URL does not contain "${wanted}" (case-insensitive).` : "No URL fragment was provided.",
      );
    case "urlEquals":
      return result(
        lower(url.trim()) === lower(wanted.trim()),
        url,
        `Checked whether the URL equals "${wanted}" (case-insensitive).`,
      );
    case "titleContains":
      return result(
        wanted.length > 0 && lower(title).includes(lower(wanted)),
        title,
        wanted ? `Checked whether the title contains "${wanted}" (case-insensitive).` : "No title fragment was provided.",
      );
    case "textVisible":
      return result(
        wanted.length > 0 && lower(text).includes(lower(wanted)),
        text,
        wanted ? `Checked whether the page text contains "${wanted}" (case-insensitive).` : "No text fragment was provided.",
      );
    case "textNotVisible":
      return result(
        wanted.length > 0 && !lower(text).includes(lower(wanted)),
        text,
        wanted ? `Checked that the page text does not contain "${wanted}" (case-insensitive).` : "No text fragment was provided.",
      );
    case "elementVisible": {
      const element = findElement(elements, wanted);
      return result(
        Boolean(element && element.visible),
        describeElement(element),
        element
          ? `Element "${wanted}" was found and is ${element.visible ? "visible" : "hidden"}.`
          : `No element matching "${wanted}" was found.`,
      );
    }
    case "elementHidden": {
      const element = findElement(elements, wanted);
      const passed = !element || !element.visible;
      return result(
        passed,
        describeElement(element),
        !element
          ? `No element matching "${wanted}" was found, so it is not visible.`
          : `Element "${wanted}" is ${element.visible ? "visible" : "hidden"}.`,
      );
    }
    case "elementExists": {
      const element = findElement(elements, wanted);
      return result(
        Boolean(element),
        describeElement(element),
        element ? `An element matching "${wanted}" exists.` : `No element matching "${wanted}" was found.`,
      );
    }
    case "custom":
    default: {
      // Best-effort heuristic for custom instructions. A semantic evaluator is
      // preferred; here we fall back to a case-insensitive text containment.
      const probe = wanted || lower(target ?? expected ?? "");
      const passed = probe.length > 0 && lower(text).includes(lower(probe));
      return result(
        passed,
        text,
        `Custom assertion evaluated heuristically by checking page text for "${probe}".`,
      );
    }
  }
}
