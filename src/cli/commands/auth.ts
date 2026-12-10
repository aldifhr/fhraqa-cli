import type { Command } from "commander";
import pc from "picocolors";
import { AuthError } from "../../utils/errors.js";
import { maskSecret } from "../../config/loader.js";
import { banner, header, keyValue, printJson, promptSecret } from "../ui.js";
import { buildRuntime } from "../context.js";
import { isNonInteractive } from "../globals.js";

export async function loginCommand(options: { token?: string }): Promise<void> {
  const runtime = await buildRuntime();
  const provided = options.token ?? process.env.FHRAQA_TOKEN;
  if (!provided && isNonInteractive()) {
    throw new AuthError(
      "A token is required in non-interactive mode.",
      "Pass --token, set FHRAQA_TOKEN, or run login in a terminal.",
    );
  }
  const token = provided ?? (await promptSecret("fhraqa API token"));
  if (!token) throw new AuthError("A token is required to sign in.", "Pass --token or set FHRAQA_TOKEN.");

  console.log(banner());
  header("Sign in to fhraqa cloud");
  const credentials = await runtime.cloud.login(token);
  keyValue([
    ["endpoint", credentials.endpoint],
    ["account", credentials.account ?? "unknown"],
    ["token", maskSecret(credentials.token)],
    ["obtained at", credentials.obtainedAt],
  ]);
  console.log(pc.green("✔") + " Signed in. Credentials stored in ~/.fhraqa/credentials.json");
}

export async function logoutCommand(): Promise<void> {
  const runtime = await buildRuntime();
  await runtime.cloud.logout();
  console.log(pc.green("✔") + " Signed out and removed stored credentials.");
}

export async function whoamiCommand(options: { json?: boolean }): Promise<void> {
  const runtime = await buildRuntime({ json: options.json });
  const credentials = await runtime.cloud.getCredentials();
  const envToken = process.env.FHRAQA_TOKEN ? true : false;
  const info = {
    authenticated: Boolean(credentials),
    account: credentials?.account ?? null,
    endpoint: credentials?.endpoint ?? runtime.config.cloud.endpoint,
    tokenSource: envToken ? "FHRAQA_TOKEN" : credentials ? "stored credentials" : null,
    expiresAt: credentials?.expiresAt ?? null,
  };

  if (options.json) {
    printJson(info);
    return;
  }
  header("fhraqa account");
  keyValue([
    ["authenticated", info.authenticated ? pc.green("yes") : pc.yellow("no")],
    ["account", info.account ?? "—"],
    ["endpoint", info.endpoint],
    ["token source", info.tokenSource ?? "—"],
    ["expires at", info.expiresAt ?? "—"],
  ]);
  if (!info.authenticated) console.log(pc.gray("\n  Sign in with `fhraqa login`."));
}

export function registerAuth(program: Command): void {
  program
    .command("login")
    .description("Authenticate with the fhraqa platform")
    .option("-t, --token <token>", "API token (prefer FHRAQA_TOKEN or interactive prompt)")
    .option("--server <url>", "override the cloud endpoint for this login")
    .action(loginCommand);

  program.command("logout").description("Remove stored credentials").action(logoutCommand);

  program
    .command("whoami")
    .description("Show the account and endpoint for the current credentials")
    .option("--json", "machine-readable output")
    .action(whoamiCommand);
}
