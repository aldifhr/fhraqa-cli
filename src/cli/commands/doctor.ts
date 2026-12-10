import type { Command } from "commander";
import pc from "picocolors";
import { createAIProvider } from "../../ai/provider.js";
import type { DoctorCheck } from "../../browser/types.js";
import { getApiKey } from "../../config/loader.js";
import { pathExists } from "../../utils/fs.js";
import { banner, header, keyValue, printJson, table } from "../ui.js";
import { buildRuntime } from "../context.js";

export interface DoctorOptions {
  json?: boolean;
}

function nodeCheck(): DoctorCheck {
  const [major] = process.versions.node.split(".").map(Number);
  return (major ?? 0) >= 20
    ? { name: "Node.js", status: "pass", message: `v${process.versions.node}` }
    : { name: "Node.js", status: "fail", message: `v${process.versions.node} is too old`, hint: "Use Node 20 or newer." };
}

export async function doctorCommand(options: DoctorOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const checks: DoctorCheck[] = [];

  checks.push(
    runtime.source
      ? { name: "Project config", status: "pass", message: runtime.source }
      : {
          name: "Project config",
          status: "warn",
          message: "Using built-in defaults",
          hint: "Run `fhraqa init` to create fhraqa.config.ts",
        },
  );
  checks.push(nodeCheck());

  try {
    const report = await runtime.browser.doctor();
    checks.push(...report.checks);
  } catch (error) {
    checks.push({
      name: "Browser provider",
      status: "fail",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const scenarios = await runtime.engine.parser.parseAll();
  checks.push(
    scenarios.length > 0
      ? { name: "Test definitions", status: "pass", message: `${scenarios.length} scenario(s) found` }
      : {
          name: "Test definitions",
          status: "warn",
          message: "No scenarios found",
          hint: "Run `fhraqa test create --task \"...\"` or add a file to tests/fhraqa",
        },
  );

  const provider = createAIProvider(runtime.config, getApiKey(runtime.config));
  const apiKey = getApiKey(runtime.config);
  checks.push({
    name: "AI runtime",
    status: "pass",
    message: `${provider.name} / ${provider.model}${apiKey ? " (key from environment)" : " (offline heuristics)"}`,
  });

  const credentials = await runtime.cloud.getCredentials().catch(() => null);
  checks.push({
    name: "Cloud credentials",
    status: credentials ? "pass" : "warn",
    message: credentials ? `Authenticated as ${credentials.account ?? "unknown"}` : "Not signed in",
    hint: credentials ? undefined : "Run `fhraqa login` to connect to the platform",
  });

  checks.push({
    name: "Artifact directory",
    status: pathExists(runtime.paths.artifactsDir) ? "pass" : "warn",
    message: runtime.paths.artifactsDir,
    hint: pathExists(runtime.paths.artifactsDir) ? undefined : "Created automatically on the first run",
  });

  if (options.json) {
    printJson({ ok: !checks.some((check) => check.status === "fail"), checks });
  } else {
    console.log(banner());
    header("Doctor");
    table(
      ["Status", "Check", "Details"],
      checks.map((check) => [
        check.status === "pass" ? pc.green("pass") : check.status === "warn" ? pc.yellow("warn") : pc.red("fail"),
        check.name,
        check.message + (check.hint ? ` — ${check.hint}` : ""),
      ]),
    );
    keyValue([
      ["project", runtime.config.project.name],
      ["base URL", runtime.config.project.baseUrl ?? "—"],
      ["browser", runtime.config.browser.engine],
      ["AI", `${provider.name}/${provider.model}`],
    ]);
  }

  if (checks.some((check) => check.status === "fail")) process.exitCode = 1;
}

export function registerDoctor(program: Command): void {
  program
    .command("doctor")
    .description("Check project, browser and AI runtime health")
    .option("--json", "machine-readable output")
    .action(doctorCommand);
}
