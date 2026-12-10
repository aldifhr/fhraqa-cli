export class FhraqaError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly exitCode: number;

  constructor(message: string, options: { code?: string; hint?: string; exitCode?: number } = {}) {
    super(message);
    this.name = "FhraqaError";
    this.code = options.code ?? "FHRAQA_ERROR";
    this.hint = options.hint;
    this.exitCode = options.exitCode ?? 1;
  }
}

export class ConfigError extends FhraqaError {
  constructor(message: string, hint?: string) {
    super(message, { code: "CONFIG_ERROR", hint: hint ?? "Run `fhraqa init` to create a configuration file." });
    this.name = "ConfigError";
  }
}

export class NotFoundError extends FhraqaError {
  constructor(what: string, hint?: string) {
    super(`${what} not found`, { code: "NOT_FOUND", hint });
    this.name = "NotFoundError";
  }
}

export class AuthError extends FhraqaError {
  constructor(message = "Not authenticated", hint = "Run `fhraqa login` first.") {
    super(message, { code: "AUTH_ERROR", hint, exitCode: 2 });
    this.name = "AuthError";
  }
}

export class BrowserError extends FhraqaError {
  constructor(message: string, hint?: string) {
    super(message, { code: "BROWSER_ERROR", hint: hint ?? "Run `fhraqa browser doctor` to diagnose." });
    this.name = "BrowserError";
  }
}

export class RunError extends FhraqaError {
  constructor(message: string, hint?: string) {
    super(message, { code: "RUN_ERROR", hint });
    this.name = "RunError";
  }
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function formatError(error: unknown): string {
  if (error instanceof FhraqaError) {
    const hint = error.hint ? `\n  Hint: ${error.hint}` : "";
    return `${error.message}${hint}`;
  }
  return toErrorMessage(error);
}
