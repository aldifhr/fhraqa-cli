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
    case "upload":
      return `upload ${quote(action.value)} to ${target}`.trim();
    case "download":
      return `download from ${target} to ${quote(action.value)}`.trim();
    case "mock":
      return `mock ${target}`.trim();
    case "unmock":
      return `stop mocking ${target}`.trim();
    case "saveAuth":
      return `save authentication state to ${quote(action.value)}`.trim();
    case "loadAuth":
      return `load authentication state from ${quote(action.value)}`.trim();
    case "goBack":
      return "go back";
    case "goForward":
      return "go forward";
    case "refresh":
      return "refresh the page";
    case "cookie":
      return "set a cookie";
    case "header":
      return "set an HTTP header";
    case "localStorage":
      return `set localStorage ${quote(action.target ?? action.value)}`.trim();
    case "dialog":
      return `handle the next dialog (${action.value ?? "accept"})`;
    case "waitForUrl":
      return `wait for URL ${quote(action.target ?? action.value)}`.trim();
    case "checkPageContains":
      return `page contains ${quote(action.value ?? action.target)}`.trim();
    case "checkPageDoesNotContain":
      return `page does not contain ${quote(action.value ?? action.target)}`.trim();
    case "rightClick":
      return `right-click ${target}`.trim();
    case "focus":
      return `focus ${target}`.trim();
    case "blur":
      return "blur the active element";
    case "keyDown":
      return `hold key ${quote(action.key ?? action.value)}`.trim();
    case "keyUp":
      return `release key ${quote(action.key ?? action.value)}`.trim();
  }
}

/** Navigation, waiting, screenshots and evaluation do not mutate the page. */
export function isMutation(action: BrowserAction): boolean {
  return !(
    action.name === "navigate" ||
    action.name === "wait" ||
    action.name === "screenshot" ||
    action.name === "evaluate" ||
    action.name === "mock" ||
    action.name === "unmock" ||
    action.name === "saveAuth" ||
    action.name === "loadAuth"
  );
}

/** Per-action timeout override, falling back to the caller's default. */
export function actionTimeout(action: BrowserAction, defaultTimeout: number): number {
  return typeof action.timeout === "number" && action.timeout > 0
    ? action.timeout
    : defaultTimeout;
}
