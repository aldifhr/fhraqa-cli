import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { ensureDir, readJson, readText, writeJson, writeText } from "../../utils/fs.js";
import { printJson, promptText } from "../ui.js";
import { isNonInteractive } from "../globals.js";

type ClientId = "claude-code" | "cursor" | "vscode" | "opencode" | "windsurf" | "codex";

interface InstallReport {
  client: ClientId;
  path: string;
  status: "installed" | "updated" | "unchanged" | "skipped";
  message?: string;
}

const PROJECT_CLIENTS: ClientId[] = ["claude-code", "cursor", "vscode", "opencode"];
const ALL_CLIENTS: ClientId[] = [...PROJECT_CLIENTS, "windsurf", "codex"];

function serverEntry(command: string): { command: string; args: string[] } {
  return { command, args: ["mcp"] };
}

/** Merge the fhraqa server into a client config, preserving other servers. */
function mergeServer(file: string, key: "mcpServers" | "servers" | "mcp", command: string, extra?: Record<string, unknown>): InstallReport["status"] {
  const existing = readJson<Record<string, unknown>>(file) ?? {};
  const servers = (existing[key] as Record<string, unknown> | undefined) ?? {};
  const had = Boolean(servers.fhraqa);
  servers.fhraqa = { ...(extra ?? {}), ...serverEntry(command) };
  existing[key] = servers;
  writeJson(file, existing);
  return had ? "updated" : "installed";
}

export async function installMcpCommand(options: {
  client?: string[];
  scope?: string;
  yes?: boolean;
  command?: string;
  json?: boolean;
}): Promise<void> {
  const cwd = process.cwd();
  const command = options.command ?? "fhraqa";

  let clients: ClientId[];
  if (options.client?.length) {
    clients = options.client.map((value) => value.toLowerCase() as ClientId);
    for (const client of clients) {
      if (!ALL_CLIENTS.includes(client)) {
        throw new Error(`Unknown MCP client "${client}". Supported: ${ALL_CLIENTS.join(", ")}`);
      }
    }
  } else if (isNonInteractive() || options.yes) {
    clients = PROJECT_CLIENTS;
  } else {
    const answer = await promptText(
      `MCP clients (comma separated: ${ALL_CLIENTS.join(", ")})`,
      PROJECT_CLIENTS.join(","),
    );
    clients = answer.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean) as ClientId[];
  }

  const reports: InstallReport[] = [];
  for (const client of clients) {
    try {
      switch (client) {
        case "claude-code": {
          const file = join(cwd, ".mcp.json");
          reports.push({ client, path: file, status: mergeServer(file, "mcpServers", command) });
          break;
        }
        case "cursor": {
          const file = join(cwd, ".cursor", "mcp.json");
          ensureDir(join(cwd, ".cursor"));
          reports.push({ client, path: file, status: mergeServer(file, "mcpServers", command) });
          break;
        }
        case "vscode": {
          const file = join(cwd, ".vscode", "mcp.json");
          ensureDir(join(cwd, ".vscode"));
          reports.push({
            client,
            path: file,
            status: mergeServer(file, "servers", command, { type: "stdio" }),
          });
          break;
        }
        case "opencode": {
          const file = join(cwd, "opencode.json");
          const existing = readJson<Record<string, unknown>>(file) ?? {};
          const servers = (existing.mcp as Record<string, unknown> | undefined) ?? {};
          const had = Boolean(servers.fhraqa);
          servers.fhraqa = { type: "local", command: [command, "mcp"], enabled: true };
          existing.mcp = servers;
          if (!existing.$schema) existing.$schema = "https://opencode.ai/config.json";
          writeJson(file, existing);
          reports.push({ client, path: file, status: had ? "updated" : "installed" });
          break;
        }
        case "windsurf": {
          const file = join(homedir(), ".codeium", "windsurf", "mcp_config.json");
          ensureDir(join(homedir(), ".codeium", "windsurf"));
          reports.push({ client, path: file, status: mergeServer(file, "mcpServers", command) });
          break;
        }
        case "codex": {
          const file = join(homedir(), ".codex", "config.toml");
          const existing = readText(file) ?? "";
          if (/\[mcp_servers\.fhraqa\]/.test(existing)) {
            reports.push({ client, path: file, status: "unchanged", message: "already configured" });
            break;
          }
          ensureDir(join(homedir(), ".codex"));
          const block = `\n[mcp_servers.fhraqa]\ncommand = ${JSON.stringify(command)}\nargs = ["mcp"]\n`;
          writeText(file, existing.replace(/\s*$/, "\n") + block);
          reports.push({ client, path: file, status: "installed" });
          break;
        }
      }
    } catch (error) {
      reports.push({
        client,
        path: "(unknown)",
        status: "skipped",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (options.json) {
    printJson(reports);
    return;
  }
  console.log(pc.bold("\nMCP server installation"));
  for (const report of reports) {
    const icon =
      report.status === "skipped"
        ? pc.yellow("!")
        : report.status === "unchanged"
          ? pc.gray("•")
          : pc.green("✔");
    console.log(`  ${icon} ${report.client.padEnd(12)} ${report.status.padEnd(10)} ${report.path}${report.message ? pc.gray(` (${report.message})`) : ""}`);
  }
  console.log(pc.gray(`\n  Server entry: ${command} mcp`));
  console.log(pc.gray("  Restart the client (or reload its MCP servers) to pick up the change."));
}

export function registerInstallMcp(program: Command): void {
  program
    .command("install-mcp")
    .description("Add the fhraqa MCP server to coding-agent client configs")
    .option("--client <client>", `client to configure: ${ALL_CLIENTS.join(", ")} (repeatable)`, (value: string, previous: string[] = []) => [...previous, value])
    .option("--scope <scope>", "project or user (clients that only support one scope ignore this)", "project")
    .option("--command <command>", "fhraqa executable to launch", "fhraqa")
    .option("-y, --yes", "install for all project-scope clients without prompting")
    .option("--json", "machine-readable output")
    .action(installMcpCommand);
}

