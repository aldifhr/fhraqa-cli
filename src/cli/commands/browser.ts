import type { Command } from "commander";
import pc from "picocolors";
import { banner, header, table } from "../ui.js";
import { buildRuntime } from "../context.js";

export interface BrowserInstallOptions {
  all?: boolean;
  engine?: string;
}

export async function browserInstall(engine: string | undefined, options: BrowserInstallOptions): Promise<void> {
  const runtime = await buildRuntime();
  console.log(banner());
  header("Install browser binaries");
  const browserEngine = engine as import("../../browser/types.js").BrowserEngine | undefined;
  // The engine names a browser binary; the provider is the automation backend.
  const result = await runtime.browser.provider().install(browserEngine);
  if (result.output.trim()) console.log(result.output.trim());
  console.log(pc.green("✔") + ` Installed: ${result.installed.join(", ") || "none"}`);
}

export async function browserList(options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const installed: Array<{ engine: string; version: string; path: string; status: string }> = [];
  for (const providerName of runtime.browser.listProviders()) {
    for (const item of await runtime.browser.provider(providerName).listInstalled()) {
      installed.push({
        engine: `${providerName}:${item.name}`,
        version: item.version,
        path: item.path ?? "—",
        status: item.installed ? pc.green("installed") : pc.yellow("missing"),
      });
    }
  }
  if (options.json) {
    console.log(JSON.stringify(installed, null, 2));
    return;
  }
  console.log(banner());
  header("Installed browsers");
  table(["Engine", "Version", "Status", "Executable"], installed.map((i) => [i.engine, i.version, i.status, i.path]));
}

export async function browserDoctor(options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const report = await runtime.browser.doctor();
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(banner());
    header("Browser doctor");
    table(
      ["Status", "Check", "Details"],
      report.checks.map((check) => [
        check.status === "pass" ? pc.green("pass") : check.status === "warn" ? pc.yellow("warn") : pc.red("fail"),
        check.name,
        check.message + (check.hint ? ` — ${check.hint}` : ""),
      ]),
    );
  }
  if (!report.ok) process.exitCode = 1;
}

export function registerBrowser(program: Command): void {
  const browser = program.command("browser").description("Manage browser binaries and diagnostics");

  browser
    .command("install [engine]")
    .description("Install a browser binary (default: configured engine)")
    .option("--all", "install all supported engines")
    .action(async (engine: string | undefined, options: BrowserInstallOptions) => {
      if (options.all) {
        for (const name of ["chromium", "firefox", "webkit"] as const) {
          await browserInstall(name, {});
        }
        return;
      }
      await browserInstall(engine, options);
    });

  browser
    .command("list")
    .description("List installed browser binaries")
    .option("--json", "machine-readable output")
    .action(browserList);

  browser
    .command("doctor")
    .description("Diagnose the browser runtime")
    .option("--json", "machine-readable output")
    .action(browserDoctor);
}
