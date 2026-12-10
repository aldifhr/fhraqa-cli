# fhraqa

An AI-native browser testing CLI, runtime and agent platform. `fhraqa` is a first-class developer product with its own execution lifecycle and extensible runtime — not a thin wrapper around Playwright commands.

> Inspiration only: the developer experience is informed by modern autonomous testing tools, but the command design, abstractions, execution model, agent orchestration and protocol are an independent implementation.

## Quick start

```bash
pnpm install
pnpm build
node dist/index.js init --yes
node dist/index.js check
node dist/index.js browser install chromium
node dist/index.js test run
node dist/index.js app --port 3000
```

After installation, replace `node dist/index.js` with `fhraqa`.

## Command surface

| Group | Commands |
| --- | --- |
| Project | `init`, `config`, `config set`, `config unset`, `config migrate`, `doctor`, `login`, `logout`, `whoami` |
| App & editor | `app [--port]`, `session list/create/show/action/takeover/pause/resume/close` |
| Test management | `list`, `lint`, `check`, `test create`, `test run`, `test list`, `test show` |
| Browser | `browser install [engine]`, `browser list`, `browser doctor` |
| AI | `ai generate`, `ai select`, `ai analyze`, `ai repair`, `ai explore`, `explore` |
| Results | `results`, `results upload`, `results merge`, `results check`, `results view`, `runs list/show/cancel/delete`, `report <run-id>` |
| Quality gates | `quarantine [list]`, `quarantine add/remove`, `memory [list/show/accept/reject/forget/outcome]` |
| Snapshots | `snapshot [--output]` |
| Platform | `cloud status`, `cloud sync`, `cloud connect`, `mcp`, `install-mcp` |

Global flags: `-c, --config <path>`, `-y, --yes`, `-v, --verbose`, `-q, --quiet`. Most commands support `--json`. `--headed` shows the browser on `explore`/`test run`.

Execution flags worth knowing on `test run`:

- `--dry-run` prints what would run without launching a browser (`--json` supported).
- `--parallel <n|auto>` runs tests concurrently, each in its own browser session (defaults to `execution.parallel`; `auto` sizes from the CPU count).
- `--env <name>` applies a configured environment (base URL + variables) before test definitions are parsed.
- `--from-snapshot <dir>` replays a snapshot created by `fhraqa snapshot` using its frozen config and definitions.
- `--shard-index <n> --shard-count <n>` split a suite deterministically across CI machines.
- `--changed [base]` runs only tests related to the git diff (see `fhraqa ai select`).
- `--slow-mo <ms>` delays browser steps; `--run-group-id <uuid>` groups separate invocations.
- `--skip-quarantined` / `--only-quarantined` control quarantined tests; by default they run but do not gate the exit code.
- `--start "<command>"` boots the app first; `--wait-on <url>` waits for it; both are cleaned up afterwards.
- `--retries`, `--headed`, `--engine`, `--base-url`, `--label`, `--tag`, `--suite`.

Each run also writes a live `<run-id>.progress.json` next to its record so CI or an editor can poll step progress while the run executes.

`fhraqa results check` is a CI gate that exits non-zero when any run is not clean (failed, cancelled, or passed only after recovery); `--allow-recovered` relaxes the recovery rule. `fhraqa results view` serves a local read-only viewer. `fhraqa report <run-id> --format junit` exports JUnit XML for CI dashboards.

Errors print a machine-readable line to stderr for CI and coding agents:

```text
fhraqa-error: {"code":"AUTH_ERROR","group":"auth","retry":"no","attribution":"user-action","message":"..."}
```

## Architecture

```
apps/                      (workspace: web, api, worker targets)
packages/config            configuration contract, Zod schemas, YAML mapping
src/
  cli/                     command parsing, prompts, formatting, runtime assembly
  config/                  YAML-first loading, env interpolation, migration
  definitions/             YAML test definitions: modules, assertions, linting
  browser/                 provider-neutral abstractions + Playwright provider
  artifacts/               screenshots, videos, traces, logs, JSON
  ai/                      providers, memory, planner, explorer, resolver,
                           action planner, assertion evaluator, recovery
  agents/                  specialized, versioned agents + explicit orchestrator
  engine/                  discovery, execution, retries, cancellation, persistence
  session/                 shared CLI ↔ Browser sessions, HTTP + WebSocket protocol
  cloud/                   auth, API client, sync, local worker
  runtime/                 dependency-injection context
  utils/                   filesystem, ids, errors, logging, paths
```

Layering rules:

- The AI runtime and test engine depend only on the interfaces in `src/browser/types.ts`. They never import Playwright.
- Agents never route to each other. `ExplicitAgentOrchestrator` runs exactly the agent or workflow the caller names; routing is never inferred from text.
- The Browser UI must not implement its own automation engine: `fhraqa app` serves a workspace over the same session bridge the CLI uses.
- The CLI does not depend on Next.js or any web framework.

### Browser abstraction

`BrowserProvider` → `BrowserSession` → `BrowserContext` → `BrowserPage`, with `BrowserAction`/`ActionResult` for every interaction, `snapshot()` / `accessibilityTree()` / `dom()` inspection, network and console monitors, and an `ArtifactCollector`. Snapshots assign stable `ref@N` handles; locator recovery rescores the DOM when a selector goes stale.

### Specialized AI agents

Each agent has one responsibility, a version, explicit capabilities, Zod input/output schemas and execution logs:

`locator` · `assertion` · `visualAssertion` · `exploration` · `failureClassification` · `failureRecovery` · `bugInvestigation` · `dataExtraction` · `planner`

Failure classification distinguishes application defects, assertion failures, locator failures, network/browser/infrastructure failures, timeouts and instability. Recovery refuses to act on application defects or assertion failures, so a genuine bug can never be silently turned into a pass. Every recovery is recorded.

### AI memory

Project-scoped, versioned and evidence-backed (`.fhraqa/memory/<project>.json`). Entries expire, can be invalidated, and never store test expectations. Locator results are cached per intent + snapshot reference to avoid repeated model calls; deterministic heuristics give reproducible runs.

### Providers

The AI runtime is provider-agnostic: OpenAI, Anthropic, Gemini, any OpenAI-compatible endpoint, custom and local providers. The default deterministic offline engine requires no credentials. Keys are read from the environment (`FHRAQA_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`).

### Shared sessions and live workspace

`fhraqa app` starts an HTTP + WebSocket server (`hono` + `ws`) exposing the session bridge. CLI and Browser share sessions with ownership locks, conflict prevention, action streaming, manual takeover and pause/resume. The workspace UI at `/` lists sessions, streams activity and lets a human take over from the agent.

### MCP

`fhraqa mcp` runs a stdio JSON-RPC MCP server so external coding agents can list tests, generate and execute them, explore applications, analyse runs, act on sessions and run diagnostics through the same runtime services as the CLI.

## Configuration

`fhraqa.config.yaml` is the primary format (validated with Zod):

```yaml
name: my-application

include:
  - "**/*.test.yaml"
  - "**/*.module.yaml"

exclude:
  - "**/node_modules/**"

retries: 2
parallel: 4
recordVideo: on-fail

execution:
  mode: local
  timeout: 30000
  isolation: context

environments:
  - name: development
    baseUrl: http://localhost:3000
    envVariables:
      TEST_USERNAME: ${TEST_USERNAME}
      TEST_PASSWORD: ${TEST_PASSWORD}

browser:
  defaultBrowserType: Chromium
  headless: false
  smartWaitingTimeoutMs: 5000
  pageLoadTimeoutMs: 30000

ai:
  provider: custom
  model: configured-model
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
```

- `${ENV_VAR}` placeholders are interpolated at load time.
- Environment overrides: `FHRAQA_BASE_URL`, `FHRAQA_HEADLESS`, `FHRAQA_BROWSER`, `FHRAQA_TIMEOUT`, `FHRAQA_RETRIES`, `FHRAQA_AI_MODEL`, `FHRAQA_AI_ENDPOINT`, `FHRAQA_CLOUD_ENDPOINT`.
- `fhraqa config set <path> <value>` writes local-only overrides to `.fhraqa/config.override.json`.
- A legacy `fhraqa.config.ts` is still accepted; `fhraqa config migrate` converts it to YAML.
- **Secrets are never stored in configuration.** Only environment variable names appear in config files and snapshots.

## Test definitions

YAML definitions under `tests/fhraqa` (configurable), supporting modules, dependencies, preconditions, assertions, metadata and versioning:

```yaml
id: login-authentication
name: Login Authentication
description: Verify authentication behavior
version: "1.0.0"
suite: authentication

modules:
  - shared/navigation.module.yaml

steps:
  - action: navigate
    target: /login

  - action: fill
    element:
      role: textbox
      name: Email
    value: user@example.com

  - action: fill
    element:
      role: textbox
      name: Password
    value: ${TEST_PASSWORD}

  - action: click
    element:
      role: button
      name: Sign in

assertions:
  - type: url
    expected: /dashboard

  - type: visible
    element:
      text: Welcome
```

`fhraqa lint` validates definitions (unknown actions, duplicate ids, unresolved env vars, literal secrets, module cycles); `fhraqa check` validates config, definitions and project setup without launching a browser.

Additional step and assertion capabilities:

- **Soft assertions** (`soft: true`): the failure is recorded but later steps still run; the test fails at completion.
- **Network mocking**: `action: mock` with a URL glob and a JSON spec (`status`, `body`, `headers`, `contentType`, `method`), undone with `action: unmock`.
- **Files**: `action: upload` (target input `#file`, value path(s)) and `action: download` (trigger target, destination value).
- **Auth state**: `action: saveAuth` / `action: loadAuth` with a storage-state path. Loading restores cookies and localStorage; sessions kept in sessionStorage or IndexedDB cannot be restored.

## Runs, artifacts and reports

- Run records: `.fhraqa/runs/<run-id>.json` (`results`, `runs show`).
- Artifacts: `.fhraqa/artifacts/` (screenshots, videos, traces, logs).
- Reports: `fhraqa report <run-id> --format terminal|json|markdown|html [--output path]`.
- Merge/upload: `fhraqa results merge`, `fhraqa results upload`.
- Snapshots: `fhraqa snapshot` writes a reproducible, hashed manifest with sanitized config and definitions, and **never** includes secrets.

## Cloud contract

`FHRAQA_CLOUD_ENDPOINT` (default `https://cloud.fhraqa.dev`):

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/v1/auth/verify` | verify bearer token |
| GET | `/api/v1/me` | account info |
| GET | `/api/v1/projects` | list projects |
| POST | `/api/v1/scenarios/sync` | push scenarios |
| GET | `/api/v1/scenarios` | pull scenarios |
| POST | `/api/v1/runs` | push a run record |
| GET | `/api/v1/runs/requests` | poll queued remote jobs |
| PATCH | `/api/v1/jobs/:id` | update job status |
| POST | `/api/v1/runs/:id/artifacts` | upload artifact metadata |

`fhraqa cloud connect` runs a local worker that polls queued jobs, executes them with the same engine as `test run`, reports status and uploads artifacts. The runtime stays independent of the deployment environment: local execution runs the browser on the user's machine, cloud execution submits the same job structure to remote workers.

## Development

```bash
pnpm install
pnpm build        # builds @fhraqa/config first, then the CLI
pnpm typecheck
pnpm test         # builds, then runs vitest (CLI smoke + runtime unit tests)
pnpm dev -- --help
pnpm turbo run build
```

Node 20+ required. `playwright-core` is the initial browser backend; binaries are installed on demand via `fhraqa browser install`.
