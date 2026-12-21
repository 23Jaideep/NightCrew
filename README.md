# Night Shift Sonar Fixer

Team **prompt pirates** · WeMakeDevs × Sonar × Future AGI Night Shift Hackathon (Dec 17–23, 2026)

Overnight, a team of Omega agents works through a repository's open SonarQube Cloud issues:

1. **Scout** (Omega agent) picks small, safe work items (one rule in one file) and writes a brief for each.
2. **Tirion** (run headless as a supervised worker) fixes the item on its own branch.
3. **Gatekeeper** (Omega agent) reviews the diff together with tests, Sonar lint and a scope check. It can send findings back to Tirion (up to 3 attempts), reject the change, or hand it to a human.
4. An approved change becomes a **draft PR**. Only when the **SonarQube Cloud quality gate** passes is it marked ready for review and labelled `nightshift:gate-passed`. Nothing is ever merged automatically: merging is the human approval.

Every step is checkpointed to disk. A killed process restarts from its last saved step, and every
step is logged with a timestamp in `runs/`. In the morning, `runs/<night>/morning-report.md` lists
the PRs waiting for approval, failures, items needing a human decision and the evidence that the run was reliable.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · who builds what: [docs/WORK_SPLIT.md](docs/WORK_SPLIT.md) · real integrations: [docs/YASH.md](docs/YASH.md).

## Setup

Requirements: **Node.js 22.18 or later** (the Omega 1.9.0 packages require it) and git.

```bash
npm install
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
npm run check             # lint (eslint + eslint-plugin-sonarjs) and tests
```

The Omega packages are `@future-agi/omega-core`, `@future-agi/omega-sdk` and
`@future-agi/omega-memory`, pinned to 1.9.0. Never install anything from the `@omega` npm scope.

On Windows PowerShell, if `npm` is blocked by the execution policy, use `npm.cmd` instead.

## Try it offline (no keys, no network)

The defaults (`OMEGA_MODEL=offline`, `NIGHTSHIFT_INTEGRATIONS=fake`) use a deterministic model and
simulated Sonar/git/GitHub/Tirion adapters whose state is kept on disk.

```bash
npm start -- --exit-when-idle    # work one night, stop when the queue is empty
npm run status                   # tonight's progress
npm run report                   # rewrite and print the morning report's path
```

The fake issues are set up to cover every outcome: two items that pass first time, one that passes
after Gatekeeper sends it back, one that passes after the SonarQube gate fails once, one Tirion can
never fix, and one security issue that goes straight to a human.

## Pull-the-plug demo

```bash
npm run demo:crash               # writes to ./state-demo (git-ignored)
```

It starts a night, kills the process with **SIGKILL** while Tirion is mid-fix, starts it again, and
prints what was on disk at the crash, the `night.resumed` and `workflow.resuming` log lines, and
the proof that only the Tirion call that was in flight ran twice. `test/core/crash.test.mjs` asserts
the same run.

You can also pull the plug by hand: `npm start`, kill it any way you like (`Ctrl+C` twice,
`taskkill /F`, `kill -9`, power off), then `npm start` again.

## Commands

| Command | What it does |
| --- | --- |
| `npm start` (`nightshift run`) | Works tonight's night until `NIGHT_WINDOW_END`, resuming from disk if it was interrupted. Options: `--night <id>`, `--hours <n>`, `--exit-when-idle`, `--quiet`. `Ctrl+C` stops cleanly after the current step; pressing it again exits at once. |
| `npm run tick` (`nightshift tick`) | For a scheduler every 15 minutes: starts `run` in the background unless tonight's process is alive. A process that died is restarted, and the restart resumes. |
| `npm run status` | Tonight's summary and every item's status. |
| `npm run report` | Rewrites `runs/<night>/morning-report.md` and `.json`. |
| `npm run demo:crash` | The pull-the-plug demo above. |
| `npm run check` | `npm run lint` + `npm test`. `npm run test:coverage` also writes `coverage/lcov.info` for SonarQube Cloud. |

A night runs from noon to noon: everything between 12:00 one day and 12:00 the next is night
`YYYY-MM-DD`, named for the evening it starts on. A scheduler tick at 23:00 and one at 03:00
therefore belong to the same night, and the second resumes the first rather than starting a new one.

## Running for real

1. Pick the target repository (an existing JS/TS repo with tests) and connect it to SonarQube
   Cloud with pull-request analysis enabled.
2. Fill in `.env`: `NIGHTSHIFT_INTEGRATIONS=real`, `TARGET_REPO_DIR`, `TARGET_REPO_SLUG`,
   `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN`, `GITHUB_TOKEN` (`contents:write` and
   `pull-requests:write` on the target only), `TIRION_BIN`, `TIRION_PASS_ENV`, and a real
   `OMEGA_MODEL` such as `openai:gpt-4o-mini` with that vendor's key.
3. Schedule `npm run tick` every 15 minutes across the night window (scripts in `scripts/scheduler/`).

The real adapters live in `src/integrations/real/` (being built; see [docs/YASH.md](docs/YASH.md)).
At startup the loader checks that every adapter method exists, so a missing one fails immediately
rather than in the middle of the night.

## Where things are saved

| Path | What |
| --- | --- |
| `state/nights/<night>/ledger.json` | Work items, attempts, outcomes, plan rounds and process starts. A restart never redoes a finished item. |
| `state/nights/<night>/checkpoints/<key>.json` | The latest Omega workflow checkpoint, written atomically after every step. |
| `state/nights/<night>/tool-journal.jsonl` | Omega's tool journal: a tool step that finished before a crash is replayed, not run again. |
| `state/nights/<night>/nightshift.lock` | PID and heartbeat, so two ticks never work on the same night at once. |
| `state/memory.json` | Memory across nights (Omega memory records): issues that keep failing are not planned again. |
| `runs/<night>/<process start>.log` | One timestamped line per step. Each process start gets its own file, so a crash shows as two files. |
| `runs/<night>/tirion/<item>-a<n>.jsonl` | Tirion's transcript for each attempt. |
| `runs/<night>/morning-report.md` / `.json` | The morning report, updated after every item. |

`state/` and `runs/` are git-ignored. Commit a night's logs as evidence on purpose with
`git add -f runs/<night>`.

## Project layout

```text
src/agents/          Scout, Gatekeeper, the offline model
src/workflows/       Omega workflows (plan, work item) and the checkpointing runner
src/integrations/    contract loader, fake adapters, real adapters (Yash)
src/orchestrator.mjs the night loop
src/contracts.mjs    the interface between the core and the integrations
scripts/             demo-crash.mjs, scheduler scripts
test/core/           unit, whole-night, drain/resume and SIGKILL crash tests
docs/                architecture, work split, Yash's guide
```
