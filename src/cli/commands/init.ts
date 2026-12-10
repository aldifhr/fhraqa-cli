import { join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { ensureDir, pathExists, writeText } from "../../utils/fs.js";
import { banner, confirm, header, hint, promptText, section } from "../ui.js";

export interface InitOptions {
  name?: string;
  url?: string;
  engine?: string;
  force?: boolean;
  yes?: boolean;
}

const CONFIG_TEMPLATE = (name: string, url: string, engine: string) => `name: ${name}

include:
  - "**/*.test.yaml"
  - "**/*.module.yaml"

exclude:
  - "**/node_modules/**"

retries: 1
parallel: 4
recordVideo: on-fail

execution:
  mode: local
  timeout: 30000
  isolation: context

environments:
  - name: development
    baseUrl: ${url}
    envVariables:
      TEST_USERNAME: \${TEST_USERNAME}
      TEST_PASSWORD: \${TEST_PASSWORD}

browser:
  defaultBrowserType: ${engine}
  headless: true
  smartWaitingTimeoutMs: 5000
  pageLoadTimeoutMs: 30000

ai:
  provider: custom
  model: fhraqa-local-1
  memory: true
  failureRecovery: true
  classification: true
  agents:
    locator: enabled
    assertion: enabled
    visualAssertion: enabled
    exploration: enabled
    failureInvestigation: enabled
    recovery: enabled
`;

const SAMPLE_TEST = (name: string, url: string) => `id: ${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-smoke
name: ${name} smoke check
description: Verify the application serves a usable home page
version: "1.0.0"
suite: smoke
tags:
  - smoke
  - onboarding

steps:
  - action: navigate
    target: ${url}

assertions:
  - type: visible
    element:
      css: body
    description: The page should render a body element
`;

export async function initCommand(options: InitOptions): Promise<void> {
  const cwd = process.cwd();
  const configPath = join(cwd, "fhraqa.config.yaml");
  const legacyPath = join(cwd, "fhraqa.config.ts");

  console.log(banner());
  header("Initialize fhraqa project");

  if (pathExists(configPath) && !options.force) {
    if (!options.yes) {
      const overwrite = await confirm("fhraqa.config.yaml already exists. Overwrite?", false);
      if (!overwrite) {
        hint("Kept existing configuration. Use --force to overwrite non-interactively.");
        return;
      }
    } else {
      throw new Error("fhraqa.config.yaml already exists. Pass --force to overwrite.");
    }
  }

  const dirName = cwd.split(/[\\/]/).filter(Boolean).pop() ?? "my-application";
  const name = options.name ?? (options.yes ? dirName : await promptText("Project name", dirName));
  const url =
    options.url ??
    (options.yes
      ? "http://localhost:3000"
      : await promptText("Application base URL", "http://localhost:3000"));
  const engine =
    options.engine ??
    (options.yes ? "chromium" : await promptText("Browser engine (chromium/firefox/webkit)", "chromium"));

  if (!/^https?:\/\//i.test(url)) throw new Error("Base URL must start with http:// or https://");
  if (!["chromium", "firefox", "webkit"].includes(engine)) {
    throw new Error(`Unsupported browser engine "${engine}". Choose chromium, firefox or webkit.`);
  }

  if (pathExists(legacyPath) && !options.force) {
    hint("An existing fhraqa.config.ts was detected. Run `fhraqa config migrate` to convert it.");
  }

  writeText(configPath, CONFIG_TEMPLATE(name, url, engine));
  ensureDir(join(cwd, "tests", "fhraqa"));
  ensureDir(join(cwd, ".fhraqa", "artifacts"));
  ensureDir(join(cwd, ".fhraqa", "runs"));
  writeText(join(cwd, "tests", "fhraqa", "smoke.test.yaml"), SAMPLE_TEST(name, url));
  writeText(
    join(cwd, ".env.example"),
    `# Copy to .env and set only the keys you use.\n# Never commit .env or put these values in fhraqa.config.yaml.\nFHRAQA_BASE_URL=${url}\nTEST_USERNAME=\nTEST_PASSWORD=\nFHRAQA_API_KEY=\nFHRAQA_TOKEN=\nOPENAI_API_KEY=\nANTHROPIC_API_KEY=\nGEMINI_API_KEY=\n`,
  );
  writeText(
    join(cwd, ".fhraqa", "README.md"),
    [
      "# fhraqa local state",
      "",
      "- `artifacts/` — screenshots, videos, traces and logs",
      "- `runs/` — persisted execution records (`fhraqa results`)",
      "- `memory/` — project-scoped, versioned AI memory (evidence-backed)",
      "- `sessions.json` — descriptors for sessions shared with FhraQA Browser",
      "- `config.override.json` — local-only config overrides written by `fhraqa config set`",
      "- `imported/` — scenarios pulled by `fhraqa cloud sync`",
      "",
      "This directory is generated and should be git-ignored.",
      "",
    ].join("\n"),
  );

  section("Created");
  for (const file of [
    "fhraqa.config.yaml",
    "tests/fhraqa/smoke.test.yaml",
    ".env.example",
    ".fhraqa/README.md",
  ]) {
    console.log(`  ${pc.green("+")} ${file}`);
  }

  section("Next steps");
  hint("1. fhraqa check                  — validate config and test definitions");
  hint("2. fhraqa doctor                 — check browser and AI runtime");
  hint("3. fhraqa browser install         — install a browser binary");
  hint("4. fhraqa test run                — execute the smoke check");
  hint("5. fhraqa app --port 3000         — open the connected visual workspace");
  hint("6. fhraqa ai explore --task \"Explore the app and find bugs\"");
  hint("Secrets: set FHRAQA_API_KEY / FHRAQA_TOKEN / provider keys in the environment only");
}

export function registerInit(program: Command): void {
  program
    .command("init")
    .description("Initialize a new fhraqa testing project")
    .option("-n, --name <name>", "project name")
    .option("-u, --url <url>", "application base URL")
    .option("-e, --engine <engine>", "browser engine: chromium, firefox or webkit")
    .option("-f, --force", "overwrite an existing configuration")
    .option("-y, --yes", "accept all defaults without prompting")
    .action(initCommand);
}
