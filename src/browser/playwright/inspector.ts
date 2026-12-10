import type { Page } from "playwright-core";
import type {
  ElementDescriptor,
  PageSnapshot,
  SnapshotOptions,
} from "../types.js";
import { RefMap } from "./refMap.js";

/** Internal shape returned from the browser; `depth` is used for the tree. */
interface RawElement extends Omit<ElementDescriptor, "ref"> {
  depth: number;
}

interface EvaluateOptions {
  maxElements: number;
  includeHidden: boolean;
  interactiveOnly: boolean;
}

const TREE_LIMIT = 12_000;
const TEXT_LIMIT = 240;
const ATTR_LIMIT = 200;

/**
 * Inspect the live DOM with a single `page.evaluate` call. Playwright's
 * accessibility snapshot API is deliberately avoided so behavior stays stable
 * across Playwright versions.
 */
export async function inspectPage(
  page: Page,
  options?: SnapshotOptions & { maxElements?: number },
): Promise<{ snapshot: PageSnapshot; refMap: RefMap }> {
  const evaluateOptions: EvaluateOptions = {
    maxElements: Math.max(1, options?.maxElements ?? 500),
    includeHidden: options?.includeHidden ?? false,
    interactiveOnly: options?.interactiveOnly ?? false,
  };
  const maxDomChars = Math.max(1, options?.maxDomChars ?? 30_000);

  const rawElements = (await page.evaluate((opts: EvaluateOptions) => {
    const TEXT_CAP = 240;
    const ATTR_CAP = 200;
    const INTERACTIVE = new Set([
      "a",
      "button",
      "input",
      "select",
      "textarea",
      "summary",
      "option",
    ]);
    const SKIP = new Set([
      "script",
      "style",
      "noscript",
      "template",
      "head",
      "meta",
      "link",
      "title",
      "base",
    ]);

    function ident(value: string): string {
      if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)) return value;
      let out = "";
      for (const ch of value) {
        out += /[A-Za-z0-9_-]/.test(ch) ? ch : `\\${ch}`;
      }
      return out || "unnamed";
    }

    function attr(value: string): string {
      return JSON.stringify(value);
    }

    function xpathLiteral(value: string): string {
      if (!value.includes("'")) return `'${value}'`;
      if (!value.includes('"')) return `"${value}"`;
      const parts = value.split("'").map((part) => `'${part}'`);
      return `concat(${parts.join(", '\"', ")})`;
    }

    function cssSelector(el: Element): string {
      const parts: string[] = [];
      let node: Element | null = el;
      let guard = 0;
      while (node && node.nodeType === 1 && guard < 14) {
        guard++;
        const current: Element = node;
        const tag = current.tagName.toLowerCase();
        if (tag === "html") break;

        const id = current.getAttribute("id");
        if (id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(id) && parts.length === 0) {
          const anchor = `#${ident(id)}`;
          try {
            if (document.querySelectorAll(anchor).length === 1) {
              parts.unshift(anchor);
              break;
            }
          } catch {
            // Fall through to the path-based selector.
          }
        }

        let segment = tag;
        const name = current.getAttribute("name");
        if (name) {
          segment += `[name=${attr(name)}]`;
        } else {
          const ariaLabel = current.getAttribute("aria-label");
          if (ariaLabel) segment += `[aria-label=${attr(ariaLabel)}]`;
        }

        const parent: Element | null = current.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(
            (child) => child.tagName === current.tagName,
          );
          if (siblings.length > 1) {
            segment += `:nth-of-type(${siblings.indexOf(current) + 1})`;
          }
        }

        parts.unshift(segment);
        node = parent;
      }
      return parts.join(" > ") || el.tagName.toLowerCase();
    }

    function xpath(el: Element): string {
      const id = el.getAttribute("id");
      if (id) return `//*[@id=${xpathLiteral(id)}]`;
      const parts: string[] = [];
      let node: Element | null = el;
      let guard = 0;
      while (node && node.nodeType === 1 && guard < 14) {
        guard++;
        const current: Element = node;
        let segment = current.tagName.toLowerCase();
        const parent: Element | null = current.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(
            (child) => child.tagName === current.tagName,
          );
          if (siblings.length > 1) {
            segment += `[${siblings.indexOf(current) + 1}]`;
          }
        }
        parts.unshift(segment);
        node = parent;
      }
      return `/${parts.join("/")}`;
    }

    function inferRole(el: Element, tag: string): string | undefined {
      const explicit = el.getAttribute("role");
      if (explicit) return explicit.split(/\s+/)[0] || undefined;
      switch (tag) {
        case "a":
          return el.hasAttribute("href") ? "link" : "generic";
        case "button":
          return "button";
        case "input": {
          const type = (el.getAttribute("type") ?? "text").toLowerCase();
          if (type === "checkbox") return "checkbox";
          if (type === "radio") return "radio";
          if (["button", "submit", "reset", "image"].includes(type)) return "button";
          if (type === "number") return "spinbutton";
          if (type === "range") return "slider";
          if (type === "search") return "searchbox";
          if (type === "hidden") return undefined;
          return "textbox";
        }
        case "textarea":
          return "textbox";
        case "select":
          return el.hasAttribute("multiple") ? "listbox" : "combobox";
        case "img":
          return "img";
        case "nav":
          return "navigation";
        case "main":
          return "main";
        case "header":
          return "banner";
        case "footer":
          return "contentinfo";
        case "form":
          return "form";
        case "table":
          return "table";
        case "ul":
        case "ol":
          return "list";
        case "li":
          return "listitem";
        case "option":
          return "option";
        case "summary":
          return "button";
        case "details":
          return "group";
        case "dialog":
          return "dialog";
        case "h1":
        case "h2":
        case "h3":
        case "h4":
        case "h5":
        case "h6":
          return "heading";
        default:
          return undefined;
      }
    }

    function accessibleName(el: Element, tag: string): string | undefined {
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel?.trim()) return ariaLabel.trim().slice(0, TEXT_CAP);

      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const names = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
          .filter(Boolean);
        if (names.length > 0) return names.join(" ").slice(0, TEXT_CAP);
      }

      if (tag === "input") {
        const id = el.getAttribute("id");
        if (id) {
          try {
            const label = document.querySelector(`label[for=${attr(id)}]`);
            const text = label?.textContent?.trim();
            if (text) return text.slice(0, TEXT_CAP);
          } catch {
            // Ignore malformed id values in generated selectors.
          }
        }
        const wrapping = el.closest("label");
        const wrappingText = wrapping?.textContent?.trim();
        if (wrappingText) return wrappingText.slice(0, TEXT_CAP);
        const placeholder = el.getAttribute("placeholder");
        if (placeholder?.trim()) return placeholder.trim().slice(0, TEXT_CAP);
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        const value = (el as HTMLInputElement).value;
        if (value && ["submit", "reset", "button", "image"].includes(type)) {
          return value.slice(0, TEXT_CAP);
        }
      }

      if (tag === "img") {
        const alt = el.getAttribute("alt");
        if (alt?.trim()) return alt.trim().slice(0, TEXT_CAP);
      }

      const text = el.textContent?.trim();
      if (text) return text.slice(0, TEXT_CAP);

      const title = el.getAttribute("title");
      if (title?.trim()) return title.trim().slice(0, TEXT_CAP);

      const placeholder = el.getAttribute("placeholder");
      if (placeholder?.trim()) return placeholder.trim().slice(0, TEXT_CAP);

      return undefined;
    }

    function depthOf(el: Element): number {
      let depth = 0;
      let node: Element | null = el.parentElement;
      while (node && depth < 12) {
        depth++;
        node = node.parentElement;
      }
      return depth;
    }

    const result: RawElement[] = [];
    const allElements = Array.from(document.querySelectorAll("*"));
    for (const el of allElements) {
      if (result.length >= opts.maxElements) break;
      const tag = el.tagName.toLowerCase();
      if (SKIP.has(tag)) continue;

      if (
        opts.interactiveOnly &&
        !INTERACTIVE.has(tag) &&
        !el.hasAttribute("role") &&
        !el.hasAttribute("tabindex") &&
        !el.hasAttribute("contenteditable")
      ) {
        continue;
      }

      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity) > 0 &&
        rect.width > 0 &&
        rect.height > 0;
      if (!visible && !opts.includeHidden) continue;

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
        if (value) attributes[key] = value.slice(0, ATTR_CAP);
      }

      const enabled =
        !el.hasAttribute("disabled") &&
        el.getAttribute("aria-disabled") !== "true" &&
        !el.closest("fieldset[disabled]");

      const role = inferRole(el, tag);
      const name = accessibleName(el, tag);
      const text = el.textContent?.trim().slice(0, TEXT_CAP) || undefined;
      const selector = cssSelector(el);

      const element: RawElement = {
        tag,
        role,
        name,
        text,
        selector,
        xpath: xpath(el),
        attributes,
        boundingBox: {
          x: Math.round(rect.x * 100) / 100,
          y: Math.round(rect.y * 100) / 100,
          width: Math.round(rect.width * 100) / 100,
          height: Math.round(rect.height * 100) / 100,
        },
        visible,
        enabled,
        focused: document.activeElement === el,
        depth: depthOf(el),
      };

      const type = (el.getAttribute("type") ?? "").toLowerCase();
      if (tag === "input" && (type === "checkbox" || type === "radio")) {
        element.checked = (el as HTMLInputElement).checked;
      } else if (el.hasAttribute("aria-checked")) {
        element.checked = el.getAttribute("aria-checked") === "true";
      }

      result.push(element);
    }
    return result;
  }, evaluateOptions)) as RawElement[];

  const refMap = new RefMap();
  const elements: ElementDescriptor[] = [];
  const treeLines: string[] = [];

  for (const raw of rawElements) {
    const ref = refMap.put(raw.selector || raw.tag);
    const { depth, ...descriptor } = raw;
    elements.push({ ref, ...descriptor });

    const role = raw.role || raw.tag;
    const label = (raw.name || raw.text || raw.tag).replace(/\s+/g, " ").slice(0, 120);
    const indent = "  ".repeat(Math.min(depth, 10));
    treeLines.push(`${indent}${role} "${label}" [${ref}]`);
  }

  let accessibilityTree = treeLines.join("\n");
  if (accessibilityTree.length > TREE_LIMIT) {
    accessibilityTree = `${accessibilityTree.slice(0, TREE_LIMIT)}\n… [truncated]`;
  }

  const rawDom = await page.content();
  const dom =
    rawDom.length > maxDomChars
      ? `${rawDom.slice(0, maxDomChars)}\n<!-- truncated -->`
      : rawDom;

  const snapshot: PageSnapshot = {
    url: page.url(),
    title: await page.title().catch(() => ""),
    timestamp: new Date().toISOString(),
    elements,
    accessibilityTree,
    dom,
    frames: page.frames().length,
  };

  return { snapshot, refMap };
}
