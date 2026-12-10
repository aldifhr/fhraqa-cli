import { dirname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { newId, nowIso } from "../../utils/id.js";
import { ensureDir, writeJson } from "../../utils/fs.js";
import { banner, bullet, formatDuration, header, hint, printJson, section, severityLabel, stepLine, table } from "../ui.js";
import { buildRuntime, launchOptions } from "../context.js";

export interface ExploreOptions {
  url?: string;
  task?: string;
  maxSteps?: string;
  depth?: string;
  headed?: boolean;
  json?: boolean;
  output?: string;
  saveScenario?: boolean;
  email?: string;
  password?: string;
}

function resolveOutput(runtime: Awaited<ReturnType<typeof buildRuntime>>, output?: string): string {
  if (!output) return join(runtime.paths.localDir, "explorations", `${newId("explore")}.json`);
  return isAbsolute(output) ? output : join(runtime.paths.root, output);
}

export async function exploreCommand(options: ExploreOptions): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const url = options.url ?? runtime.config.project.baseUrl;
  if (!url) throw new Error("An application URL is required. Pass --url or set project.baseUrl.");
  if (!options.task) throw new Error("A --task description is required for autonomous exploration.");

  const password = options.password ?? process.env.FHRAQA_TEST_PASSWORD;
  const goal = {
    url,
    task: options.task,
    maxSteps: options.maxSteps ? Number(options.maxSteps) : runtime.config.ai.maxSteps,
    maxDepth: options.depth ? Number(options.depth) : 2,
    tags: [],
    ...(password
      ? { credentials: { email: options.email, username: options.email, password } }
      : {}),
  };

  if (!options.json) {
    console.log(banner());
    header("Autonomous exploration");
    console.log(`  ${pc.gray("target")}  ${url}`);
    console.log(`  ${pc.gray("task")}   ${options.task}`);
  }

  const session = await runtime.browser.session(
    launchOptions(runtime.config, runtime.paths, { headless: options.headed ? false : undefined }),
    runtime.paths.artifactsDir,
  );

  // Live progress file so CI or an editor can watch an exploration.
  const progressId = newId("explore");
  const progressPath = join(runtime.paths.localDir, "explorations", `${progressId}.progress.json`);
  const visited: string[] = [];
  const writeProgress = (status: string, extra: Record<string, unknown> = {}): void => {
    try {
      writeJson(progressPath, {
        id: progressId,
        task: options.task,
        url,
        status,
        updatedAt: nowIso(),
        visited,
        ...extra,
      });
    } catch {
      // Progress reporting is best effort and never fails an exploration.
    }
  };
  writeProgress("running");

  let stepIndex = 0;
  try {
    const result = await runtime.ai.explorer.explore(session, goal, (event) => {
      stepIndex += 1;
      if (!visited.includes(event.pageUrl)) visited.push(event.pageUrl);
      writeProgress("running", {
        steps: stepIndex,
        lastStep: {
          index: event.index,
          instruction: event.step.instruction,
          success: event.result.success,
          pageUrl: event.pageUrl,
        },
      });
      if (!options.json) {
        const description = event.step.instruction || `${event.step.kind} step`;
        stepLine(stepIndex, "passed", `${description} ${pc.gray(`→ ${event.pageUrl}`)}`);
        if (event.reasoning) hint(event.reasoning);
      }
    });

    const output = resolveOutput(runtime, options.output);
    ensureDir(dirname(output));
    writeJson(output, result);
    writeProgress("finished", {
      explorationId: result.id,
      coverage: result.coverage,
      findings: result.findings.length,
      output,
    });

    if (options.saveScenario) {
      const scenario = {
        id: newId("scenario"),
        name: `Exploration: ${options.task.slice(0, 60)}`,
        goal: options.task,
        description: `Generated from autonomous exploration of ${url}`,
        tags: ["exploration", ...(goal.tags?.slice(0, 4) ?? [])],
        source: "exploration",
        createdAt: nowIso(),
        steps: [
          ...result.steps
            .filter((step) => step.step.kind === "action" || step.step.kind === "assertion")
            .map((step) => step.step),
          {
            kind: "note",
            instruction: `Observed ${result.findings.length} finding(s) during exploration`,
            text: result.summary,
          },
        ],
      };
      const scenarioPath = join(runtime.paths.testsDir, `${scenario.id}.test.json`);
      writeJson(scenarioPath, scenario);
      if (!options.json) bullet(`Saved reusable scenario: ${scenarioPath}`);
    }

    if (options.json) {
      printJson({ ...result, output });
      return;
    }

    section("Summary");
    console.log(`  ${result.summary}`);
    console.log(`  ${pc.gray("pages")}    ${result.pagesVisited.length}   ${pc.gray("steps")} ${result.steps.length}   ${pc.gray("duration")} ${formatDuration(new Date(result.finishedAt).getTime() - new Date(result.startedAt).getTime())}`);

    section("Findings");
    table(
      ["Severity", "Category", "Finding", "URL"],
      result.findings.map((finding) => [
        severityLabel(finding.severity),
        finding.category,
        finding.title,
        finding.url,
      ]),
    );

    section("Coverage");
    for (const visited of result.coverage) bullet(visited);

    section("Artifacts");
    console.log(`  ${output}`);
    for (const artifact of result.artifacts) bullet(artifact);
  } finally {
    await session.close().catch(() => undefined);
    await runtime.browser.shutdownAll().catch(() => undefined);
  }
}

export function registerExplore(program: Command): void {
  program
    .command("explore")
    .description("Autonomously explore an application and report findings")
    .requiredOption("--task <task>", "natural-language exploration goal")
    .option("-u, --url <url>", "starting URL (defaults to project.baseUrl)")
    .option("--max-steps <n>", "maximum interaction steps")
    .option("--depth <n>", "maximum link-following depth")
    .option("--headed", "run with a visible browser window")
    .option("--email <email>", "sign in with this email before exploring")
    .option("--password <password>", "sign-in password (or set FHRAQA_TEST_PASSWORD)")
    .option("--save-scenario", "persist the observed path as a reusable test scenario")
    .option("-o, --output <path>", "where to write the exploration JSON")
    .option("--json", "machine-readable output")
    .action(exploreCommand);
}
