import type { Command } from "commander";
import pc from "picocolors";
import { selectChangedSources } from "../../ai/selection.js";
import { YamlDefinitionParser, toScenario } from "../../definitions/parser.js";
import { banner, header, hint, printJson, table } from "../ui.js";

export interface ListOptions {
  suite?: string;
  tag?: string[];
  changed?: string | boolean;
  json?: boolean;
  dir?: string;
}

export async function listCommand(options: ListOptions): Promise<void> {
  const parser = new YamlDefinitionParser();
  const result = await parser.parseAll({ dir: options.dir });
  let sources = result.sources;
  if (options.suite) sources = sources.filter((source) => source.suite === options.suite);
  if (options.tag?.length) {
    sources = sources.filter((source) =>
      (source.definition.tags ?? []).some((tag) => options.tag!.includes(tag)),
    );
  }

  let selectionNote: string | undefined;
  if (options.changed !== undefined) {
    const scenarioSources = sources.map((source) => ({
      id: source.id,
      scenario: toScenario(source.definition, source.path),
      ...(source.path ? { path: source.path } : {}),
    }));
    const selection = selectChangedSources(scenarioSources, {
      cwd: process.cwd(),
      base: typeof options.changed === "string" ? options.changed : undefined,
    });
    const keep = new Set(selection.selected.map((source) => source.id));
    sources = sources.filter((source) => keep.has(source.id));
    selectionNote = selection.reason;
  }

  if (options.json) {
    printJson(
      sources.map((source) => ({
        id: source.id,
        name: source.definition.name,
        suite: source.suite ?? null,
        tags: source.definition.tags ?? [],
        version: source.definition.version ?? null,
        steps: source.definition.steps.length,
        assertions: source.definition.assertions.length,
        path: source.path ?? null,
      })),
    );
    return;
  }

  console.log(banner());
  header("Test definitions");
  table(
    ["ID", "Name", "Suite", "Version", "Steps", "Assertions", "Path"],
    sources.map((source) => [
      pc.bold(source.id || "—"),
      source.definition.name || "—",
      source.suite ?? "—",
      source.definition.version ?? "—",
      source.definition.steps.length,
      source.definition.assertions.length,
      source.path ?? "—",
    ]),
  );
  console.log(`\n  ${pc.gray(`${sources.length} definition(s)`)}`);
  if (selectionNote) hint(selectionNote);
}

export function registerList(program: Command): void {
  program
    .command("list")
    .description("List YAML test definitions")
    .option("-s, --suite <name>", "only list definitions in this suite")
    .option("-t, --tag <tag>", "only list definitions with this tag (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--changed [base]", "only list definitions related to the git diff against base")
    .option("--json", "machine-readable output")
    .option("--dir <dir>", "directory to scan for definitions")
    .action(listCommand);
}
