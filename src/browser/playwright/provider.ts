import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { chromium, firefox, webkit } from "playwright-core";
import type {
  Browser as NativeBrowser,
  BrowserContext as NativeBrowserContext,
  BrowserContextOptions,
  BrowserType,
  LaunchOptions,
  Video,
} from "playwright-core";
import { FileArtifactCollector } from "../../artifacts/collector.js";
import { BrowserError, toErrorMessage } from "../../utils/errors.js";
import { copyFile, ensureDir, fileSize, readJson } from "../../utils/fs.js";
import { newId } from "../../utils/id.js";
import type {
  BrowserEngine,
  BrowserInstallInfo,
  BrowserLaunchOptions,
  BrowserProvider,
  BrowserSession,
  DoctorCheck,
  DoctorReport,
} from "../types.js";
import { PlaywrightSession } from "./session.js";

const nodeRequire = createRequire(import.meta.url);
const ENGINES: readonly BrowserEngine[] = ["chromium", "firefox", "webkit"];

function engineType(engine: BrowserEngine): BrowserType {
  switch (engine) {
    case "chromium":
      return chromium;
    case "firefox":
      return firefox;
    case "webkit":
      return webkit;
  }
}

function cliPath(): string {
  return join(dirname(nodeRequire.resolve("playwright-core")), "cli.js");
}

/** Playwright-backed provider. Nothing outside this folder imports Playwright. */
export class PlaywrightProvider implements BrowserProvider {
  readonly name = "playwright";

  async launch(
    options: BrowserLaunchOptions,
    artifactsDir?: string,
  ): Promise<BrowserSession> {
    const sessionId = newId("session");
    const baseDir = artifactsDir
      ? resolve(artifactsDir)
      : join(process.cwd(), ".fhraqa", "artifacts", sessionId);
    ensureDir(baseDir);
    const collector = new FileArtifactCollector(baseDir);

    const launchOptions: LaunchOptions = {
      headless: options.headless,
      slowMo: options.slowMo || 0,
      timeout: options.timeout ?? 30_000,
    };
    if (options.channel) launchOptions.channel = options.channel;
    if (options.executablePath) launchOptions.executablePath = options.executablePath;

    let browser: NativeBrowser;
    try {
      browser = await engineType(options.engine).launch(launchOptions);
    } catch (error) {
      throw new BrowserError(
        `Failed to launch ${options.engine}: ${toErrorMessage(error)}`,
        "Run `fhraqa browser install` to install browser binaries.",
      );
    }

    try {
      const contextOptions: BrowserContextOptions = {
        viewport: options.viewport,
        deviceScaleFactor: options.deviceScaleFactor ?? 1,
      };
      if (options.video) {
        const videoDir = options.videoDir
          ? resolve(options.videoDir)
          : join(baseDir, "video");
        ensureDir(videoDir);
        contextOptions.recordVideo = { dir: videoDir, size: options.viewport };
      }

      const context: NativeBrowserContext = await browser.newContext(contextOptions);
      const videos: Video[] = [];
      if (options.video) {
        context.on("page", (page) => {
          const video = page.video();
          if (video) videos.push(video);
        });
      }
      if (options.trace) {
        await context.tracing.start({ screenshots: true, snapshots: true });
      }

      const tracePath = join(baseDir, `${sessionId}-trace.zip`);
      const closeHook = async (phase: "before" | "after"): Promise<void> => {
        if (phase === "before") {
          // Flush the trace while the context is still open.
          if (options.trace) {
            await context.tracing.stop({ path: tracePath }).catch(() => undefined);
          }
          return;
        }

        if (existsSync(tracePath)) {
          await collector
            .add({
              kind: "trace",
              id: newId("art"),
              name: "trace",
              path: tracePath,
              createdAt: new Date().toISOString(),
              sizeBytes: fileSize(tracePath),
            })
            .catch(() => undefined);
        }
        for (const video of videos) {
          try {
            const source = await video.path();
            if (!existsSync(source)) continue;
            const fileName = `${sessionId}-${basename(source)}`;
            const destination = join(baseDir, fileName);
            if (resolve(source) !== resolve(destination)) copyFile(source, destination);
            await collector.add({
              kind: "video",
              id: newId("art"),
              name: fileName,
              path: destination,
              createdAt: new Date().toISOString(),
              sizeBytes: fileSize(destination),
            });
          } catch {
            // A video that failed to finalize is simply skipped.
          }
        }
      };

      return new PlaywrightSession(
        sessionId,
        browser,
        context,
        collector,
        this.name,
        closeHook,
      );
    } catch (error) {
      await browser.close().catch(() => undefined);
      throw new BrowserError(
        `Failed to create browser session: ${toErrorMessage(error)}`,
        "Run `fhraqa browser doctor` to diagnose.",
      );
    }
  }

  async listInstalled(): Promise<BrowserInstallInfo[]> {
    const version = await this.version();
    const result: BrowserInstallInfo[] = [];
    for (const engine of ENGINES) {
      let path: string | undefined;
      try {
        path = engineType(engine).executablePath();
      } catch {
        path = undefined;
      }
      result.push({
        name: engine,
        version,
        path,
        installed: Boolean(path && existsSync(path)),
      });
    }
    return result;
  }

  async install(
    engine?: BrowserEngine | string,
  ): Promise<{ installed: string[]; output: string }> {
    const requested = engine ? engine.toLowerCase() : undefined;
    if (requested && !ENGINES.includes(requested as BrowserEngine)) {
      throw new BrowserError(
        `Unknown browser engine: ${engine}`,
        `Supported engines: ${ENGINES.join(", ")}`,
      );
    }
    const engines: BrowserEngine[] = requested
      ? [requested as BrowserEngine]
      : [...ENGINES];
    const cli = cliPath();
    return new Promise<{ installed: string[]; output: string }>((resolvePromise, reject) => {
      let output = "";
      const child = spawn(process.execPath, [cli, "install", ...engines], {
        stdio: ["inherit", "pipe", "pipe"],
      });
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.on("error", (error) => {
        reject(
          new BrowserError(
            `Failed to run browser installer: ${toErrorMessage(error)}`,
          ),
        );
      });
      child.on("close", (code) => {
        if (code === 0) {
          resolvePromise({ installed: engines, output });
        } else {
          const tail = output.trim().slice(-600);
          reject(
            new BrowserError(
              `Browser installer exited with code ${code ?? "unknown"}${tail ? `: ${tail}` : ""}`,
              "Check your network connection and retry `fhraqa browser install`.",
            ),
          );
        }
      });
    });
  }

  async doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
    checks.push(
      major >= 18
        ? { name: "node", status: "pass", message: `Node ${process.versions.node}` }
        : {
            name: "node",
            status: "fail",
            message: `Node ${process.versions.node} is too old`,
            hint: "Upgrade to Node 18 or newer.",
          },
    );

    let resolves = true;
    try {
      cliPath();
    } catch (error) {
      resolves = false;
      checks.push({
        name: "playwright-core",
        status: "fail",
        message: `playwright-core could not be resolved: ${toErrorMessage(error)}`,
        hint: "Run `npm install` in the project root.",
      });
    }
    if (resolves) {
      checks.push({
        name: "playwright-core",
        status: "pass",
        message: `playwright-core ${await this.version()} is available`,
      });
    }

    for (const engine of ENGINES) {
      let path: string | undefined;
      try {
        path = engineType(engine).executablePath();
      } catch {
        path = undefined;
      }
      const installed = Boolean(path && existsSync(path));
      checks.push(
        installed
          ? {
              name: engine,
              status: "pass",
              message: `${engine} binary found at ${path}`,
            }
          : {
              name: engine,
              status: "warn",
              message: `${engine} binary is missing`,
              hint: "Run `fhraqa browser install` to install browser binaries.",
            },
      );
    }

    const hasDisplay =
      process.platform === "win32" ||
      process.platform === "darwin" ||
      Boolean(process.env.DISPLAY) ||
      Boolean(process.env.WAYLAND_DISPLAY) ||
      Boolean(process.env.CI);
    checks.push(
      hasDisplay
        ? {
            name: "display",
            status: "pass",
            message: "A display or CI environment is available for headed browsers",
          }
        : {
            name: "display",
            status: "warn",
            message: "No display detected for headed browsers",
            hint: "Use `xvfb-run` or set CI=true when running headed.",
          },
    );

    return { checks, ok: !checks.some((check) => check.status === "fail") };
  }

  async version(): Promise<string> {
    try {
      const packagePath = nodeRequire.resolve("playwright-core/package.json");
      const pkg = readJson<{ version?: string }>(packagePath);
      return pkg?.version ?? "unknown";
    } catch {
      return "unknown";
    }
  }
}
