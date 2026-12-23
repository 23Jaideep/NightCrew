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

## AI tools used

| Tool | Used for |
| --- | --- |
| **Tirion** (Sonar) | Built this project, and runs headless overnight as the worker that writes each fix. |
| **Omega** (Future AGI), `@future-agi/omega-*` 1.9.0 | Agent framework: Scout and Gatekeeper agents, workflows, checkpoints, tool journal, memory. |
| **Ollama** with `qwen2.5-coder:7b` | Local, free model behind Scout and Gatekeeper on the real runs (`OMEGA_MODEL=ollama:qwen2.5-coder:7b`). |
| Omega's `offline` scripted model | Keyless stand-in for tests, the crash demo and one of the two 6-hour runs. |

No other AI tools were used.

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
| `npm run tick` (`nightshift tick`) | Starts `run` in the background unless tonight's process is alive. A process that died is restarted, and the restart resumes. Schedule it through `scripts/scheduler/tick.mjs` (see [Scheduling the night](#scheduling-the-night)), not on its own. |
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
3. Schedule a tick every 15 minutes across the night window: see [Scheduling the night](#scheduling-the-night).

The real adapters live in `src/integrations/real/` (being built; see [docs/YASH.md](docs/YASH.md)).
At startup the loader checks that every adapter method exists, so a missing one fails immediately
rather than in the middle of the night.

## Scheduling the night

The scheduler runs `scripts/scheduler/tick.mjs` every few minutes. Each tick:

1. changes to the repository folder, so the right `.env`, `state/` and `runs/` are used whatever
   folder the scheduler starts it in;
2. does nothing unless the current local time is inside the night window, from `--start` to
   `NIGHT_WINDOW_END` (from `.env`);
3. loads the settings and the integrations first, so a bad setting or a missing token is reported
   instead of lost;
4. runs `nightshift tick`, which starts tonight's `run` or, if that process died, restarts it so it
   resumes from disk.

Every tick writes one line to `scheduler.log` in `NIGHTSHIFT_RUNS_DIR` (`runs/` by default). Exit codes: `0` ticked, or nothing to do
(outside the window, or tonight's run is alive); `1` the settings, integrations or tick failed;
`2` bad arguments or an invalid window.

### 1. Generate the commands

```bash
node scripts/scheduler/install.mjs --start 22:00
```

This **installs nothing**. It prints the night window, the exact command each tick runs (this
machine's Node.js and this repository's path), where the tick log goes, and the commands to install,
check, run and remove the task. Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--start <HH:MM>` | `22:00` | Start of the night window. It ends at `NIGHT_WINDOW_END`. |
| `--every <minutes>` | `15` | Minutes between ticks: 5, 6, 10, 12, 15, 20, 30 or 60. |
| `--platform <windows\|cron>` | this machine's | Windows Task Scheduler or a crontab entry. |
| `--name <task name>` | `NightCrew tick` | The Windows task name. |

The window can cross midnight (22:00 to 07:00), but it can't be empty or contain 12:00, because a new
night id starts at noon. The script refuses such a window with exit code 2.

It also prints a `Note:` line when `NIGHTSHIFT_INTEGRATIONS` is still `fake`, or when `state/`,
`runs/` or the worktrees are inside OneDrive. OneDrive would sync every checkpoint and lock
heartbeat, so point `NIGHTSHIFT_STATE_DIR`, `NIGHTSHIFT_RUNS_DIR` and `TARGET_WORKTREES_DIR` at a
folder outside it before a real night.

### 2. Install the task (Windows)

Open PowerShell **as the user the nights should run as** and paste the five lines the script
printed, ending with `Register-ScheduledTask`. The task they create:

- starts daily at `--start` and repeats every `--every` minutes until `NIGHT_WINDOW_END`;
- runs a missed tick as soon as it can, if the computer was off or asleep at the scheduled time;
- keeps running on battery;
- skips a tick while the previous one is still running, and stops any tick after 10 minutes.
  `tick` only starts the night's run in the background, so it finishes in seconds.

It runs only while that user is logged on (Task Scheduler's default for `Register-ScheduledTask`).
For an unattended night, stay logged on and turn off sleep.

The task's repetition length is fixed when you register it. If you change `--start`, `--every` or
`NIGHT_WINDOW_END`, remove the task and register the new commands.

### 3. Check, run and remove it

With the default name:

```powershell
Get-ScheduledTaskInfo -TaskName 'NightCrew tick'               # last and next run, last result
Start-ScheduledTask -TaskName 'NightCrew tick'                 # run one tick now
Unregister-ScheduledTask -TaskName 'NightCrew tick' -Confirm:$false   # remove it
Get-Content runs/scheduler.log -Tail 20                        # what the ticks did
```

A tick run by hand outside the window only logs `scheduler.outside_window` and exits 0. To try a
tick during the day, start the window at noon and let the run stop when its queue is empty:
`node scripts/scheduler/tick.mjs --start 12:00 --exit-when-idle`, then `npm run status`.

### Linux and macOS (cron)

`node scripts/scheduler/install.mjs --start 22:00 --platform cron` prints a marker comment and a
crontab line. Add both with `crontab -e`, check them with `crontab -l`, and remove them by deleting
both lines with `crontab -e`. The crontab line fires in every hour the window touches, and the tick
drops the times outside the window. cron uses the system time zone.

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
