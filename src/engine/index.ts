import type { RuntimeContext } from "../runtime/context.js";
import { FileTestParser } from "./parser.js";
import { FileRunStore } from "./persistence.js";
import { DefaultTestRunner } from "./runner.js";

export interface TestEngine {
  parser: FileTestParser;
  store: FileRunStore;
  runner: DefaultTestRunner;
}

export function createTestEngine(ctx: RuntimeContext): TestEngine {
  const store = new FileRunStore(ctx.paths.runsDir);
  return {
    parser: new FileTestParser({
      testsDir: ctx.paths.testsDir,
      pattern: ctx.config.tests.pattern,
    }),
    store,
    runner: new DefaultTestRunner({ ...ctx, store }),
  };
}

export * from "./assertions.js";
export * from "./parser.js";
export * from "./persistence.js";
export * from "./retry.js";
export * from "./runner.js";
export type * from "./types.js";
