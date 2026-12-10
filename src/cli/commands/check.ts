import { accessSync, constants, existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { FhraqaConfig } from "@fhraqa/config";
import pc from "picocolors";
import { loadYamlConfig, redactConfigForSnapshot } from "../../config/yamlLoader.js";
import { lintDefinitions } from "../../definitions/linter.js";
import { YamlDefinitionParser } from "../../definitions/parser.js";
import { banner, header, printJson, table } from "../ui.js";

interface CheckResult {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
  hint?: string;
}

const KNOWN_ENGINES = ["chromium", "firefox", "webkit"];
const SECRET_NAME = /token|secret|password|api[_-]?key|credential/i;
const ENV_VALUE = /^\$\{[A-Z0-9_]+\}$/;

function browserEngineCheck(config: FhraqaConfig): CheckResult {
  const engine = config.browser.engine;
  const known = KNOWN_ENGINES.includes(engine);
  return {
    name: "Browser engine",
    status: known ? "pass" : "fail",
    message: engine,
    hint: known ? undefined : `Use one of: ${KNOWN_ENGINES.join(", ")}.`,
  };
}

function testDirectoryCheck(config: FhraqaConfig): CheckResult {
  const dir = resolve(process.cwd(), config.tests.dir);
  if (!existsSync(dir)) {
    return { name: "Test directory", status: "warn", message: dir, hint: "Created automatically when needed." };
  }
  try {
    accessSync(dir, constants.W_OK);
    return { name: "Test directory", status: "pass", message: dir };
  } catch {
    return { name: "Test directory", status: "fail", message: `${dir} is not writable.` };
  }
}

function secretsCheck(config: FhraqaConfig): CheckResult {
  const findings: string[] = [];
  if (!/^[A-Za-z_][A-Z0-9_]*$/.test(config.ai.apiKeyEnv)) {
    findings.push("ai.apiKeyEnv must be an environment variable name");
  }
  for (const environment of config.environments) {
    for (const [name, value] of Object.entries(environment.envVariables)) {
      if (SECRET_NAME.test(name) && !ENV_VALUE.test(value)) {
        findings.push(`${environment.name}.${name} is a literal value`);
      }
    }
  }
  return findings.length === 0
    ? { name: "Secrets", status: "pass", message: "Only environment variable names are configured" }
    : {
        name: "Secrets",
        status: "fail",
        message: findings.join("; "),
        hint: "Reference secrets with ${NAME}; never store values in configuration.",
      };
}

function cloudEndpointCheck(config: FhraqaConfig): CheckResult {
  try {
    const url = new URL(config.cloud.endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported protocol");
    return { name: "Cloud endpoint", status: "pass", message: config.cloud.endpoint };
  } catch {
    return {
      name: "Cloud endpoint",
      status: "fail",
      message: `Invalid URL "${config.cloud.endpoint}".`,
      hint: "Use an http(s) URL for cloud.endpoint.",
    };
  }
}

/** Static project health check: never launches a browser or makes network calls. */
export async function checkCommand(options: { json?: boolean }): Promise<void> {
  const checks: CheckResult[] = [];
  let config: FhraqaConfig | null = null;

  try {
    const loaded = await loadYamlConfig();
    config = loaded.config;
    const warnings = loaded.issues.filter((issue) => /not set|unresolved/i.test(issue));
    checks.push({
      name: "Configuration",
      status: warnings.length > 0 ? "warn" : "pass",
      message: warnings.length > 0 ? `${warnings.length} unresolved environment reference(s)` : loaded.source ?? "built-in defaults",
      hint: warnings[0],
    });
  } catch (error) {
    checks.push({
      name: "Configuration",
      status: "fail",
      message: error instanceof Error ? error.message : String(error),
      hint: "Fix the validation error before running tests.",
    });
  }

  if (config) {
    checks.push(browserEngineCheck(config));
    checks.push(testDirectoryCheck(config));
  }

  const parser = new YamlDefinitionParser({ config: config ?? undefined });
  const result = await parser.parseAll();
  const issues = lintDefinitions(result);
  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warning").length;
  checks.push({
    name: "Test definitions",
    status: errors > 0 ? "fail" : warnings > 0 ? "warn" : "pass",
    message: `${result.sources.length} definition(s) in ${result.files.length} file(s); ${errors} error(s), ${warnings} warning(s)`,
    hint: errors > 0 ? "Run `fhraqa lint` for details." : warnings > 0 ? "Run `fhraqa lint` to review warnings." : undefined,
  });

  if (config) {
    checks.push(secretsCheck(config));
    checks.push(cloudEndpointCheck(config));
  }

  const ok = !checks.some((check) => check.status === "fail");
  if (options.json) {
    printJson({
      ok,
      checks,
      ...(config ? { snapshot: redactConfigForSnapshot(config) } : {}),
    });
  } else {
    console.log(banner());
    header("Check");
    table(
      ["Status", "Check", "Details"],
      checks.map((check) => [
        check.status === "pass"
          ? pc.green("pass")
          : check.status === "warn"
            ? pc.yellow("warn")
            : pc.red("fail"),
        check.name,
        check.message + (check.hint ? ` — ${check.hint}` : ""),
      ]),
    );
    console.log(`\n  ${ok ? pc.green("All checks passed.") : pc.red("One or more checks failed.")}`);
  }

  if (!ok) process.exitCode = 1;
}

export function registerCheck(program: Command): void {
  program
    .command("check")
    .description("Validate configuration and project setup without launching a browser")
    .option("--json", "machine-readable output")
    .action(checkCommand);
}
