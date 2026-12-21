# Night Shift Sonar Fixer — architecture and execution plan

Team **prompt pirates** · WeMakeDevs × Sonar × Future AGI Night Shift Hackathon (Dec 17–23, 2026)

Status: **approved; being built in two halves** (see `docs/WORK_SPLIT.md`). Jai builds the Omega core
against fake integrations; Yash builds the real integrations (`docs/YASH.md`).

## 1. The project in one paragraph

Every night a team of Omega agents works through a target repository's open SonarQube Cloud
issues. A **Scout** agent picks small, safe batches of issues and writes a precise brief for each.
**Tirion**, run headless as a supervised worker (cookbook recipe 52), makes the fix on its own branch.
A **Gatekeeper** agent checks the result: tests, a local Sonar lint, a diff-scope check and then
the SonarQube Cloud quality gate on a draft pull request. It either sends the work back to Tirion with
the findings or approves it as ready for human review. Every step is checkpointed to disk (recipe 39),
each night is one idempotent epoch (recipe 41), and in the morning the team finds a report listing
PRs that passed the gate and are waiting for approval, failures with their reasons, and what is left.

Why this project:

- It is the "strongest integration" path from the brief, step for step: Omega identifies the issue,
  hands it to Tirion, SonarQube checks the change, and only gate-passing changes become PRs.
- It is a real, repetitive developer chore: burning down a Sonar backlog.
- The results can be verified: each PR links its Sonar issue keys, test run and quality-gate status.
- The scope is achievable in the time left: one target repo, one language (JS/TS), small issues only.

Alternatives considered and set aside: a flaky-test hunter (hard to verify by morning) and a
dependency-upgrade bot (Dependabot already does it; weaker Sonar story).

## 2. Repositories

| Repo | Purpose | Sonar |
| --- | --- | --- |
| `nightshift-agent` (this one) | The Omega agent team. Built with Tirion. | Its `main` must pass the SonarQube Cloud gate. |
| Target repo (an existing repo of ours, to be named) | The codebase the agents fix overnight: JS/TS with tests and open Sonar issues. | Analysed on `main` and on every PR (PR analysis must be on). |

Keeping the target separate means its issues never affect this repo's own quality gate. The target
is chosen through config (`TARGET_REPO_DIR`, `TARGET_REPO_SLUG`, `SONAR_PROJECT_KEY`).

## 3. Components

```text
            ┌──────────── night epoch (recipe 41) ─────────────┐
 Scheduler  │  night-20261222: ledger of work items + lock     │
 (Task      │                                                  │
 Scheduler/ │  ┌── item workflow (recipe 39, one per item) ──┐ │
 cron tick) │  │ input → prepare_worktree → brief (Scout)    │ │
     │      │  │   → run_tirion (worker, recipe 52)          │ │
     ▼      │  │   → verify_local → review (Gatekeeper) ─┐   │ │
  nightshift│  │        ▲  retry ≤ 2 with findings ─────┘    │ │
  run       │  │   → open_draft_pr → sonar_gate → finalize   │ │
            │  └─────────────────────────────────────────────┘ │
            └──────────────────────────────────────────────────┘
                  │ checkpoints, tool journal, memory, ledger → state/
                  │ timestamped step log, Tirion transcripts   → runs/
                  └ morning report                             → runs/<night>/morning-report.md
```

### Agents (Omega `agent()` from `@future-agi/omega-sdk`)

| Agent | Responsibility | Tools it may call | Never does |
| --- | --- | --- | --- |
| **Scout** | Reads open issues, filters out unsafe ones (security hotspots, issues in excluded paths, rules failed on earlier nights), groups them into work items (one rule × one file, ≤ 5 issues), ranks them, and writes the Tirion brief for each item. | `list_sonar_issues`, `read_file_excerpt`, `recall_history` | Edits code, opens PRs |
| **Gatekeeper** | Reviews Tirion's diff against the brief and the verification evidence. Decides `approve` / `retry` (with concrete findings for Tirion) / `reject` / `needs_human`. | `read_diff`, `read_verification` | Edits code, merges |
| **Tirion** (worker, not an Omega agent) | Implements the fix in an isolated git worktree and returns a structured result (`--output-schema`). | Its own tools, inside the worktree | Pushes, opens PRs, touches `main` |

The hand-offs are workflow edges: Scout's brief is Tirion's input; Tirion's result and the verify
evidence are the Gatekeeper's input; a `retry` verdict loops back to `run_tirion` with the findings,
at most 2 times. The deterministic steps (git, tests, Sonar API calls, PRs) are **tool steps**, not
model calls, so they are cheap, testable and replayable.

### Durable state (all under `state/`, per night)

| File | Written by | Purpose |
| --- | --- | --- |
| `nights/<night>/ledger.json` | night loop | Work items and their status: `queued → in_progress → gate_pending → passed / failed / needs_human / skipped`. A restart resumes the first unfinished item and never redoes a finished one. |
| `checkpoints/<itemId>.json` | `AgentWorkflowRunner` `onCheckpoint` | The latest checkpoint of the item's workflow, written atomically (temp file + rename) after every superstep. A restart resumes it with `runner.resume(...)`. |
| `tool-journal.jsonl` | `FileOmegaDurableTaskJournalStore` | Omega's tool journal: a tool step that succeeded before a crash is replayed from the journal, not run again. |
| `subagent-sessions.json` | `FileSubagentSessionStore` | Tirion worker sessions; `sweepStaleSessions()` with a fixed `supervisorId` marks a worker orphaned by a crash. |
| `memory.json` | `FileMemoryStore` (`@future-agi/omega-memory`) | Long-term memory across nights: outcome per Sonar issue key and rule, so Scout skips issues that failed twice and learns which rules Tirion handles well. |
| `nightshift.lock` | night loop | PID + heartbeat, so two scheduler ticks never run the same night twice. |

### Logs (`runs/`)

- `runs/<start time>_<night>.log`: one line per event, `<ISO time> <event> <JSON>`, written
  synchronously: every workflow event (step started/finished/failed/retrying, checkpoint saved),
  every tool step's input/outcome, every Tirion session start/finish, resume and crash detection.
  Each process start opens a new file, so a crash-and-resume shows up as two files for one night.
- `runs/<night>/tirion/<itemId>-<attempt>.jsonl`: Tirion's own `--format jsonl` transcript.
- `runs/<night>/morning-report.md` (+ `.json`): see section 6.

## 4. Execution workflow for one work item

| # | Step | Kind | Idempotency / crash behaviour |
| --- | --- | --- | --- |
| 1 | `prepare_worktree` | tool | Branch `nightshift/<night>/<itemId>` from the target's `main`. If the branch already exists, reuse it; if it has uncommitted leftovers from a killed run, reset it to its last commit. |
| 2 | `brief` | agent: Scout | Output saved in the checkpoint, so it is never regenerated after a crash. |
| 3 | `run_tirion` | tool → `SubagentSupervisor` | `tirion -C <worktree> --mode build --prompt - --format jsonl --result-file … --output-schema @schemas/fix-result.json --timeout 1200 --prompt-permission-mode allow-and-record`, run in `LocalSandbox({ inheritEnv: false })` with only Tirion's provider variables passed through. If the branch already has a commit with this item's trailer (`Nightshift-Item: <id>`), the step returns that commit instead of re-running Tirion. |
| 4 | `verify_local` | tool | Runs the target's tests and `eslint` with `eslint-plugin-sonarjs` on the changed files, and checks scope: only files named in the brief, diff ≤ 200 lines, no test deletions. Pure function of the commit, so it is safe to re-run. |
| 5 | `review` | agent: Gatekeeper | `retry` loops to step 3 with findings (max 2 loops, Omega loop edges); `reject` / `needs_human` jump to `finalize`. |
| 6 | `open_draft_pr` | tool | Push the branch; open a **draft** PR only if none exists for that head branch (lookup first). |
| 7 | `sonar_gate` | tool, retried with backoff | Polls SonarQube Cloud for the PR's quality-gate status until it is computed (bounded, e.g. 15 min). Failed gate → findings go back to step 3 if loops remain, else `failed`. |
| 8 | `finalize` | tool | Gate passed: mark the PR ready for review and label it `nightshift:gate-passed`. **Never merge**: merging is the human approval. Writes the outcome to the ledger and to memory. |

## 5. The 6-hour night and crash recovery

- **Long run**: `nightshift run --until 07:00` processes items one at a time until the queue is
  empty, the deadline or a budget is reached (max items per night, max Tirion attempts, max wall time
  per item). When the queue empties it re-scans Sonar (fixes merged by humans change the backlog)
  and idles between scans, so it stays alive for the whole night window.
- **Supervision**: a scheduler tick every 15 minutes (Windows Task Scheduler or cron, recipe 41)
  runs `nightshift tick`: if the lock's heartbeat is stale, the previous process died, so it starts
  `run` again, which resumes. A night is one epoch, `night-YYYYMMDD`, so a repeated tick never starts
  a second night.
- **Pull-the-plug recovery**: kill the process at any point (`taskkill /F`, `kill -9`, power off).
  On restart:
  1. the ledger names the item in progress;
  2. its saved checkpoint is resumed: finished steps are not run again;
  3. the step that was in flight re-runs, guarded by its idempotency key (existing branch,
     existing commit trailer, existing PR);
  4. the orphaned Tirion session is swept to `failed` and the log records `resumed`.
- **Demo script** `npm run demo:crash`: starts a night against the target, waits until Tirion is
  mid-fix, kills the process with SIGKILL, restarts it, and prints the before/after checkpoint and
  log lines, mirroring the cookbook 39 test.

## 6. Morning report (`runs/<night>/morning-report.md`)

1. **Summary**: run window, items attempted, PRs passed / failed / needs human, crashes recovered.
2. **Pending human approvals**: each gate-passed PR with link, Sonar issues fixed, diff size,
   tests run, gate status.
3. **Needs human decision**: rejected or out-of-scope items, with the Gatekeeper's reason.
4. **Failures**: item, last step reached, error, attempts, Tirion transcript path.
5. **Not reached / skipped**: remaining queue and why (deadline, budget, filtered by Scout).
6. **Reliability evidence**: process starts, resumes, checkpoints written, log file names.

## 7. Quality: keeping this repo's own SonarQube Cloud gate green

- `sonar-project.properties` + a GitHub Actions workflow running the SonarQube Cloud scan on `main` and PRs.
- `eslint` with `eslint-plugin-sonarjs` locally (same rule family), run in `npm run lint` and CI.
- `node --test` with `--experimental-test-coverage --test-reporter=lcov`, so the default "Sonar way"
  gate's coverage-on-new-code condition (80%) can pass. Every module gets tests that use Omega's
  scripted models (`@future-agi/omega-core/testing`), so CI needs no API key.
- No secrets in the repo: `.env` is git-ignored, `.env.example` documents every variable.

## 8. Configuration (`.env.example`, to be written)

`OMEGA_MODEL` (`vendor:model`, or `echo` offline) and the vendor key; `TARGET_REPO_DIR`,
`TARGET_REPO_SLUG`; `GITHUB_TOKEN` (push + PR on the target only); `SONAR_TOKEN`,
`SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`; `TIRION_BIN`, `TIRION_TIMEOUT_SECONDS`, the Tirion provider
variables to pass through; `NIGHT_WINDOW_END`, `MAX_ITEMS_PER_NIGHT`, `MAX_TIRION_ATTEMPTS`.

## 9. Build order (each milestone ends green: tests + lint)

1. Night ledger, lock, run log, checkpoint store, model/memory wiring (partly done).
2. Item workflow with scripted Scout/Gatekeeper and a **fake Tirion** CLI (as recipe 52 uses
   `reviewer-cli.mjs`); crash test with SIGKILL as in recipe 39.
3. Real integrations: git worktrees, Tirion headless worker, SonarQube Cloud API, GitHub PRs.
4. Night loop, scheduler tick, morning report, `demo:crash`.
5. Target repo connected to SonarQube Cloud; README; first real overnight run (≥ 6 h) with logs kept as evidence.

## 10. Risks and open points

- **Node 22.18+ required**: the Omega 1.9.0 packages declare `node >=22.18.0`; this machine has
  22.17.1. The imports work, but install warns. Upgrade before the real run.
- **SonarQube Cloud PR analysis** needs the target repo connected to SonarQube Cloud with PR decoration
  (GitHub Action). The exact Web API calls (issue search, PR quality-gate status) are to be confirmed
  against SonarQube Cloud's API docs during milestone 3.
- **Omega CLI not used**: recipes 41 and 52 drive the `omega` CLI, which is not among the required
  packages. We use the same library classes from `@future-agi/omega-core` directly
  (`SubagentSupervisor`, `CommandSubagentRunner`, `FileSubagentSessionStore`, `LocalSandbox`,
  `runDueOmegaDurableTaskSchedules`), all confirmed present in 1.9.0.
- **Tirion cost and approvals overnight**: each run is bounded by `--timeout`; `allow-and-record`
  records every permission decision in its transcript for the morning report.

## Already in the repo

`package.json` (the three `@future-agi/omega-*` packages, pinned to 1.9.0), `src/config.mjs`,
`src/fs-atomic.mjs`, `src/checkpoint-store.mjs`, `src/run-log.mjs`, `src/model.mjs`. They fit
milestone 1 and will be revised and covered by tests then.
