/**
 * Process-wide CLI options parsed by Commander. Commands read them through
 * this module so each command does not need to thread the root program.
 */
export interface GlobalOptions {
  /** Explicit configuration file (-c, --config). */
  config?: string;
  /** Skip confirmation prompts (-y, --yes). Also implied by CI=true. */
  yes?: boolean;
  verbose?: boolean;
  quiet?: boolean;
}

let current: GlobalOptions = {};

export function setGlobalOptions(next: GlobalOptions): void {
  current = { ...current, ...next };
}

export function globalOptions(): GlobalOptions {
  return current;
}

export function isNonInteractive(): boolean {
  return current.yes === true || process.env.CI === "true" || process.env.CI === "1";
}
