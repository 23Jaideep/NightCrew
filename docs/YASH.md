# Yash: start here

You own the **real integrations**: everything that talks to SonarQube Cloud, git, GitHub and Tirion.
Jai owns the Omega core that calls them. Read these first, in this order:

1. `docs/ARCHITECTURE.md`: what the system does overnight (about 10 minutes).
2. `docs/WORK_SPLIT.md`: which files are yours, which are Jai's, which are shared.
3. `src/contracts.mjs`: **the interface you implement**. Every method, its input and its output.
4. `src/integrations/fake/index.mjs`: a working implementation of the same interface with no network.
   Your real adapters must behave the same way; use it as the reference.

## Setup

- Node.js **22.18 or later** (the Omega 1.9.0 packages require it).
- `npm install`, then `npm run check` (lint + tests). Everything runs offline on the fakes.
- Never install anything from the `@omega` npm scope; the Omega packages are `@future-agi/omega-*`.
- On Windows PowerShell, if `npm` is blocked by the execution policy, call `npm.cmd`.

## What is already built (Jai's half)

| Area | Files | What it does |
| --- | --- | --- |
| Contract | `src/contracts.mjs` | The adapter interface, item branch name (`nightshift/<night>/<itemId>`), commit trailer (`Nightshift-Item: <itemId>/a<attempt>`), PR label `nightshift:gate-passed`. |
| Agents | `src/agents/scout.mjs`, `src/agents/gatekeeper.mjs` | Scout picks tonight's work items and writes Tirion's brief. Gatekeeper reviews Tirion's change and decides `approve` / `retry` / `reject` / `needs_human`. A deterministic rule overrides any `approve` while a check failed. |
| Offline model | `src/agents/offline-model.mjs`, `src/model.mjs` | `OMEGA_MODEL=offline` (default) needs no key. Any `vendor:model` (e.g. `openai:gpt-4o-mini`) uses a real model. |
| Workflows | `src/workflows/plan-workflow.mjs`, `item-workflow.mjs`, `runner.mjs` | Omega `defineWorkflow` graphs. Item workflow: `prepare_worktree → fix (Tirion) → verify → review (Gatekeeper) → verdict → publish (draft PR) → sonar_gate → finalize`. The runner checkpoints after every step and resumes from the last checkpoint after a crash. |
| Persistence | `src/ledger.mjs`, `src/checkpoint-store.mjs`, `src/lock.mjs`, `src/memory.mjs`, `src/fs-atomic.mjs` | Night ledger (items, attempts, outcomes), atomic checkpoint files, a per-night lock with heartbeat, cross-night memory in Omega's `FileMemoryStore`. |
| Logs | `src/run-log.mjs` | `runs/<night>/<process start>.log`, one timestamped line per step. |
| Night loop | `src/orchestrator.mjs` | Plans, works items, retries up to `MAX_TIRION_ATTEMPTS`, settles each item, re-scans Sonar, stops at `NIGHT_WINDOW_END`. |
| Loader + fakes | `src/integrations/index.mjs`, `src/integrations/fake/` | Loads fakes or `src/integrations/real/index.mjs`, and checks every adapter method exists. |
| In progress (Jai) | `src/report.mjs`, `src/cli.mjs`, `scripts/demo-crash.mjs`, tests, README, `.env.example` | Morning report, `nightshift run / tick / status / report`, the SIGKILL crash demo. |

Nothing of yours needs any of the in-progress files: you code against `src/contracts.mjs` only.

## Your responsibilities

### 1. `src/integrations/real/index.mjs`: the entry point

```js
export async function createRealIntegrations(config, env) {
  // config: the frozen object from src/config.mjs (loadConfig)
  // env:    process.env (secrets are read here, never stored in config)
  return { kind: "real", sonar, git, github, tirion, verifier };
}
```

Suggested layout: `sonar.mjs`, `git.mjs`, `github.mjs`, `tirion.mjs`, `verifier.mjs`, one factory
each. Let each factory take injectable `fetch` / `exec` functions so your tests run with no network
and no real repo.

The config fields you get (already parsed and validated by `src/config.mjs`):

| Field | Env variable | Default |
| --- | --- | --- |
| `config.target.repoDir` | `TARGET_REPO_DIR` | none (required for `real`) |
| `config.target.slug` | `TARGET_REPO_SLUG` (`owner/repo`) | none |
| `config.target.baseBranch` | `TARGET_BASE_BRANCH` | `main` |
| `config.target.worktreesDir` | `TARGET_WORKTREES_DIR` | `state/worktrees` |
| `config.sonar.organization` / `projectKey` / `hostUrl` | `SONAR_ORGANIZATION` / `SONAR_PROJECT_KEY` / `SONAR_HOST_URL` | hostUrl `https://sonarcloud.io` |
| `config.tirion.bin` / `timeoutSeconds` / `passEnv` | `TIRION_BIN` / `TIRION_TIMEOUT_SECONDS` / `TIRION_PASS_ENV` (comma list) | `tirion` / `1200` / `[]` |
| `config.maxDiffLines` | `MAX_DIFF_LINES` | `200` |
| secrets (read from `env`) | `SONAR_TOKEN`, `GITHUB_TOKEN` | none |

Fail fast in `createRealIntegrations` with a clear message when a required value is missing.

### 2. `sonar` adapter (SonarQube Cloud Web API)

- `listOpenIssues()` → `SonarIssue[]`: all open issues of the target project, every page. Starting
  point: `GET {hostUrl}/api/issues/search?organization=…&componentKeys={projectKey}&resolved=false&ps=500&p=N`
  with `Authorization: Bearer {SONAR_TOKEN}`. Map `component` (`projectKey:path/to/file.js`) to a
  repo-relative `file`. Confirm field names (`type`, `severity`, `line`) against the current API docs.
- `getPullRequestGate({ pullRequest })` → `GateResult`: starting point
  `GET {hostUrl}/api/qualitygates/project_status?projectKey=…&pullRequest={n}`. Return
  `status: "pending"` while the PR has not been analysed yet (no analysis / 404), `passed` for `OK`,
  `failed` for `ERROR`, plus the conditions and a link to the analysis. The core polls this.

### 3. `git` adapter (local git in `TARGET_REPO_DIR`)

All operations happen in an isolated **git worktree** per item, never in the main checkout.

- `prepareWorktree({ itemId, branch })` → `Worktree`. **Must be idempotent**: the core calls it again
  after a crash. Create the branch from `origin/{baseBranch}` if it doesn't exist; reuse the
  worktree if it does; discard uncommitted leftovers inside that worktree only (`reset --hard` +
  `clean -fd`). `baseSha` = the commit the branch started from (merge-base with the base branch).
- `findItemCommit({ path, trailer })` → `{ sha } | null`: newest commit on the branch whose message
  contains `Nightshift-Item: <trailer>`. This is how a re-run after a crash finds work already done.
- `diff({ path, baseSha })` → `DiffSummary` (`--numstat` for files/lines, patch cut to 20 000 chars).
- `push({ path, branch })`: plain push to `origin`. **Never force-push**, never push the base branch.
- `removeWorktree({ path })`: remove the worktree, keep the branch (a PR may point at it).

### 4. `github` adapter (REST, `GITHUB_TOKEN`, repo `TARGET_REPO_SLUG`)

- `findPullRequest({ branch })`: `GET /repos/{slug}/pulls?head={owner}:{branch}&state=all`, newest one or `null`.
- `openDraftPullRequest({ branch, title, body })`: `POST /repos/{slug}/pulls` with `draft: true`, base = `baseBranch`.
- `markReadyForReview({ number })`: REST can't do this; use the GraphQL mutation `markPullRequestReadyForReview`.
- `addLabels`, `comment`: `POST /repos/{slug}/issues/{n}/labels` and `/comments`.
- Return the `PullRequest` shape from the contract. **Never merge**: merging is the human approval.
- The token only needs `contents: write` and `pull-requests: write` on the target repo.

### 5. `tirion` adapter (Tirion as a supervised headless worker, cookbook recipe 52)

`runFix({ itemId, attempt, path, brief, findings, allowedFiles, trailer, transcriptFile })` → `FixResult`.

- Run Tirion headless in the worktree. Starting point (check `tirion help headless`):
  `tirion -C <path> --mode build --prompt - --format jsonl --output-schema @schemas/fix-result.json --result-file <file> --timeout <seconds> --prompt-permission-mode allow-and-record`,
  the prompt on stdin: the brief, the findings from the last attempt (empty on attempt 1), and
  "change only these files: …; do not commit; do not push".
- Run it through Omega's `SubagentSupervisor` + `CommandSubagentRunner` with
  `new LocalSandbox({ mode: "local", root: path, inheritEnv: false })`, so Tirion sees no secrets
  except the variables named in `TIRION_PASS_ENV` (its own provider keys). Use a
  `FileSubagentSessionStore` under `state/` and a fixed `supervisorId` so `sweepStaleSessions()`
  can clean up after a crash. All of these are exported by `@future-agi/omega-core` 1.9.0.
- Write Tirion's jsonl output to `transcriptFile` (the core puts it in `runs/<night>/tirion/`).
- **After** Tirion exits 0, the adapter commits the change itself (`git add -A` + commit whose
  message ends with `Nightshift-Item: <trailer>`) and returns `commitSha`. Commit everything Tirion
  changed: the verifier's scope check is what catches files outside the brief.
- Map exit/timeout/cancel to `status`, and put Tirion's own summary (from the result file) in `summary`.
- Own `schemas/fix-result.json` (e.g. `{ summary, filesChanged, confident }`).

### 6. `verifier` adapter

`verify({ path, baseSha, allowedFiles, maxDiffLines })` → `Verification`:

- **tests**: the target's test command in the worktree (`npm ci` once per worktree, then `npm test`), with a timeout.
- **lint**: `eslint-plugin-sonarjs` on the changed files only, so the result matches SonarQube's rules.
  Use the target's eslint config if it has one; otherwise a config you ship in `src/integrations/real/`.
- **scope**: every changed file is in `allowedFiles`; lines changed ≤ `maxDiffLines`; no test file deleted.
- `passed` is true only when all three pass. Must be safe to run twice on the same commit.

### 7. SonarQube Cloud and CI

- **This repo**: `sonar-project.properties` and `.github/workflows/sonar.yml` running
  `npm ci`, `npm run lint`, `npm run test:coverage` (writes `coverage/lcov.info`) and the SonarQube
  Cloud scan on `main` and PRs. Keep the `main` quality gate green: it's a submission requirement.
- **Target repo**: the team chose an existing repo of ours. Pick it with Jai, connect it to
  SonarQube Cloud with **pull-request analysis** (so `getPullRequestGate` has something to read),
  and write the steps in `docs/INTEGRATIONS.md`.

### 8. Scheduler scripts (`scripts/scheduler/`)

An install script for Windows Task Scheduler and a crontab line that run `npm run tick` every
15 minutes during the night window (cookbook recipe 41). Jai provides `nightshift tick`: it does
nothing if tonight's process is alive and restarts it (which resumes) if it died. Don't install the
task from a script automatically; document the command for us to run.

### 9. Tests (`test/integrations/real/`)

`node --test`, no network, no real repo: inject `fetch` and `exec` fakes and assert the requests and
the mapping to the contract shapes. Cover the idempotency cases (existing branch, existing trailer
commit, existing PR). For one end-to-end check, a throwaway local git repo in a temp dir is fine.

## Definition of done for your half

- `NIGHTSHIFT_INTEGRATIONS=real npm start` loads your adapters (the startup check passes).
- One real item goes all the way: Sonar issue → Tirion commit → verify → draft PR → gate → ready + label.
- `npm run check` is green and this repo's SonarQube Cloud gate passes on `main`.

## Order that unblocks the most

1. `sonar.listOpenIssues` + `git` (worktrees): Jai can then run real planning nights.
2. `tirion.runFix` + `verifier`.
3. `github` + `sonar.getPullRequestGate`.
4. CI/Sonar for this repo (any time; it only depends on the npm scripts).
5. Scheduler scripts and `docs/INTEGRATIONS.md`.
