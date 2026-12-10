import { Command } from "commander";
import { setGlobalOptions } from "./globals.js";
import { banner } from "./ui.js";
import { registerInit } from "./commands/init.js";
import { registerConfig } from "./commands/config.js";
import { registerDoctor } from "./commands/doctor.js";
import { registerAuth } from "./commands/auth.js";
import { registerBrowser } from "./commands/browser.js";
import { registerExplore } from "./commands/explore.js";
import { registerTest } from "./commands/test.js";
import { registerRuns } from "./commands/runs.js";
import { registerReport } from "./commands/report.js";
import { registerCloud } from "./commands/cloud.js";
import { registerList } from "./commands/list.js";
import { registerLint } from "./commands/lint.js";
import { registerCheck } from "./commands/check.js";
import { registerApp } from "./commands/app.js";
import { registerSession } from "./commands/session.js";
import { registerMcp } from "./commands/mcp.js";
import { registerResults } from "./commands/results.js";
import { registerSnapshot } from "./commands/snapshot.js";
import { registerAi } from "./commands/ai.js";
import { registerQuarantine } from "./commands/quarantine.js";
import { registerInstallMcp } from "./commands/installMcp.js";
import { registerMetrics } from "./commands/metrics.js";
import { registerSkills } from "./commands/skills.js";
import { registerMemory } from "./commands/memory.js";

export const VERSION = "0.2.0";

export function createProgram(): Command {
  const program = new Command();

  // Parent options apply only before a subcommand, so a flag like --yes or
  // --json on `fhraqa results` never shadows the subcommand's own flag.
  program.enablePositionalOptions();

  program
    .name("fhraqa")
    .description("AI-native browser testing — CLI, runtime and agent platform")
    .version(VERSION, "-V, --version", "print the CLI version")
    .option("-c, --config <path>", "path to fhraqa.config.yaml")
    .option("-y, --yes", "skip confirmation prompts (implied by CI)")
    .option("-v, --verbose", "enable debug logging")
    .option("-q, --quiet", "suppress non-essential output")
    .addHelpText("beforeAll", `\n${banner()}\n`)
    .addHelpText(
      "afterAll",
      `\nExamples:
  fhraqa init
  fhraqa check
  fhraqa browser install chromium
  fhraqa test create --task "Verify the login functionality"
  fhraqa test run --suite authentication
  fhraqa ai explore --task "Find broken flows"
  fhraqa app --port 3000
  fhraqa results
  fhraqa report <run-id> --format html
  fhraqa mcp\n`,
    );

  // Project
  registerInit(program);
  registerConfig(program);
  registerDoctor(program);
  registerAuth(program);

  // Application and editor
  registerApp(program);
  registerSession(program);

  // Discovery and validation
  registerList(program);
  registerLint(program);
  registerCheck(program);

  // Tests and browser
  registerTest(program);
  registerExplore(program);
  registerBrowser(program);

  // AI capabilities
  registerAi(program);
  registerMemory(program);

  // Results and artifacts
  registerRuns(program);
  registerQuarantine(program);
  registerResults(program);
  registerMetrics(program);
  registerReport(program);
  registerSnapshot(program);

  // Platform and integrations
  registerCloud(program);
  registerMcp(program);
  registerInstallMcp(program);
  registerSkills(program);

  // Make global flags available to every command through one shared module.
  program.hook("preAction", () => {
    const opts = program.opts<{ config?: string; yes?: boolean; verbose?: boolean; quiet?: boolean }>();
    setGlobalOptions({
      config: opts.config,
      yes: opts.yes,
      verbose: opts.verbose,
      quiet: opts.quiet,
    });
  });

  program.action(() => program.help());
  return program;
}
