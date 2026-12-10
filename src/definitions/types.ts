/** YAML-native test definition contract. */

export interface ElementSpec {
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  css?: string;
  xpath?: string;
  placeholder?: string;
}

export interface DefinitionStep {
  action: string;
  target?: string;
  element?: ElementSpec;
  value?: string;
  key?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  note?: string;
  timeout?: number;
  optional?: boolean;
}

export type AssertionType =
  | "url"
  | "urlContains"
  | "urlNotContains"
  | "visible"
  | "hidden"
  | "text"
  | "title"
  | "element"
  | "network"
  | "custom";

export interface DefinitionAssertion {
  type: AssertionType;
  expected?: string;
  value?: string;
  element?: ElementSpec;
  description?: string;
  optional?: boolean;
  /** Record the failure but keep running; the test still fails at the end. */
  soft?: boolean;
}

export interface TestDefinition {
  id: string;
  name: string;
  description?: string;
  version?: string;
  suite?: string;
  tags?: string[];
  modules?: string[];
  dependencies?: string[];
  preconditions?: Array<DefinitionStep | string>;
  steps: DefinitionStep[];
  assertions: DefinitionAssertion[];
  metadata?: Record<string, unknown>;
}

export interface DefinitionSource {
  id: string;
  path?: string;
  definition: TestDefinition;
  suite?: string;
  imports: string[];
}

export interface DefinitionIssue {
  path: string;
  line?: number;
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  hint?: string;
}

export interface DefinitionParseResult {
  sources: DefinitionSource[];
  issues: DefinitionIssue[];
  files: string[];
}

export interface DefinitionParser {
  parseFile(path: string): Promise<DefinitionParseResult>;
  parseAll(options?: { dir?: string; include?: string[]; exclude?: string[] }): Promise<DefinitionParseResult>;
}
