import { spawn } from "node:child_process";
import type { Command } from "commander";
import { buildRuntime } from "../context.js";
import { banner, header, keyValue } from "../ui.js";
import { LocalSessionBridge } from "../../session/bridge.js";
import { startSessionServer } from "../../session/server.js";
import { FhraqaError } from "../../utils/errors.js";

export interface AppOptions {
  port?: string;
  host?: string;
  noOpen?: boolean;
}

function resolvePort(raw?: string): number {
  const value = raw ?? process.env.PORT ?? "3000";
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new FhraqaError(`Invalid port "${value}"`, {
      code: "SESSION_ERROR",
      hint: "Pass a port between 1 and 65535 with --port.",
    });
  }
  return port;
}

/** Best-effort browser launch — never fails the command. */
function openWorkspace(url: string): void {
  try {
    const command =
      process.platform === "win32" ? "start" : process.platform === "darwin" ? "open" : "xdg-open";
    const args = process.platform === "win32" ? ["", url] : [url];
    const child = spawn(command, args, {
      shell: process.platform === "win32",
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Opening a browser is optional.
  }
}

function waitForShutdown(): Promise<void> {
  return new Promise<void>((resolve) => {
    const handler = (): void => {
      process.off("SIGINT", handler);
      process.off("SIGTERM", handler);
      resolve();
    };
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  });
}

export async function appCommand(options: AppOptions): Promise<void> {
  const port = resolvePort(options.port);
  const host = options.host ?? "127.0.0.1";
  const runtime = await buildRuntime({ required: true });

  const bridge = new LocalSessionBridge(runtime.browser, {
    artifactsDir: runtime.paths.artifactsDir,
    config: runtime.config,
  });
  const server = await startSessionServer({
    bridge,
    port,
    host,
    onLog: (message) => console.error(message),
  });

  console.log(banner());
  header("FhraQA Browser workspace");
  keyValue([
    ["url", server.url],
    ["host", host],
    ["port", port],
    ["artifacts", runtime.paths.artifactsDir],
  ]);
  console.log("  Press Ctrl+C to stop the server.");

  if (!options.noOpen) openWorkspace(server.url);

  await waitForShutdown();

  await server.stop().catch(() => undefined);
  await bridge.closeAll().catch(() => undefined);
  await runtime.browser.shutdownAll().catch(() => undefined);
}

export function registerApp(program: Command): void {
  program
    .command("app")
    .description("Start the shared browser session workspace and control server")
    .option("-p, --port <port>", "HTTP port (default: 3000 or $PORT)")
    .option("-H, --host <host>", "bind address (default: 127.0.0.1)")
    .option("--no-open", "do not open the workspace in a browser")
    .action((raw: { port?: string; host?: string; open?: boolean }) =>
      appCommand({
        port: raw.port,
        host: raw.host,
        noOpen: raw.open === false,
      }),
    );
}
