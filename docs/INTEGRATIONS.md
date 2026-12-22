# Integrations: how NightCrew talks to SonarQube Cloud, git, GitHub and Tirion

This guide is for a developer new to NightCrew (`nightshift-agent`). It explains what each external
integration does, how it is configured, and what it does when something goes wrong. Everything here
is taken from the code in this repository; where behaviour has not been checked against the real
service, the text says so.

> **Verification status (read this first)**
>
> - Every real adapter in `src/integrations/real/` is **implemented and covered by offline tests**
>   (`test/integrations/real/`): HTTP calls go to an injected fake `fetch`, git runs against throwaway
>   local repositories, and Tirion is replaced by `test/integrations/real/fake-tirion.mjs`.
> - **None of them has been run against the real SonarQube Cloud, GitHub or Tirion yet.** The
>   repository holds no evidence of a real end-to-end run (no committed `runs/<night>` logs).
> - The CI workflow `.github/workflows/sonar.yml` runs on GitHub Actions. Runs #1–#4 failed before the
>   SonarQube Cloud configuration landed; runs **#5–#8 succeeded** (PR #4, its merge into `main`, PR #5
>   and its merge). On 2026-12-22 the quality gate of `main` (analysis of commit `3021a5f`) was **OK**.
>   This is CI for NightCrew itself, not a run of the adapters. Check the repository's Actions tab and
>   the SonarQube Cloud dashboard for the current state.
> - SonarQube Cloud reports **9 open HIGH-impact vulnerabilities** on `main`; see
>   [section K](#k-open-security-issues-in-sonarqube-cloud).

Contents: [A. Architecture](#a-architecture-overview) · [B. SonarQube Cloud](#b-sonarqube-cloud-integration) ·
[C. Git](#c-git-integration) · [D. GitHub](#d-github-integration) · [E. Tirion](#e-tirion-integration) ·
[F. Verifier](#f-verifier-integration) · [G. Configuration](#g-configuration-and-environment-variables) ·
[H. Local setup](#h-local-setup-and-execution) · [I. CI](#i-ci-and-the-sonarqube-cloud-workflow) ·
[J. Scheduler](#j-scheduler-integration) · [K. Open security issues](#k-open-security-issues-in-sonarqube-cloud) ·
[Known gaps](#known-gaps-and-unverified-behaviour)

## A. Architecture overview

The **core** (Omega agents, workflows, checkpoints, the night loop) never talks to an external system
directly. It calls five **adapters** through one `integrations` object. Their method names and return
shapes are the contract in `src/contracts.mjs`:

| Adapter | Methods | Talks to |
| --- | --- | --- |
| `sonar` | `listOpenIssues`, `getPullRequestGate` | SonarQube Cloud Web API |
| `git` | `prepareWorktree`, `findItemCommit`, `diff`, `push`, `removeWorktree` | local `git` in the target checkout |
| `github` | `findPullRequest`, `openDraftPullRequest`, `markReadyForReview`, `addLabels`, `comment` | GitHub REST and GraphQL |
| `tirion` | `runFix` | the `tirion` CLI, run headless |
| `verifier` | `verify` | the target's `npm` tests and ESLint |

`src/integrations/index.mjs` (`loadIntegrations`) picks the implementation from
`NIGHTSHIFT_INTEGRATIONS`:

- **`fake`** (default): `src/integrations/fake/index.mjs`. No network, no git, no Tirion. Its "world"
  (branches, commits, PRs, gate checks) is a JSON file, `<NIGHTSHIFT_FAKE_DIR>/world.json`, so it
  survives a killed process like a real repository would. The issues come from
  `src/integrations/fake/issues.json`, whose `fake` hints script every outcome (a lint retry, a gate
  retry, an issue Tirion can never fix, a security issue for a human). The tests and `npm run demo:crash`
  use it.
- **`real`**: `src/integrations/real/index.mjs` (`createRealIntegrations(config, env)`). It checks every
  setting first, builds the five adapters and wires them together.

Either way, `assertIntegrations` (in `src/contracts.mjs`) checks at startup that every adapter method
exists, so a missing method fails immediately rather than in the middle of the night.

```mermaid
flowchart LR
  CLI["src/cli.mjs<br/>run, tick, status, report"] --> Night["NightShift<br/>src/orchestrator.mjs"]
  Sched["scripts/scheduler/tick.mjs"] --> CLI
  Night --> WF["Omega workflows<br/>src/workflows/"]
  WF --> Loader["loadIntegrations<br/>src/integrations/index.mjs"]
  Loader -->|"NIGHTSHIFT_INTEGRATIONS=fake"| Fake["fake adapters<br/>world.json"]
  Loader -->|"NIGHTSHIFT_INTEGRATIONS=real"| Real["createRealIntegrations<br/>src/integrations/real/index.mjs"]
  Real --> Sonar["sonar.mjs"] --> SQC[("SonarQube Cloud")]
  Real --> Git["git.mjs"] --> Repo[("target checkout<br/>and its origin")]
  Real --> GH["github.mjs"] --> GHAPI[("GitHub API")]
  Real --> Tir["tirion.mjs"] --> TirCLI[("tirion CLI")]
  Real --> Ver["verifier.mjs"] --> Tests[("npm test and ESLint<br/>in the worktree")]
  Sonar -.->|"asks for the PR head commit"| GH
```

### Where each adapter is used in one work item

The item workflow (`src/workflows/item-workflow.mjs`) runs these steps. Each step's result is
checkpointed, so a restart after a crash resumes at the step that was in flight.

| Step | Adapter calls | Notes |
| --- | --- | --- |
| `prepare_worktree` | `git.prepareWorktree` | Branch `nightshift/<night>/<itemId>`. Up to 3 attempts (2 s backoff, doubling). |
| `fix` | `git.findItemCommit`, then `tirion.runFix` | If a commit with this attempt's trailer already exists (a crash after Tirion committed), it is reused and Tirion does not run again. |
| `verify` | `verifier.verify`, `git.diff` | Builds Gatekeeper's review packet. |
| `review`, `verdict` | none (Gatekeeper agent) | A deterministic rule turns any `approve` into `retry` while a check failed. |
| `publish` | `git.push`, `github.findPullRequest`, `github.openDraftPullRequest` | Only after `approve`. An open PR for the branch is reused. Up to 3 attempts. |
| `sonar_gate` | `sonar.getPullRequestGate`, polled | Every `SONAR_GATE_POLL_SECONDS` until `SONAR_GATE_TIMEOUT_MINUTES`. Up to 3 attempts. |
| `finalize` | `github.markReadyForReview`, `github.addLabels`, `github.comment` | Only when the gate passed. Label `nightshift:gate-passed`. Up to 3 attempts. |
| after the item settles | `git.removeWorktree` | The branch and its PR stay. |

The night loop (`src/orchestrator.mjs`) decides what happens next: another attempt (up to
`MAX_TIRION_ATTEMPTS`), `passed`, `failed`, `rejected` or `needs_human`. A gate that never reports within
the timeout sends the item to `needs_human`, and its PR stays a draft. **Nothing is ever merged.**

## B. SonarQube Cloud integration

File: `src/integrations/real/sonar.mjs` · tests: `test/integrations/real/sonar.test.mjs`

**Purpose.** Two jobs: list the target project's open issues (what the night works on), and read a
pull request's quality gate (whether a fix may be marked ready for review).

**Two different SonarQube projects.** Do not mix them up:

- **This repository** (`nightshift-agent`), analysed by CI. Its keys live in `sonar-project.properties`
  (`sonar.organization=23jaideep`, `sonar.projectKey=23Jaideep_NightCrew`). See [section I](#i-ci-and-the-sonarqube-cloud-workflow).
  **This is currently the only SonarQube Cloud project connected.**
- The **target project**, the code the agents fix overnight. The adapter reads it through
  `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY` and `SONAR_TOKEN` in `.env`. **No target repository has been
  selected or connected yet.**

NightCrew is not a useful target for itself: on 2026-12-22 all of its open issues were
`VULNERABILITY`-type security issues ([section K](#k-open-security-issues-in-sonarqube-cloud)), and the
planner (`src/planner.mjs`) hands those to a human instead of Tirion, so a night would have nothing to fix.
A separate JS/TS repository with tests and open code smells still needs to be chosen, connected to
SonarQube Cloud with pull-request analysis, and set in `.env`.

**Authentication.** Every request sends `Authorization: Bearer <SONAR_TOKEN>`. The token is only
ever used in that header: results and error messages never contain it (a test checks this). Errors
name the HTTP status, plus a hint for 401 ("check SONAR_TOKEN") and 403 ("SONAR_TOKEN has no access
to this project").

**Listing issues: `listOpenIssues()`**

- Calls `GET {SONAR_HOST_URL}/api/issues/search?organization=…&componentKeys={projectKey}&resolved=false&ps=500&p=N`.
- Reads page after page until the reported total is reached or a page is empty, and never past
  SonarQube Cloud's 10 000-result limit for one search (20 pages).
- Maps each issue to the contract's `SonarIssue`:
  - `file`: the repository-relative path, from `components[].path` or from `component` with the
    `projectKey:` prefix removed, always with `/`. Project-level issues with no file are skipped.
  - `type`: the classic `BUG` / `VULNERABILITY` / `CODE_SMELL` / `SECURITY_HOTSPOT`. The newer
    software-quality names are mapped (`RELIABILITY` to `BUG`, `SECURITY` to `VULNERABILITY`,
    `MAINTAINABILITY` to `CODE_SMELL`). **Any issue with a security impact becomes `VULNERABILITY`**,
    which the planner always hands to a human, never to Tirion.
  - `severity`: the classic value, or derived from `impacts[]` (`HIGH` to `CRITICAL`, `MEDIUM` to
    `MAJOR`, `LOW` to `MINOR`), defaulting to `MAJOR`.

**Reading the gate: `getPullRequestGate({ pullRequest })`**

1. **Stale-gate check.** After a retry pushes a new commit, SonarQube Cloud keeps showing the
   *previous* commit's gate until the new analysis finishes. To avoid judging the new commit by the old
   result, the adapter asks the GitHub adapter for the PR's head commit (`github.headSha`, wired in
   `real/index.mjs`) and compares it with the commit SonarQube analysed
   (`GET /api/project_pull_requests/list?project={projectKey}`, field `commit.sha`, compared without
   regard to case). Until they match, the result is `pending`, with `analysedRevision` and
   `expectedRevision` in the result for the logs.
2. **Gate status.** `GET /api/qualitygates/project_status?projectKey={projectKey}&pullRequest={n}`:

   | SonarQube answer | Result |
   | --- | --- |
   | `OK` | `passed` |
   | `ERROR` | `failed`, with the conditions (`metric`, `status`, `actual`, `threshold`) |
   | `NONE`, no status, or HTTP 404 (not analysed yet) | `pending` |

   Every result carries `url`: `{SONAR_HOST_URL}/dashboard?id={projectKey}&pullRequest={n}`.

The core polls `pending` results. A failed gate's `ERROR` conditions become findings for Tirion's next
attempt, as in "SonarQube quality gate: new_coverage is 72.0 (threshold 80)."

**Setup the target project needs** (not verified from this repository):

- It is connected to SonarQube Cloud with **pull-request analysis**, so `project_status` has
  something to read for each PR.
- Its own CI analyses every pull request. NightCrew does not run the target's Sonar scan.
- A token that can browse the project, in `SONAR_TOKEN`.

> **What has and has not been checked:** the field names were taken from SonarQube Cloud's published
> example responses (`https://sonarcloud.io/api/webservices/response_example?controller=…`). On
> 2026-12-22, read-only public calls to NightCrew's own project returned the same fields the adapter
> reads (`pullRequests[].commit.sha`, `projectStatus.status`, `conditions[].metricKey`/`actualValue`/
> `errorThreshold`, `issues[].impacts`). The adapter itself has **not** been run against SonarQube Cloud.
>
> The stale-gate check depends on SonarQube recording the PR's **head** commit. NightCrew's own PR
> analyses did: PR #4 was recorded at `62a9ac0` and PR #5 at `f3727aa`, the head commits of those PRs,
> with the workflow in `.github/workflows/sonar.yml` (default `actions/checkout` ref). A target
> repository using the same workflow should behave the same way, but this is unverified until the
> first real target PR. If a target's analysis records GitHub's temporary *merge* commit instead,
> `commit.sha` never equals the head and every gate stays `pending` until the timeout; then have the
> target's workflow check out `${{ github.event.pull_request.head.sha }}`.

## C. Git integration

File: `src/integrations/real/git.mjs` · tests: `test/integrations/real/git.test.mjs`

**How NightCrew uses git.** Every work item gets its own branch and its own **git worktree** (a
separate checkout folder) under `TARGET_WORKTREES_DIR`, so the main checkout at `TARGET_REPO_DIR` is
never edited. Git is run as the `git` program found on `PATH`, with `GIT_TERMINAL_PROMPT=0` so a
missing credential fails at once instead of waiting all night for a password.

**Repository and branch detection.** There is no automatic detection:

- The repository is `TARGET_REPO_DIR`. At startup, `real/index.mjs` checks that it contains `.git`.
- The base branch is `TARGET_BASE_BRANCH` (default `main`) on the remote `origin`.
- Item branches are named by the core: `nightshift/<night id>/<item id>`, for example
  `nightshift/2026-12-21/item-3f2a9c01be`.

**Operations**

| Method | What it does |
| --- | --- |
| `prepareWorktree({ itemId, branch })` | If the branch already has a worktree, reuses it and throws away uncommitted leftovers (`reset --hard` + `clean -fd`, inside that worktree only). If the branch exists without a worktree, checks it out again. Otherwise fetches `origin/<base>` and creates the branch from it. A half-made folder left by a crash is removed first. Returns `path`, `branch`, `baseSha` (the merge-base with `origin/<base>`, so it stays right after `main` moves on) and `headSha`. Refuses the base branch and unsafe item ids or branch names. |
| `findItemCommit({ path, trailer })` | The newest commit on the branch, and not on `origin/<base>`, whose `Nightshift-Item` trailer is exactly `trailer` (`item-1/a1` does not match `item-1/a10`, and a mention in the message body does not count). Returns `{ sha }` or `null`. |
| `diff({ path, baseSha })` | Per-file added and deleted lines (`git diff --numstat -z --no-renames`), their total, and the patch cut to 20 000 characters. |
| `push({ path, branch })` | `git push --quiet origin refs/heads/<branch>:refs/heads/<branch>`: no `+`, no `--force`. Refuses the base branch and a worktree that is on a different branch. If someone else moved the remote branch, the push fails instead of overwriting their work. |
| `removeWorktree({ path })` | `git worktree remove --force` on the item's worktree; the branch stays, because a PR may point at it. Never removes the main checkout. Returns `{ removed: false }` for a path that is not a worktree. |

**The commit trailer.** Every fix commit ends with `Nightshift-Item: <itemId>/a<attempt>` (written by
the Tirion adapter, read by `findItemCommit`). This is how a restarted night finds work an interrupted
run already finished.

**Push authentication.** `GITHUB_TOKEN` is handed to git through environment variables
(`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0`),
only for `push`, never on the command line. Do not put a token in the target's `origin` URL: git's error
output, which ends up in NightCrew's error messages, can show the URL.

**Errors.** A failed git command becomes `git <command> failed (exit N): <git's stderr>`.
`prepareWorktree` gets up to 3 attempts in the workflow; the other calls fail the attempt, which the
night loop then retries or settles.

## D. GitHub integration

File: `src/integrations/real/github.mjs` · tests: `test/integrations/real/github.test.mjs`

**How it communicates.** Node's built-in `fetch`, against `https://api.github.com` (REST) and
`https://api.github.com/graphql`. The adapter itself accepts other addresses (`apiUrl`, `graphqlUrl`),
but `real/index.mjs` does not expose them as settings, so GitHub Enterprise is **not configurable**
today. Every request sends:

```text
Authorization: Bearer <GITHUB_TOKEN>
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
User-Agent: nightshift-agent
```

**Authentication and permissions.** One token, `GITHUB_TOKEN`, used for the API and for `git push`.
Use a fine-grained personal access token limited to the target repository, with:

- **Contents: read and write** (pushing the item branches);
- **Pull requests: read and write** (draft PRs, ready for review, labels, comments).

The GitHub Actions `GITHUB_TOKEN` of some workflow is not suitable: pushes made with it do not trigger
the target's own workflows, so its Sonar analysis would never run.

**What it does**

| Method | Calls | Behaviour |
| --- | --- | --- |
| `findPullRequest({ branch })` | `GET /repos/{slug}/pulls?head={owner}:{branch}&state=all&per_page=100` | The newest PR for the branch in any state (`open`, `closed`, or `merged` when GitHub reports a merge date), or `null`. `{owner}` is the owner part of `TARGET_REPO_SLUG`, so branches must be pushed to the target repository itself, not to a fork. |
| `openDraftPullRequest({ branch, title, body })` | `POST /repos/{slug}/pulls` with `draft: true` and `base` = `TARGET_BASE_BRANCH` | If GitHub answers 422 because a PR already exists for the branch (usually a crash after creating it), returns that open PR instead of failing. Any other 422 is reported with GitHub's own message. |
| `markReadyForReview({ number })` | `GET /repos/{slug}/pulls/{n}`, then GraphQL `markPullRequestReadyForReview` | REST cannot take a PR out of draft. Does nothing to a PR that is already ready, and checks the GraphQL answer (GraphQL reports some errors inside a successful HTTP response). |
| `addLabels({ number, labels })` | `POST /repos/{slug}/issues/{n}/labels`, then `GET` the PR | Returns the labelled PR. The core adds `nightshift:gate-passed`. |
| `comment({ number, body })` | `GET /repos/{slug}/issues/{n}/comments?per_page=100`, then `POST` | Reuses an identical existing comment, so a retry after a crash does not post twice. |
| `headSha({ number })` | `GET /repos/{slug}/pulls/{n}` | Not part of the contract: the PR's head commit, for the Sonar stale-gate check. |

The PR title is `fix(sonar): <rule> in <file>`; the body lists the issue keys and quotes Scout's brief
(`prBody` in `src/orchestrator.mjs`). **The adapter has no merge method and makes no merge call.**

**Errors.** `GitHub <METHOD> <path> answered HTTP <status> (<hint>): <GitHub's message>.`, with hints
for 401 (check `GITHUB_TOKEN`), 403 (the two permissions above) and 404 (no such repository or PR, or
the token cannot see it). The token never appears in an error.

> **Unverified against the real API:** the field names used (`html_url`, `node_id`, `draft`,
> `merged_at`, `head.sha`, `labels[].name`), whether adding a label that does not exist yet creates it
> (if not, create `nightshift:gate-passed` once by hand), and whether the token permissions above are
> enough for labels and comments. Draft pull requests also depend on the repository's GitHub plan:
> check that your target repository allows them.

## E. Tirion integration

File: `src/integrations/real/tirion.mjs` · schema: `schemas/fix-result.json` · tests:
`test/integrations/real/tirion.test.mjs` (with `test/integrations/real/fake-tirion.mjs`)

**What Tirion does.** Tirion is the coding agent that makes the actual fix: given Scout's brief for one
rule in one file, it edits the item's worktree. It is not an Omega agent; NightCrew runs it as a
supervised headless worker and commits its change itself.

**How it is invoked.** Through Omega's `SubagentSupervisor` + `CommandSubagentRunner`, in a
`LocalSandbox` rooted at the worktree:

```text
<TIRION_BIN> -C <worktree> --mode build --prompt - --format jsonl
  --output-schema @<repo>/schemas/fix-result.json --result-file <transcript>.result.json
  --timeout <TIRION_TIMEOUT_SECONDS> --prompt-permission-mode allow-and-record
```

The flags were checked against `tirion --help` of Tirion 0.5.0.

**Environment.** The sandbox uses `inheritEnv: false`: Tirion gets only `PATH`, `HOME` and the temp
folder variables, the variables named in `TIRION_PASS_ENV` (its own provider keys), and on Windows a few
non-secret system variables programs need to start (`SystemRoot`, `SystemDrive`, `WINDIR`, `ComSpec`,
`PATHEXT`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`). It never sees `GITHUB_TOKEN` or `SONAR_TOKEN`
(a test checks that an unlisted variable does not reach it).

**Input.** The prompt goes to Tirion on stdin:

1. Scout's brief;
2. on a retry, the findings of the previous attempt ("The previous attempt was not accepted. Address
   every finding: …");
3. rules: change only the allowed files, keep behaviour identical and tests passing, do not commit,
   push or switch branches, answer with the JSON the output schema asks for.

**Output**

- Tirion's stdout (its `jsonl` stream) is appended to the transcript, `runs/<night>/tirion/<item>-a<n>.jsonl`,
  between two NightCrew marker lines (`nightshift.tirion_started`, `nightshift.tirion_finished`).
- Its final result goes to `runs/<night>/tirion/<item>-a<n>.result.json`.
- `schemas/fix-result.json` asks for `{ summary, filesChanged, confident }`.

**One `runFix` call, step by step**

1. Once per process, marks Tirion sessions that a crashed process left `running` as failed (Omega's
   `sweepStaleSessions`, fixed supervisor id `nightshift-tirion`, store `state/subagent-sessions.json`).
2. Throws away uncommitted leftovers in the worktree, so Tirion starts clean.
3. Runs Tirion. The supervisor allows `TIRION_TIMEOUT_SECONDS` plus 60 seconds of grace before it
   kills a Tirion that ignored its own `--timeout`.
4. Maps the outcome: `succeeded` only when the process exited 0 **and** the result file says
   `exit_classification: "success"`; `timed_out` or `cancelled` from the supervisor or the
   classification; otherwise `failed`. The summary is Tirion's own `structured_output.summary`, or its
   error text.
5. On success, commits everything Tirion changed, as "Night Shift" `<nightshift@users.noreply.github.com>`
   with signing off: subject `fix(nightshift): <item> attempt <n>`, the summary as body, and the
   `Nightshift-Item` trailer. If Tirion committed anyway, its commit is redone as one commit with the
   trailer. A run that changed no file counts as `failed`. The verifier's scope check, not this step,
   catches files outside the brief.
6. On any other outcome, puts the worktree back to the commit it started from, so the verifier never
   sees half-made edits.

**Required local setup**

- Tirion installed; `TIRION_BIN` is `tirion` on `PATH` by default, or an absolute path. Check with
  `tirion --version`.
- Tirion signed in to a model provider that works headless, with the provider's variables listed in
  `TIRION_PASS_ENV` and set. Startup fails if a listed variable is not set.
- Omega encrypts the session store with a key it keeps in `$OMEGA_HOME/store.key` (default
  `~/.omega/store.key`), or takes `OMEGA_STORE_KEY`. That folder must be writable.

> **Unverified and known limits:** the real `tirion` binary has never been run by this adapter; the
> result fields (`exit_classification`, `structured_output`) come from Tirion's documentation. Tirion's
> own `--timeout` exits with code 143 and may come back as `failed` rather than `timed_out`. On Windows,
> killing the NightCrew process does not kill the Tirion it started, so after a hard crash a second
> Tirion can start in the same worktree while the first is still running. Omega allows one live
> supervisor per id in a process: call `dispose()` on the integrations before creating them again.

## F. Verifier integration

File: `src/integrations/real/verifier.mjs` · tests: `test/integrations/real/verifier.test.mjs`

**What it checks.** `verify({ path, baseSha, allowedFiles, maxDiffLines })` runs three checks on the
item's commit in its worktree. `passed` is true only when all three pass.

| Check | How |
| --- | --- |
| **tests** | Installs dependencies once per worktree when there is a `package.json` and no `node_modules` (`npm ci`, or `npm install --no-package-lock` without a lockfile), then `npm test`. Each step has a 900-second timeout (not configurable through `.env`). No `package.json` means the tests fail as "not run". |
| **lint** | ESLint on the changed files, at HEAD and at `baseSha`; **only issues the change introduced count**, matched by rule and message. A work item fixes one rule in one file, so the file's other open Sonar issues must not fail every attempt. Uses the target's own `eslint.config.{js,mjs,cjs,ts,mts,cts}` when its root has one (JS and TS files), otherwise the `eslint-plugin-sonarjs` recommended rules (`.js`, `.mjs`, `.cjs`, `.jsx`). If the target's config cannot be loaded, it falls back to sonarjs and says why. |
| **scope** | Every changed file is in `allowedFiles`; no test file was deleted; at most `maxDiffLines` (`MAX_DIFF_LINES`) lines changed; the branch's commits change at least one file. |

If there is no commit on the branch at all, it returns at once: tests "not run", scope violation
"There is no commit on the branch."

**Safety.** The target's tests run code Tirion has just edited, so they get the host environment
**minus every variable whose name looks like a credential** (`TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`,
`CREDENTIAL`, `API_KEY`, or ending in `_KEY`), plus `CI=true` and `GIT_TERMINAL_PROMPT=0`. They still
run as your user, without a sandbox.

**How results are reported.**

```json
{
  "passed": false,
  "tests": { "passed": true, "summary": "<last 1 500 characters of the output>" },
  "lint": { "passed": false, "issues": [{ "file": "src/a.js", "line": 2, "rule": "sonarjs/no-unused-vars", "message": "…" }], "config": "shipped", "notLinted": [] },
  "scope": { "passed": true, "violations": [] }
}
```

`config` and `notLinted` are extra fields beyond the contract. A timed-out step's summary starts with
`timed out after <n> s`.

**How failures are handled.** The verifier never throws for a failing check; it reports it. Gatekeeper
receives the result in its review packet, and `decideVerdict` (`src/agents/gatekeeper.mjs`) turns any
`approve` into `retry` while a check failed, with the failures as findings for Tirion's next attempt.
The night loop retries up to `MAX_TIRION_ATTEMPTS`, then settles the item as `failed`. Verifying the
same commit twice gives the same answer, because everything is read from commits.

> **Limits:** never run on a real target. `npm ci` there needs network access. The fallback rules
> cannot parse TypeScript, so `.ts` files are listed in `notLinted` unless the target has its own ESLint
> config. `eslint` and `eslint-plugin-sonarjs` are dev dependencies of this repository, so an install
> with `--omit=dev` breaks the verifier. On Windows, killing a timed-out test command may leave its
> child processes running.

## G. Configuration and environment variables

Settings are read by `src/config.mjs` (`loadConfig`). When NightCrew runs with the real process
environment, `.env` in the working directory is loaded first, and variables already set in the shell win
over it. Whole-number settings must be 1 or more, or startup fails with a message naming the variable.
Secrets are not copied into the config: `real/index.mjs` reads them from the environment.

All values below are placeholders.

### Core (any integrations)

| Variable | Purpose | Required | Default | Example |
| --- | --- | --- | --- | --- |
| `NIGHTSHIFT_INTEGRATIONS` | `fake` (offline) or `real` | no | `fake` | `real` |
| `OMEGA_MODEL` | Model for Scout and Gatekeeper: `offline` (keyless, deterministic), `echo`, or `<vendor>:<model>` | no | `offline` | `openai:gpt-4o-mini` |
| the vendor's key, e.g. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Read by Omega's model provider, not by NightCrew's code; names as listed in `.env.example` | when `OMEGA_MODEL` names a real model | none | `<your-model-api-key>` |
| `NIGHTSHIFT_STATE_DIR` | Checkpoints, ledger, tool journal, memory, locks, Tirion sessions | no | `state` | `D:\nightcrew\state` |
| `NIGHTSHIFT_RUNS_DIR` | Step logs, Tirion transcripts, morning reports, `scheduler.log` | no | `runs` | `D:\nightcrew\runs` |
| `NIGHTSHIFT_FAKE_DIR` | Where the fake integrations keep `world.json` (not listed in `.env.example`) | no | `<NIGHTSHIFT_STATE_DIR>/fake` | `state/fake` |
| `NIGHT_WINDOW_END` | When a night's run stops, `HH:MM` local time; also the scheduler window's end | no | `07:00` | `06:30` |
| `MAX_ITEMS_PER_NIGHT` | Work items planned per night | no | `10` | `1` |
| `MAX_TIRION_ATTEMPTS` | Attempts per item | no | `3` | `3` |
| `MAX_DIFF_LINES` | Scope limit on lines changed | no | `200` | `200` |
| `MAX_SCOUT_CANDIDATES` | Candidates shown to Scout per plan round | no | `30` | `30` |
| `MAX_FAILURES_PER_ISSUE` | Failed nights after which an issue is no longer planned | no | `2` | `2` |
| `RESCAN_MINUTES` | Minutes between Sonar re-scans when the queue is empty | no | `30` | `30` |
| `FAKE_TIRION_DELAY_MS` | Fake integrations only: slow fake Tirion down (crash demo) | no | `0` | `2000` |
| `FAKE_GATE_PENDING_CHECKS` | Fake integrations only: keep the fake gate `pending` for N polls | no | `0` | `2` |

### Real integrations

`real/index.mjs` checks the required ones together at startup and reports every problem in one error,
by name, never by value.

| Variable | Purpose | Required | Default | Example |
| --- | --- | --- | --- | --- |
| `TARGET_REPO_DIR` | Local checkout of the target repository (must contain `.git`) | **yes** | none | `D:\work\target-repo` |
| `TARGET_REPO_SLUG` | `owner/repo` on GitHub; the placeholder `owner/repo` is rejected | **yes** | none | `your-org/your-repo` |
| `TARGET_BASE_BRANCH` | Branch item branches start from and PRs target | no | `main` | `main` |
| `TARGET_WORKTREES_DIR` | Where item worktrees are created | no | `<NIGHTSHIFT_STATE_DIR>/worktrees` | `D:\nightcrew\worktrees` |
| `SONAR_HOST_URL` | SonarQube Cloud address | no | `https://sonarcloud.io` | `https://sonarcloud.io` |
| `SONAR_ORGANIZATION` | The **target** project's organization key | **yes** | none | `your-sonar-org` |
| `SONAR_PROJECT_KEY` | The **target** project's key | **yes** | none | `your-org_your-repo` |
| `SONAR_TOKEN` | SonarQube Cloud token for the target project (secret) | **yes** | none | `<sonar-token>` |
| `SONAR_GATE_TIMEOUT_MINUTES` | How long to wait for a PR's gate before `needs_human` | no | `15` | `15` |
| `SONAR_GATE_POLL_SECONDS` | Seconds between gate polls | no | `30` | `30` |
| `GITHUB_TOKEN` | GitHub token for API calls and pushes on the target (secret) | **yes** | none | `<github-fine-grained-token>` |
| `TIRION_BIN` | The Tirion program | no | `tirion` | `C:\Users\you\AppData\Local\Programs\tirion\tirion.exe` |
| `TIRION_TIMEOUT_SECONDS` | Tirion's `--timeout` for one attempt | no | `1200` | `1200` |
| `TIRION_PASS_ENV` | Comma-separated variables passed through to Tirion; each one must be set | no | none | `ANTHROPIC_API_KEY` |

### Read by Omega, not by NightCrew

| Variable | Purpose | Required | Default | Example |
| --- | --- | --- | --- | --- |
| `OMEGA_HOME` | Folder of Omega's key file for its encrypted session store | no | `~/.omega` | `D:\nightcrew\omega` |
| `OMEGA_STORE_KEY` | The store key itself (32 random bytes, base64), instead of the key file | no | none | `<32-byte-base64-key>` |

## H. Local setup and execution

Requirements: Node.js 22.18 or later, and git. On Windows PowerShell, if `npm` is blocked by the
execution policy, use `npm.cmd`.

**1. Install and check**

```powershell
npm ci                       # or npm install
npm run check                # eslint (with eslint-plugin-sonarjs) + all tests
```

**2. Configure**

```powershell
Copy-Item .env.example .env  # bash: cp .env.example .env
```

Then edit `.env`. For the offline mode nothing needs changing. For real integrations set
`NIGHTSHIFT_INTEGRATIONS=real` and every variable marked **yes** in [section G](#g-configuration-and-environment-variables).
Keep `NIGHTSHIFT_STATE_DIR`, `NIGHTSHIFT_RUNS_DIR` and `TARGET_WORKTREES_DIR` out of cloud-synced
folders such as OneDrive: checkpoints and the lock heartbeat change constantly.

**3. Run offline (fake integrations, no keys, no network)**

```powershell
npm start -- --exit-when-idle    # work one night, stop when the queue is empty
npm run status                   # tonight's progress
npm run report                   # rewrite and print the morning report's path
npm run demo:crash               # SIGKILL mid-fix, restart, show the resume (writes ./state-demo)
```

`npm start` is `node src/cli.mjs run`. Its options: `--night <id>`, `--hours <n>`, `--exit-when-idle`,
`--quiet`. `Ctrl+C` stops after the current step; pressing it again exits at once.

**4. First real run (supervised)**

Not yet done for this project. A careful first trial is one item, in the foreground, watching the log:

```powershell
$env:MAX_ITEMS_PER_NIGHT = "1"
npm start -- --exit-when-idle
```

A missing setting stops it at once with a list of what is missing. The night's files are in
`runs/<night>/` (step log, `tirion/` transcripts, `morning-report.md`).

**5. Tests**

```powershell
npm test                                                   # node --test "test/**/*.test.mjs"
npm run lint                                               # eslint .
New-Item -ItemType Directory -Force coverage | Out-Null    # bash: mkdir -p coverage
npm run test:coverage                                      # writes coverage/lcov.info
```

`test:coverage` does not create the `coverage/` folder itself and fails without it, hence the first
line. The tests make no network calls. The git, Tirion and verifier tests create throwaway repositories
under the OS temp folder and push between them locally.

## I. CI and the SonarQube Cloud workflow

File: `.github/workflows/sonar.yml`, with `sonar-project.properties`. This analyses **this repository**,
not the target.

**Triggers.** Pushes to `main`, and pull requests (`opened`, `synchronize`, `reopened`). A newer run on
the same ref cancels the older one. The workflow's own token is read-only (`permissions: contents: read`).

**Steps** (one job on `ubuntu-latest`, 30-minute limit):

1. `actions/checkout@v7` with `fetch-depth: 0` (full history, so SonarQube can tell new code from old);
2. `actions/setup-node@v7` with Node `22` and the npm cache;
3. `npm ci --no-audit --no-fund`;
4. `npm run lint`;
5. `mkdir -p coverage` and `npm run test:coverage`, which writes `coverage/lcov.info`;
6. `SonarSource/sonarqube-scan-action@v9.0.0` with `SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}`.

**`sonar-project.properties`.** `sonar.organization=23jaideep`, `sonar.projectKey=23Jaideep_NightCrew`,
sources `src` and `scripts`, tests `test`, exclusions for `node_modules`, `coverage`, `state`, `runs` and
`scratch`, and `sonar.javascript.lcov.reportPaths=coverage/lcov.info`. The paths inside `lcov.info` are
relative to the repository root (`src/...`), so they match the analysed files.

**One-time setup**

1. In SonarQube Cloud, the project `23Jaideep_NightCrew` must have **Automatic Analysis turned off**,
   because a CI-based scan and Automatic Analysis cannot both run.
2. In GitHub: Settings → Secrets and variables → Actions → New repository secret **`SONAR_TOKEN`**.
   Never put the token in a file or a commit.

**Inspecting a failed run**

1. GitHub → the repository → **Actions** → workflow **SonarQube Cloud** → the failed run → job
   **Lint, test with coverage, SonarQube Cloud scan** → expand the red step.
2. Lint or test failures: reproduce locally with `npm ci`, `npm run lint` and `npm run test:coverage`
   (see [section H](#h-local-setup-and-execution)). CI runs on Linux (`ubuntu-latest`); the suite has
   passed there in runs #5–#8 (the scan step only runs after lint and `test:coverage` succeed), as well
   as locally on Windows.
3. Scan failures: check that the `SONAR_TOKEN` secret exists, that the keys in
   `sonar-project.properties` match the project, and that Automatic Analysis is off.
4. A failed quality gate is shown on the project's SonarQube Cloud dashboard, with the failing
   conditions. Security hotspots in new code must be reviewed there for the default gate to pass.
5. Pull requests from forks get no secrets, so their scan step fails.

## J. Scheduler integration

Files: `scripts/scheduler/window.mjs`, `scripts/scheduler/tick.mjs`, `scripts/scheduler/install.mjs` ·
tests: `test/scheduler/scheduler.test.mjs`

The core already has `nightshift tick` (`npm run tick`, in `src/cli.mjs`): it starts tonight's `run` in
the background unless a live process holds tonight's lock, and a run that died is restarted and resumes.
The scheduler scripts reuse it and add what a bare scheduled `npm run tick` lacks.

### `window.mjs`: the night window

The window runs from `--start` (default `22:00`) to `NIGHT_WINDOW_END`, in local time, and may cross
midnight. A minute is inside when `start <= minute < end`. It refuses:

- an empty window (`--start` equal to `NIGHT_WINDOW_END`);
- a window that **contains noon**, because a night id runs from noon to noon (`src/night.mjs`) and the
  second half would start a new night instead of resuming this one. Starting exactly at `12:00` is allowed.

It also builds the crontab hour field, e.g. `0-6,22-23` for `22:00`–`07:00`.

### `tick.mjs`: what the scheduler runs

```powershell
node scripts/scheduler/tick.mjs --start 22:00 [--hours <n>] [--exit-when-idle]
```

Each tick:

1. changes to the repository root, so `.env`, `state/` and `runs/` are the right ones whatever folder the
   scheduler starts it in;
2. reads the settings (`loadConfig`);
3. stops, doing nothing, if the current time is outside the window, because a `run` started outside it
   would work until the *next* `NIGHT_WINDOW_END`, up to a day later;
4. loads the integrations once (`loadIntegrations`) as a pre-flight check, so a missing token or bad
   setting is reported here. `nightshift tick` starts `run` with its output discarded, so without this
   such errors would fail silently every tick. With `real`, this only builds the adapters: it makes no
   network call.
5. runs `nightshift tick`, passing on `--hours` and `--exit-when-idle`.

**Logging.** Every outcome is one line on the console and in `<NIGHTSHIFT_RUNS_DIR>/scheduler.log`, as
`<ISO time> <event> <JSON>`. Events: `scheduler.tick`, `scheduler.outside_window`,
`scheduler.config_invalid`, `scheduler.window_invalid`, `scheduler.preflight_failed`,
`scheduler.tick_failed`. Secret values are never logged (a test checks this).

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | ticked, or outside the window (nothing to do), or `--help` |
| `1` | settings could not be read, the integrations cannot start, or the tick threw |
| `2` | bad arguments, or an empty or noon-crossing window |
| other | passed on unchanged from `nightshift tick` |

### `install.mjs`: printing the schedule

```powershell
node scripts/scheduler/install.mjs --start 22:00                     # Windows Task Scheduler (default on Windows)
node scripts/scheduler/install.mjs --start 22:00 --platform cron     # crontab line (default elsewhere)
node scripts/scheduler/install.mjs --help
```

Options: `--start <HH:MM>`, `--every <minutes>` (a divisor of 60 from 5 up; default 15),
`--platform windows|cron`, `--name <task name>` (default `NightCrew tick`). Exit codes: `0`, `1`
(settings unreadable), `2` (bad arguments or window).

**It installs nothing.** It prints the window, the tick command, the log path, then the commands for
you to run, using this machine's Node.js (`process.execPath`) and this repository's folder, quoted for
paths with spaces and quotes:

- **Windows:** PowerShell lines that build a `New-ScheduledTaskAction` (Node running `tick.mjs`), a daily
  trigger at `--start` repeating every `--every` minutes for the window's length, settings
  (`-StartWhenAvailable`, `-MultipleInstances IgnoreNew`, a 10-minute execution limit, battery options),
  and `Register-ScheduledTask`. Then how to check (`Get-ScheduledTaskInfo`), run now
  (`Start-ScheduledTask`) and remove (`Unregister-ScheduledTask`) it.
- **cron:** a marker comment and one line, for example
  `*/15 0-6,22-23 * * * '/usr/bin/node' '/srv/nightcrew/scripts/scheduler/tick.mjs' --start 22:00`
  (`%` escaped for cron). Its hours cover the window; `tick.mjs` drops the ticks that fall outside it.

It adds a note when `NIGHTSHIFT_INTEGRATIONS` is still `fake`, and when the state, runs or worktree
folders are inside OneDrive.

### Scheduler limitations

- The generated Task Scheduler and cron commands are checked as text by the tests; **no task has been
  registered and no crontab installed.** In particular, that the background `run` outlives the
  scheduled task's own process has not been tried under Task Scheduler.
- The Windows task runs only while its user is logged on (the default for `Register-ScheduledTask`).
- cron uses the system time zone; the window is checked in the machine's local time.
- cron starts with a minimal `PATH`: with real integrations, make sure `git` is on it and set
  `TIRION_BIN` to an absolute path.
- There is no `npm run` alias for these scripts.

## K. Open security issues in SonarQube Cloud

On 2026-12-22, SonarQube Cloud's analysis of `main` (commit `3021a5f`) listed **9 open
vulnerabilities, all with HIGH security impact**, and 0 bugs, 0 code smells and 0 security hotspots.
They are SonarQube's findings; this document does not assess whether each one is exploitable.

| Rule | File and line | SonarQube's message |
| --- | --- | --- |
| `jssecurity:S8707` | `scripts/demo-crash.mjs:25` | Path Traversal via faulty LLM-supplied CLI arguments |
| `jssecurity:S8707` | `scripts/demo-crash.mjs:62` | Path Traversal via faulty LLM-supplied CLI arguments |
| `jssecurity:S8707` | `scripts/demo-crash.mjs:75` | Path Traversal via faulty LLM-supplied CLI arguments |
| `jssecurity:S8707` | `scripts/demo-crash.mjs:76` | Path Traversal via faulty LLM-supplied CLI arguments |
| `jssecurity:S8707` | `scripts/demo-crash.mjs:101` | Path Traversal via faulty LLM-supplied CLI arguments |
| `jssecurity:S8689` | `src/cli.mjs:78` | Sensitive Data Disclosure via logs |
| `jssecurity:S8705` | `src/cli.mjs:84` | Command Argument Injection via faulty LLM-supplied CLI arguments |
| `jssecurity:S8689` | `src/cli.mjs:97` | Sensitive Data Disclosure via logs |
| `jssecurity:S8689` | `src/cli.mjs:111` | Sensitive Data Disclosure via logs |

**Why the quality gate still passes.** The gate's conditions apply to *new code*, counted from the
previous version (2026-12-22 10:20 UTC). These lines are older, so they do not fail the gate. A later
change to them would make them new code, and the gate's security-rating condition would then fail.

**Ownership.** Both files are Jai's (`docs/WORK_SPLIT.md`): `src/cli.mjs` and `scripts/demo-crash.mjs`.
They have not been changed for this document. The options are to fix the code, or to review each issue
in SonarQube Cloud and record it as accepted or a false positive with a reason; the latter needs
administrator rights on the SonarQube Cloud project.

**Re-checking.** The project is public, so the current list can be read without a token:

```text
https://sonarcloud.io/api/issues/search?componentKeys=23Jaideep_NightCrew&branch=main&resolved=false
```

NightCrew would not fix these itself even if pointed at its own repository: the planner sends every
`VULNERABILITY` to a human.

## Known gaps and unverified behaviour

| Area | Status |
| --- | --- |
| Real SonarQube Cloud, GitHub, Tirion | Not run. Offline tests only. |
| A whole night on real integrations | Not run; the night tests use the fake integrations. |
| Target repository | Not chosen or connected. NightCrew itself is currently the only SonarQube Cloud project. |
| CI on GitHub Actions | Passing: runs #5–#8 succeeded (runs #1–#4 failed before the SonarQube Cloud configuration landed). Gate on `main` OK on 2026-12-22. |
| Open security issues | 9 HIGH-impact vulnerabilities in Jai's files; see [section K](#k-open-security-issues-in-sonarqube-cloud). |
| Stale-gate check | Tested with simulated responses. NightCrew's own PR analyses recorded the PR head commits, which the check needs; unverified on a target repository. |
| GitHub Enterprise | Not configurable (the API address is fixed in `real/index.mjs`). |
| Duplicate-comment check | Looks at the first 100 comments of a PR only. |
| Orphaned Tirion after a hard kill on Windows | Not handled. |
| `dispose()` of the real integrations | Not called by the night loop (one process per night makes this harmless). |
