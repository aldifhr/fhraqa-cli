/**
 * Browser abstraction layer contracts.
 *
 * The AI runtime and test engine only ever see these types. Playwright is an
 * implementation detail of the provider living in `browser/playwright`.
 */

export type BrowserEngine = "chromium" | "firefox" | "webkit";

export interface Viewport {
  width: number;
  height: number;
}

export interface BrowserLaunchOptions {
  engine: BrowserEngine;
  headless: boolean;
  viewport: Viewport;
  slowMo: number;
  deviceScaleFactor?: number;
  channel?: string;
  timeout?: number;
  trace?: boolean;
  video?: boolean;
  videoDir?: string;
  executablePath?: string;
}

export type ActionName =
  | "navigate"
  | "click"
  | "dblclick"
  | "type"
  | "fill"
  | "select"
  | "scroll"
  | "hover"
  | "press"
  | "check"
  | "uncheck"
  | "screenshot"
  | "wait"
  | "evaluate"
  | "upload"
  | "download"
  | "mock"
  | "unmock"
  | "saveAuth"
  | "loadAuth"
  | "goBack"
  | "goForward"
  | "refresh"
  | "cookie"
  | "header"
  | "localStorage"
  | "dialog"
  | "waitForUrl"
  | "checkPageContains"
  | "checkPageDoesNotContain"
  | "rightClick"
  | "focus"
  | "blur"
  | "keyDown"
  | "keyUp";

export interface BrowserAction {
  name: ActionName;
  /** A ref from a PageSnapshot (pref@1), a CSS/XPath selector, or a URL. */
  target?: string;
  value?: string;
  /** Key combination for `press`, e.g. "ControlOrMeta+A". */
  key?: string;
  /** Pixels for scroll, milliseconds for wait. */
  amount?: number;
  direction?: "up" | "down" | "left" | "right";
  timeout?: number;
  force?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ActionResult {
  action: string;
  target?: string;
  value?: string;
  success: boolean;
  durationMs: number;
  timestamp: string;
  details: Record<string, unknown>;
  error?: string;
}

export interface ElementDescriptor {
  /** Stable handle within a single snapshot, e.g. "ref@12". */
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  /** Best-effort CSS selector for the element. */
  selector?: string;
  xpath?: string;
  attributes: Record<string, string>;
  boundingBox?: { x: number; y: number; width: number; height: number };
  visible: boolean;
  enabled: boolean;
  focused?: boolean;
  checked?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  timestamp: string;
  elements: ElementDescriptor[];
  /** Serialized accessibility tree (text form). */
  accessibilityTree: string;
  /** Trimmed HTML of the current document. */
  dom: string;
  /** True when the page has frames that were also inspected. */
  frames: number;
}

export interface SnapshotOptions {
  maxElements?: number;
  maxDomChars?: number;
  includeHidden?: boolean;
  interactiveOnly?: boolean;
  /** Ignore the page's cached snapshot and inspect the live DOM. */
  fresh?: boolean;
}

export interface ConsoleEntry {
  type: "log" | "info" | "warning" | "error" | "debug" | "other";
  text: string;
  location?: { url: string; line: number; column: number };
  timestamp: string;
}

export interface NetworkEntry {
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  resourceType?: string;
  durationMs?: number;
  timestamp: string;
  error?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

export type ArtifactKind = "screenshot" | "video" | "trace" | "log" | "json";

export interface BaseArtifact {
  kind: ArtifactKind;
  id: string;
  name: string;
  path: string;
  createdAt: string;
  sizeBytes: number;
  metadata?: Record<string, unknown>;
}

export interface ScreenshotArtifact extends BaseArtifact {
  kind: "screenshot";
  fullPage: boolean;
}

export interface VideoArtifact extends BaseArtifact {
  kind: "video";
}

export interface TraceArtifact extends BaseArtifact {
  kind: "trace";
}

export interface LogArtifact extends BaseArtifact {
  kind: "log";
  entries: unknown[];
}

export interface JsonArtifact extends BaseArtifact {
  kind: "json";
  data: unknown;
}

export type Artifact =
  | ScreenshotArtifact
  | VideoArtifact
  | TraceArtifact
  | LogArtifact
  | JsonArtifact;

export interface ScreenshotOptions {
  name?: string;
  fullPage?: boolean;
  path?: string;
}

export interface ArtifactCollector {
  /** Directory all artifacts for this collector are written to. */
  readonly dir: string;
  list(): Promise<Artifact[]>;
  add(artifact: Artifact): Promise<void>;
  writeJson(name: string, data: unknown): Promise<JsonArtifact>;
  writeLog(name: string, entries: unknown[]): Promise<LogArtifact>;
  get(id: string): Promise<Artifact | null>;
}

export interface BrowserPage {
  id(): string;
  url(): Promise<string>;
  title(): Promise<string>;
  isClosed(): boolean;
  navigate(url: string): Promise<ActionResult>;
  reload(): Promise<ActionResult>;
  goBack(): Promise<ActionResult>;
  snapshot(options?: SnapshotOptions): Promise<PageSnapshot>;
  accessibilityTree(): Promise<string>;
  dom(options?: SnapshotOptions): Promise<string>;
  findElement(refOrSelector: string): Promise<ElementDescriptor | null>;
  act(action: BrowserAction): Promise<ActionResult>;
  screenshot(options?: ScreenshotOptions): Promise<ScreenshotArtifact>;
  consoleEntries(): ConsoleEntry[];
  networkEntries(): NetworkEntry[];
  clearMonitor(): void;
  waitForLoadState(state?: "load" | "domcontentloaded" | "networkidle"): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserContext {
  id(): string;
  pages(): Promise<BrowserPage[]>;
  newPage(): Promise<BrowserPage>;
  primaryPage(): Promise<BrowserPage>;
  close(): Promise<void>;
  storageState(): Promise<Record<string, unknown>>;
}

export interface BrowserSession {
  id(): string;
  providerName(): string;
  context(): Promise<BrowserContext>;
  page(): Promise<BrowserPage>;
  artifacts(): ArtifactCollector;
  close(): Promise<void>;
}

export interface BrowserInstallInfo {
  name: string;
  version: string;
  path?: string;
  installed: boolean;
}

export interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
  hint?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  ok: boolean;
}

export interface BrowserProvider {
  readonly name: string;
  launch(options: BrowserLaunchOptions, artifactsDir?: string): Promise<BrowserSession>;
  listInstalled(): Promise<BrowserInstallInfo[]>;
  install(engine?: BrowserEngine): Promise<{ installed: string[]; output: string }>;
  doctor(): Promise<DoctorReport>;
  version(): Promise<string>;
}
