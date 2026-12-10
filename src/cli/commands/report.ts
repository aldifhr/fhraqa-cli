import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import type { RunRecord } from "../../engine/types.js";
import { ensureDir, writeText } from "../../utils/fs.js";
import { formatDuration, header, printJson, section, table } from "../ui.js";
import { buildRuntime, resolveRun } from "../context.js";

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMarkdown(run: RunRecord): string {
  const lines = [
    `# Execution report — ${run.id}`,
    "",
    `- **Status:** ${run.status}`,
    `- **Mode:** ${run.mode}${run.suite ? ` (${run.suite})` : ""}`,
    `- **Label:** ${run.label ?? "—"}`,
    `- **Base URL:** ${run.baseUrl ?? "—"}`,
    `- **Created:** ${run.createdAt}`,
    `- **Duration:** ${formatDuration(run.summary.durationMs)}`,
    "",
    `## Summary`,
    "",
    `| Metric | Value |`,
    `| --- | ---: |`,
    `| Tests | ${run.summary.total} |`,
    `| Passed | ${run.summary.passed} |`,
    `| Failed | ${run.summary.failed} |`,
    `| Skipped | ${run.summary.skipped} |`,
    "",
    `## Tests`,
    "",
  ];
  for (const execution of run.executions) {
    lines.push(`### ${execution.status === "passed" ? "✅" : "❌"} ${execution.scenario.name}`, "");
    lines.push(`- Attempts: ${execution.attempts}`);
    lines.push(`- Duration: ${formatDuration(execution.durationMs)}`);
    if (execution.error) lines.push(`- Error: ${execution.error}`);
    lines.push("", "| # | Step | Status | Kind | Duration |", "| ---: | --- | --- | --- | ---: |");
    for (const step of execution.steps) {
      lines.push(
        `| ${step.index + 1} | ${step.step.instruction.replace(/\|/g, "\\|")} | ${step.status} | ${step.step.kind} | ${formatDuration(step.durationMs)} |`,
      );
      if (step.error) lines.push("", `> ${step.error}`);
      if (step.assertion) {
        lines.push("", `- Assertion: ${step.assertion.passed ? "passed" : "failed"} — ${step.assertion.reasoning}`);
      }
    }
    if (execution.investigation) {
      lines.push("", "#### AI investigation", "", execution.investigation.summary, "");
      for (const cause of execution.investigation.likelyCauses) lines.push(`- Cause: ${cause}`);
      for (const fix of execution.investigation.recommendedFixes) lines.push(`- Fix: ${fix}`);
    }
    lines.push("");
  }
  if (run.artifacts.length) {
    lines.push("## Artifacts", "");
    for (const artifact of run.artifacts) lines.push(`- ${artifact}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Inline a screenshot artifact as a data URI so the report is self-contained. */
function embedImage(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const extension = extname(path).toLowerCase();
    const mime =
      extension === ".png"
        ? "image/png"
        : extension === ".jpg" || extension === ".jpeg"
          ? "image/jpeg"
          : extension === ".webp"
            ? "image/webp"
            : null;
    if (!mime) return null;
    const data = readFileSync(path);
    if (data.byteLength > 5 * 1024 * 1024) return null;
    return `data:${mime};base64,${data.toString("base64")}`;
  } catch {
    return null;
  }
}

export function renderHtml(run: RunRecord): string {
  const rows = run.executions
    .map((execution) => {
      const failures = execution.steps.filter((step) => step.status === "failed");
      const images = failures
        .flatMap((step) => step.artifacts)
        .filter((path, index, all) => all.indexOf(path) === index)
        .slice(0, 4)
        .map((path) => {
          const uri = embedImage(path);
          return uri
            ? `<figure><img src="${uri}" alt="Failure evidence ${escapeHtml(basename(path))}" /><figcaption>${escapeHtml(basename(path))}</figcaption></figure>`
            : "";
        })
        .join("");
      const details = [
        execution.error ? `<p class="failed">${escapeHtml(execution.error)}</p>` : "",
        ...failures.map(
          (step) =>
            `<p><strong>Step ${step.index + 1}</strong> ${escapeHtml(step.step.instruction)}: <span class="failed">${escapeHtml(step.error ?? "failed")}</span></p>`,
        ),
        execution.investigation
          ? `<p><strong>AI investigation:</strong> ${escapeHtml(execution.investigation.summary)}</p>`
          : "",
        images ? `<div class="evidence">${images}</div>` : "",
      ].join("");
      return `<tr>
        <td>${escapeHtml(execution.scenario.name)}</td>
        <td class="${execution.status}">${escapeHtml(execution.status)}</td>
        <td>${execution.steps.length}</td>
        <td>${formatDuration(execution.durationMs)}</td>
        <td>${execution.attempts}</td>
      </tr>${details ? `<tr class="details"><td colspan="5">${details}</td></tr>` : ""}`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>fhraqa report ${escapeHtml(run.id)}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 3rem auto; max-width: 960px; color: #1b1f2a; }
  h1 { font-size: 1.6rem; } h2 { margin-top: 2rem; font-size: 1.2rem; }
  table { border-collapse: collapse; width: 100%; margin-top: 1rem; }
  th, td { text-align: left; padding: .55rem .75rem; border-bottom: 1px solid #e3e6ec; font-size: .9rem; }
  th { color: #667; font-weight: 600; } .passed { color: #12805c; } .failed { color: #c02638; }
  code { background: #f3f4f7; padding: .1rem .35rem; border-radius: 4px; }
  .meta { color: #667; }
  tr.details td { background: #fafbfc; }
  .evidence { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: .5rem; }
  .evidence figure { margin: 0; max-width: 320px; }
  .evidence img { max-width: 100%; border: 1px solid #e3e6ec; border-radius: 6px; }
  .evidence figcaption { font-size: .75rem; color: #667; }
</style>
</head>
<body>
<h1>fhraqa execution report</h1>
<p class="meta"><code>${escapeHtml(run.id)}</code> · ${escapeHtml(run.status)} · ${formatDuration(run.summary.durationMs)}</p>
<p>Project run created ${escapeHtml(run.createdAt)}${run.label ? ` · ${escapeHtml(run.label)}` : ""}.</p>
<h2>Summary</h2>
<table><tr><th>Tests</th><th>Passed</th><th>Failed</th><th>Skipped</th></tr>
<tr><td>${run.summary.total}</td><td>${run.summary.passed}</td><td>${run.summary.failed}</td><td>${run.summary.skipped}</td></tr></table>
<h2>Tests</h2>
<table><tr><th>Test</th><th>Status</th><th>Steps</th><th>Duration</th><th>Attempts</th></tr>${rows}</table>
</body>
</html>
`;
}

function xml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    // eslint-disable-next-line no-control-regex -- strip XML-invalid control chars
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

/** JUnit XML so CI dashboards can consume fhraqa runs directly. */
export function renderJUnit(run: RunRecord): string {
  const seconds = (ms: number) => (ms / 1000).toFixed(3);
  const cases = run.executions
    .map((execution) => {
      const suite = String(execution.scenario.metadata?.suite ?? run.suite ?? "fhraqa");
      const failure = execution.status === "failed" || execution.status === "cancelled";
      const detail = execution.steps
        .filter((step) => step.status === "failed")
        .map((step) => `${step.index + 1}. ${step.step.instruction}: ${step.error ?? "failed"}`)
        .join("\n");
      const message =
        execution.error ??
        execution.investigation?.summary ??
        (failure ? "Test execution failed" : "Test did not pass");
      const inner = failure
        ? `<failure message="${xml(message)}" type="${xml(execution.investigation ? "AIInvestigation" : "AssertionError")}">${xml(detail)}</failure>`
        : execution.status === "queued" || execution.status === "running"
          ? "<skipped />"
          : "";
      return `    <testcase name="${xml(execution.scenario.name)}" classname="${xml(suite)}" time="${seconds(execution.durationMs)}">${inner}</testcase>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="fhraqa" tests="${run.summary.total}" failures="${run.summary.failed}" skipped="${run.summary.skipped}" time="${seconds(run.summary.durationMs)}">
  <testsuite name="${xml(run.suite ?? run.label ?? "fhraqa")}" tests="${run.summary.total}" failures="${run.summary.failed}" skipped="${run.summary.skipped}" time="${seconds(run.summary.durationMs)}" timestamp="${xml(run.createdAt)}">
${cases}
  </testsuite>
</testsuites>
`;
}

/** Allure 2 result payload (one entry per execution). */
export function renderAllure(run: RunRecord): string {
  const results = run.executions.map((execution) => {
    const start = new Date(execution.startedAt).getTime();
    const stop = start + execution.durationMs;
    const status =
      execution.status === "passed"
        ? "passed"
        : execution.status === "cancelled"
          ? "skipped"
          : execution.error || execution.investigation
            ? "broken"
            : "failed";
    return {
      uuid: execution.id,
      historyId: execution.scenario.id,
      status,
      statusDetails: {
        message:
          execution.error ??
          execution.investigation?.summary ??
          execution.steps.find((step) => step.status === "failed")?.error ??
          "",
      },
      stage: "finished",
      start,
      stop,
      duration: execution.durationMs,
      fullName: execution.scenario.name,
      label: [
        { name: "suite", value: run.suite ?? "fhraqa" },
        { name: "framework", value: "fhraqa" },
      ],
      name: execution.scenario.name,
    };
  });
  return `${JSON.stringify(results, null, 2)}\n`;
}

/** Playwright-compatible JSON report so existing CI consumers can read runs. */
export function renderPlaywrightJson(run: RunRecord): string {
  const suites = run.executions.map((execution) => ({
    title: execution.scenario.name,
    file: String(execution.scenario.metadata?.path ?? ""),
    column: 1,
    line: 1,
    specs: [
      {
        title: execution.scenario.name,
        ok: execution.status === "passed",
        tags: execution.scenario.tags,
        tests: [
          {
            timeout: 30_000,
            annotations: [],
            expectedStatus: "passed",
            projectId: "",
            projectName: "",
            results: [
              {
                workerIndex: 0,
                status: execution.status === "passed" ? "passed" : execution.status === "cancelled" ? "skipped" : "failed",
                duration: execution.durationMs,
                errors: execution.error ? [{ message: execution.error }] : [],
                stdout: [],
                stderr: [],
                retry: Math.max(0, execution.attempts - 1),
                startTime: execution.startedAt,
                attachments: execution.steps
                  .flatMap((step) => step.artifacts)
                  .map((path) => ({ name: "artifact", contentType: "application/octet-stream", path })),
              },
            ],
            status: execution.status === "passed" ? "expected" : "unexpected",
          },
        ],
        id: execution.scenario.id,
      },
    ],
    specsCount: 1,
  }));

  const report = {
    config: {
      rootDir: ".",
      projects: [{ name: "fhraqa", outputDir: run.artifacts[0] ?? "" }],
    },
    suites,
    errors: [],
    stats: {
      startTime: run.createdAt,
      duration: run.summary.durationMs,
      expected: run.summary.passed,
      skipped: run.summary.skipped,
      unexpected: run.summary.failed,
      flaky: 0,
    },
  };
  return `${JSON.stringify(report, null, 2)}\n`;
}

export async function reportCommand(
  id: string,
  options: { format?: string; output?: string; json?: boolean },
): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const run = await resolveRun(runtime, id);
  const format = (options.format ?? "terminal").toLowerCase();

  if (format === "json") {
    if (options.output) {
      const target = isAbsolute(options.output) ? options.output : join(runtime.paths.root, options.output);
      ensureDir(dirname(target));
      writeText(target, JSON.stringify(run, null, 2));
      console.log(`Wrote ${target}`);
    } else {
      printJson(run);
    }
    return;
  }

  const content =
    format === "markdown" || format === "md"
      ? renderMarkdown(run)
      : format === "html"
        ? renderHtml(run)
        : format === "junit" || format === "junit-xml"
          ? renderJUnit(run)
          : format === "allure"
            ? renderAllure(run)
            : format === "playwright" || format === "playwright-json"
              ? renderPlaywrightJson(run)
              : null;
  if (content) {
    const extension =
      format === "html"
        ? "html"
        : format === "junit" || format === "junit-xml"
          ? "junit.xml"
          : format === "allure"
            ? "allure.json"
            : format === "playwright" || format === "playwright-json"
              ? "playwright.json"
              : "md";
    const target = options.output
      ? isAbsolute(options.output)
        ? options.output
        : join(runtime.paths.root, options.output)
      : join(runtime.paths.localDir, "reports", `${run.id}.${extension}`);
    ensureDir(dirname(target));
    writeText(target, content);
    console.log(`Wrote ${format} report to ${target}`);
    return;
  }

  header(`Report ${run.id}`);
  table(
    ["Test", "Status", "Steps passed", "Duration", "Attempts"],
    run.executions.map((execution) => [
      execution.scenario.name,
      execution.status === "passed" ? pc.green("passed") : pc.red(execution.status),
      `${execution.steps.filter((step) => step.status === "passed").length}/${execution.steps.length}`,
      formatDuration(execution.durationMs),
      execution.attempts,
    ]),
  );
  section("Artifacts");
  for (const artifact of run.artifacts) console.log(`  ${artifact}`);
  if (run.artifacts.length === 0) console.log(pc.gray("  (none collected)"));
}

export function registerReport(program: Command): void {
  program
    .command("report <run-id>")
    .description("Render or export a run report")
    .option("-f, --format <format>", "terminal, json, markdown, html, junit, allure or playwright-json")
    .option("-o, --output <path>", "write the report to a file")
    .option("--json", "shorthand for --format json")
    .action((id: string, options: { format?: string; output?: string; json?: boolean }) =>
      reportCommand(id, { ...options, format: options.json ? "json" : options.format }),
    );
}
