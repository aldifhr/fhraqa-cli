import type { Command } from "commander";
import pc from "picocolors";
import { loadYamlConfig } from "../../config/yamlLoader.js";
import { lintDefinitions, formatIssues } from "../../definitions/linter.js";
import { YamlDefinitionParser } from "../../definitions/parser.js";
import { banner, header, printJson } from "../ui.js";

export async function lintCommand(options: { json?: boolean; dir?: string }): Promise<void> {
  const loaded = await loadYamlConfig();
  const parser = new YamlDefinitionParser({ config: loaded.config });
  const result = await parser.parseAll({ dir: options.dir });
  const issues = lintDefinitions(result);

  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warning").length;
  const infos = issues.filter((issue) => issue.severity === "info").length;
  const summary = {
    errors,
    warnings,
    info: infos,
    files: result.files.length,
    definitions: result.sources.length,
  };

  if (options.json) {
    printJson({ issues, summary });
  } else {
    console.log(banner());
    header("Lint");
    console.log(formatIssues(issues, { color: true }));
    console.log(
      `\n  ${pc.bold("Summary")}  ${pc.red(`${errors} error(s)`)}   ${pc.yellow(`${warnings} warning(s)`)}   ${pc.cyan(`${infos} info`)}   ${pc.gray(`${summary.files} file(s) scanned`)}`,
    );
  }

  if (errors > 0) process.exitCode = 1;
}

export function registerLint(program: Command): void {
  program
    .command("lint")
    .description("Validate YAML configuration and test definitions")
    .option("--json", "machine-readable output")
    .option("--dir <dir>", "directory to scan for definitions")
    .action(lintCommand);
}
