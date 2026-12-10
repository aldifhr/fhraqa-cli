import { join } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { ensureDir, writeText } from "../../utils/fs.js";
import { printJson } from "../ui.js";
import { globalOptions } from "../globals.js";

interface Skill {
  name: string;
  description: string;
  body: string;
}

const SKILLS: Skill[] = [
  {
    name: "fhraqa-test",
    description: "Author, validate and run fhraqa browser tests in this repository.",
    body: `# fhraqa-test

Use this skill when writing or running browser end-to-end tests with fhraqa.

## Workflow
1. \`fhraqa list\` to see existing definitions.
2. Write a YAML definition under \`tests/fhraqa\` (\`*.test.yaml\`) with \`id\`, \`name\`, \`suite\`, \`steps\` and at least one assertion.
3. \`fhraqa lint\` and \`fhraqa check\` before running.
4. \`fhraqa test run --suite <suite>\` (add \`--dry-run\` to preview).
5. Inspect failures with \`fhraqa results\`, then \`fhraqa ai analyze --id <run-id>\`.

## Rules
- Never put secrets in YAML: use \`\${ENV_VAR}\` and set the variable in the environment.
- Assertions must fail for the right reason; do not weaken them to make a run pass.
- Use \`fhraqa ai generate --task "..."\` for a first draft, then review and edit it.
`,
  },
  {
    name: "fhraqa-maintain",
    description: "Diagnose, classify and repair failing fhraqa runs.",
    body: `# fhraqa-maintain

Use this skill when a fhraqa run failed and you need to decide what to do.

## Workflow
1. \`fhraqa results\` and \`fhraqa runs show <run-id>\`.
2. \`fhraqa ai analyze --id <run-id>\` for classification and evidence.
3. If it is a locator failure: \`fhraqa ai repair --id <run-id> --apply\` (review the proposal first).
4. If it is an application defect: keep the test failing and report the bug; never mask it.
5. Re-check with \`fhraqa rerun <run-id>\`.

## Rules
- Recovery may fix locators, never expectations.
- A failure classification is evidence, not proof; confirm in a fresh run.
- Quarantine (\`fhraqa quarantine add <test-id>\`) only after a human decision.
`,
  },
  {
    name: "fhraqa-spec",
    description: "Turn a feature description into reviewed fhraqa test cases.",
    body: `# fhraqa-spec

Use this skill when converting a feature description or user flow into a test plan.

## Workflow
1. Restate the flow: initial state, actions, expected outcome.
2. List open questions. Do not guess credentials, data or expected values; ask instead.
3. \`fhraqa ai generate --prompt-only --task "<flow>"\` if you want to use a specific model, then \`--from-response <file>\`.
4. Review each generated step: is it executable, independent, and does it assert the intended outcome?
5. Save under \`tests/fhraqa\` and run \`fhraqa lint\`.

## Rules
- Every case needs an explicit assertion tied to the requirement.
- Keep cases small enough to rerun alone (each establishes its own starting state).
- Mark assumptions in \`metadata.questions\` rather than encoding them as passing steps.
`,
  },
];

const TARGET_DIRS: Record<string, (cwd: string) => string> = {
  opencode: (cwd) => join(cwd, ".agents", "skills"),
  "claude-code": (cwd) => join(cwd, ".claude", "skills"),
  cursor: (cwd) => join(cwd, ".cursor", "skills"),
  codex: (cwd) => join(cwd, ".codex", "skills"),
  vscode: (cwd) => join(cwd, ".agents", "skills"),
};

export async function skillsCommand(options: { target?: string; output?: string; json?: boolean }): Promise<void> {
  const target = options.target ?? "opencode";
  const resolver = TARGET_DIRS[target];
  if (!resolver) {
    throw new Error(`Unknown skill target "${target}". Supported: ${Object.keys(TARGET_DIRS).join(", ")}`);
  }
  const baseDir = options.output ?? resolver(process.cwd());
  ensureDir(baseDir);
  const written: string[] = [];
  for (const skill of SKILLS) {
    const dir = join(baseDir, skill.name);
    ensureDir(dir);
    const path = join(dir, "SKILL.md");
    writeText(path, `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}`);
    written.push(path);
  }

  if (options.json) {
    printJson({ target, baseDir, skills: SKILLS.map((skill) => skill.name), written });
    return;
  }
  console.log(pc.green("✔") + ` Installed ${SKILLS.length} fhraqa skill(s) for ${target}`);
  for (const path of written) console.log(pc.gray(`  ${path}`));
  console.log(pc.gray("  Restart or reload your coding agent to pick them up."));
}

export function registerSkills(program: Command): void {
  program
    .command("skills")
    .description("Install fhraqa agent skills (test, maintain, spec) into a coding agent")
    .option("--target <target>", `agent target: ${Object.keys(TARGET_DIRS).join(", ")}`, "opencode")
    .option("-o, --output <dir>", "explicit skills directory")
    .option("--json", "machine-readable output")
    .action((options: { target?: string; output?: string; json?: boolean }) => {
      // Headless installs default to opencode unless a target was given.
      void globalOptions();
      return skillsCommand(options);
    });
}
