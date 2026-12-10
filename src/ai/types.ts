import type {
  ActionResult,
  BrowserPage,
  BrowserSession,
  ElementDescriptor,
  PageSnapshot,
} from "../browser/types.js";

export type TestStepKind = "action" | "assertion" | "wait" | "note";

interface BaseStep {
  kind: TestStepKind;
  instruction: string;
  optional?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ActionStep extends BaseStep {
  kind: "action";
  /** Resolved at execution time when the planner cannot decide statically. */
  action?: string;
  target?: string;
  value?: string;
  key?: string;
}

export interface AssertionStep extends BaseStep {
  kind: "assertion";
  assertion?: "urlContains" | "urlNotContains" | "urlEquals" | "textVisible" | "textNotVisible" | "elementVisible" | "elementHidden" | "elementExists" | "titleContains" | "custom";
  target?: string;
  expected?: string;
  /** Soft assertions record the failure but let later steps run; the test still fails at the end. */
  soft?: boolean;
}

export interface WaitStep extends BaseStep {
  kind: "wait";
  ms?: number;
  condition?: string;
}

export interface NoteStep extends BaseStep {
  kind: "note";
  text?: string;
}

export type TestStep = ActionStep | AssertionStep | WaitStep | NoteStep;

export interface TestScenario {
  id: string;
  name: string;
  description?: string;
  goal: string;
  tags: string[];
  steps: TestStep[];
  source: "natural-language" | "exploration" | "manual" | "imported";
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface PlannerRequest {
  task: string;
  context?: {
    baseUrl?: string;
    snapshot?: PageSnapshot;
    hints?: string[];
  };
  maxSteps?: number;
}

export interface TestPlanner {
  plan(request: PlannerRequest): Promise<TestScenario>;
}

export interface ExplorationCredentials {
  email?: string;
  username?: string;
  password: string;
}

export interface ExplorationGoal {
  url: string;
  task: string;
  maxDepth?: number;
  maxSteps?: number;
  tags?: string[];
  /** Optional sign-in performed before exploring so the app is reachable. */
  credentials?: ExplorationCredentials;
}

export interface PageObservation {
  url: string;
  title: string;
  snapshot: PageSnapshot;
}

export interface ExplorationStep {
  index: number;
  step: TestStep;
  result: ActionResult;
  reasoning?: string;
  pageUrl: string;
}

export interface ExplorationFinding {
  id: string;
  severity: "info" | "low" | "medium" | "high" | "critical";
  category: "bug" | "ux" | "security" | "accessibility" | "observation";
  title: string;
  detail: string;
  url: string;
  evidence: string[];
  suggestedStep?: TestStep;
}

export interface ExplorationResult {
  id: string;
  goal: ExplorationGoal;
  startedAt: string;
  finishedAt: string;
  pagesVisited: PageObservation[];
  steps: ExplorationStep[];
  findings: ExplorationFinding[];
  coverage: string[];
  summary: string;
  artifacts: string[];
}

export interface BrowserExplorer {
  explore(
    session: BrowserSession,
    goal: ExplorationGoal,
    onProgress?: (event: ExplorationStep) => void,
  ): Promise<ExplorationResult>;
}

export interface ElementResolution {
  ref?: string;
  selector?: string;
  confidence: number;
  reasoning: string;
  candidates: ElementDescriptor[];
}

export interface ElementResolver {
  resolve(
    page: BrowserPage,
    instruction: string,
    snapshot?: PageSnapshot,
  ): Promise<ElementResolution>;
}

export interface ActionPlan {
  action: string;
  args: Record<string, unknown>;
  reasoning: string;
  confidence: number;
}

export interface ActionPlanner {
  plan(page: BrowserPage, step: ActionStep, snapshot: PageSnapshot): Promise<ActionPlan>;
}

export interface AssertionOutcome {
  passed: boolean;
  actual: string;
  expected?: string;
  reasoning: string;
  evidence: string[];
}

export interface AssertionEvaluator {
  evaluate(
    page: BrowserPage,
    step: AssertionStep,
    snapshot: PageSnapshot,
  ): Promise<AssertionOutcome>;
}

export interface FailureInvestigation {
  summary: string;
  likelyCauses: string[];
  evidence: string[];
  recommendedFixes: string[];
}

export interface FailureInvestigator {
  investigate(context: {
    step: TestStep;
    error: string;
    snapshot?: PageSnapshot;
    logs?: unknown[];
  }): Promise<FailureInvestigation>;
}

export interface RecoverySuggestion {
  selector?: string;
  ref?: string;
  confidence: number;
  reasoning: string;
}

export interface LocatorRecovery {
  recover(
    page: BrowserPage,
    failedSelector: string,
    snapshot: PageSnapshot,
    intent: string,
  ): Promise<RecoverySuggestion | null>;
}

export interface AICompletionRequest {
  /** Stable discriminators used by the offline provider: plan | resolve | act | assert | investigate | recover | explore. */
  task?: string;
  system: string;
  prompt: string;
  /** JSON Schema the returned object must satisfy (best effort for local provider). */
  jsonSchema?: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  hints?: Record<string, unknown>;
}

export interface AIProvider {
  readonly name: string;
  readonly model: string;
  isConfigured(): boolean;
  completeJson<T>(request: AICompletionRequest): Promise<T>;
}

export interface AIRuntime {
  planner: TestPlanner;
  explorer: BrowserExplorer;
  elementResolver: ElementResolver;
  actionPlanner: ActionPlanner;
  assertionEvaluator: AssertionEvaluator;
  failureInvestigator: FailureInvestigator;
  locatorRecovery: LocatorRecovery;
  provider: AIProvider;
}
