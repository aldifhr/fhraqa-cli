import type { BrowserAction } from "./types.js";

function quote(value: string | undefined): string {
  return value ? `"${value}"` : "";
}

/** Human-readable description used in reports and logs. */
export function describeAction(action: BrowserAction): string {
  const target = quote(action.target);
  switch (action.name) {
    case "navigate":
      return `navigate to ${target || quote(action.value)}`.trim();
    case "click":
      return `click ${target}`.trim();
    case "dblclick":
      return `double-click ${target}`.trim();
    case "type":
      return `type ${quote(action.value)}${target ? ` into ${target}` : ""}`.trim();
    case "fill":
      return `fill ${target} with ${quote(action.value)}`.trim();
    case "select":
      return `select ${quote(action.value)}${target ? ` in ${target}` : ""}`.trim();
    case "scroll":
      return `scroll ${action.direction ?? "down"} ${action.amount ?? 0}px${target ? ` on ${target}` : ""}`.trim();
    case "hover":
      return `hover ${target}`.trim();
    case "press":
      return `press ${quote(action.key ?? action.value)}`.trim();
    case "check":
      return `check ${target}`.trim();
    case "uncheck":
      return `uncheck ${target}`.trim();
    case "screenshot":
      return `screenshot${target ? ` ${target}` : ""}`.trim();
    case "wait":
      return `wait ${action.amount ?? 0}ms`.trim();
    case "evaluate":
      return `evaluate ${quote(action.value)}`.trim();
  }
}

/** Navigation, waiting, screenshots and evaluation do not mutate the page. */
export function isMutation(action: BrowserAction): boolean {
  return !(
    action.name === "navigate" ||
    action.name === "wait" ||
    action.name === "screenshot" ||
    action.name === "evaluate"
  );
}

/** Per-action timeout override, falling back to the caller's default. */
export function actionTimeout(action: BrowserAction, defaultTimeout: number): number {
  return typeof action.timeout === "number" && action.timeout > 0
    ? action.timeout
    : defaultTimeout;
}
