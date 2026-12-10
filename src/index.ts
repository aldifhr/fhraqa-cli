#!/usr/bin/env node
import { createProgram } from "./cli/program.js";
import { FhraqaError, formatError } from "./utils/errors.js";

type ErrorGroup = "args" | "auth" | "api" | "env" | "run" | "internal";
type Attribution = "user-action" | "user-env" | "product" | "unknown";

const GROUPS: Record<string, ErrorGroup> = {
  AUTH_ERROR: "auth",
  CONFIG_ERROR: "env",
  BROWSER_ERROR: "env",
  RUN_ERROR: "run",
  SESSION_ERROR: "run",
  NOT_FOUND: "args",
  INVALID_ARGUMENT: "args",
  CLOUD_ERROR: "api",
  UPLOAD_FAILED: "api",
};

/**
 * One machine-readable line on stderr for errors (never for plain test
 * failures, which exit non-zero through the run status instead). CI jobs and
 * coding agents can parse it without scraping human output.
 */
function errorLine(error: FhraqaError): string {
  const group = GROUPS[error.code] ?? "internal";
  const retry =
    group === "api" || group === "env" ? "case-by-case" : group === "run" ? "case-by-case" : "no";
  const attribution: Attribution =
    group === "args" || group === "auth"
      ? "user-action"
      : group === "env"
        ? "user-env"
        : group === "internal"
          ? "product"
          : "unknown";
  return `fhraqa-error: ${JSON.stringify({
    code: error.code,
    group,
    retry,
    attribution,
    message: error.message,
  })}`;
}

const program = createProgram();

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(`\n${formatError(error)}`);
  if (error instanceof FhraqaError) console.error(errorLine(error));
  if (process.env.FHRAQA_DEBUG === "1" && error instanceof Error) {
    console.error(error.stack);
  }
  process.exit(error instanceof FhraqaError ? error.exitCode : 1);
});
