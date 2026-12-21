# Work split: Jai and Yash

Two people work in parallel without editing the same files. The seam between the two halves is
**`src/contracts.mjs`**: the Omega core (Jai) only ever calls the five adapters it lists, and the
integrations (Yash) only ever implement them.

```text
            Jai: Omega core                              Yash: real integrations
 ┌───────────────────────────────────────┐      ┌──────────────────────────────────────┐
 │ agents (Scout, Gatekeeper), workflows,│      │ sonar   → SonarQube Cloud Web API    │
 │ checkpoints, ledger, memory, logs,    │ ───► │ git     → git worktrees in target    │
 │ night loop, morning report, CLI,      │ calls│ github  → GitHub REST/GraphQL        │
 │ fake integrations, crash demo         │      │ tirion  → Tirion headless worker     │
 └───────────────────────────────────────┘      │ verifier→ tests + sonarjs lint+scope │
                 src/contracts.mjs  ◄── shared ─┴──────────────────────────────────────┘
```

## Who owns which path

Only the owner edits a path. If you need a change in the other person's path, ask for it (message or
issue); don't edit it yourself.

| Path | Owner |
| --- | --- |
| `src/agents/`, `src/workflows/`, `src/orchestrator.mjs`, `src/report.mjs`, `src/cli.mjs` | Jai |
| `src/config.mjs`, `src/ledger.mjs`, `src/lock.mjs`, `src/night.mjs`, `src/memory.mjs`, `src/model.mjs` | Jai |
| `src/checkpoint-store.mjs`, `src/run-log.mjs`, `src/fs-atomic.mjs`, `src/json-text.mjs`, `src/planner.mjs` | Jai |
| `src/integrations/index.mjs` (loader), `src/integrations/fake/` | Jai |
| `scripts/demo-crash.mjs`, `test/core/`, `eslint.config.mjs`, `README.md` | Jai |
| `src/integrations/real/` (all of it) | Yash |
| `schemas/` (Tirion `--output-schema` files) | Yash |
| `test/integrations/real/` | Yash |
| `sonar-project.properties`, `.github/workflows/` | Yash |
| `scripts/scheduler/` (Windows Task Scheduler + cron install scripts) | Yash |
| `docs/INTEGRATIONS.md` (how to set up the target repo, tokens, SonarQube Cloud) | Yash |

### Shared files: change only by agreement, in a small PR both review

| File | Rule |
| --- | --- |
| `src/contracts.mjs` | The interface. A change here changes both halves. |
| `package.json` | Jai owns scripts. Yash: prefer no new dependencies (Node 22 has `fetch`; Omega has the subagent runner). If you need one, ask Jai to add it. |
| `.env.example` | Jai keeps it; it already lists every variable the real integrations read (see `docs/YASH.md`). Send Jai any new variable. |
| `docs/ARCHITECTURE.md` | Either may propose edits. |

## Git workflow

- `main` is protected by the SonarQube Cloud quality gate. Nobody pushes to it directly.
- Branches: `jai/<topic>` and `yash/<topic>`. Small PRs, each green on `npm run check` (lint + tests).
- Because no file has two owners, PRs only conflict in the shared files above.

## How the halves meet

1. Today: everything runs on the **fake integrations** (`NIGHTSHIFT_INTEGRATIONS=fake`, the
   default), so Jai's half works and is tested end to end without Yash's code.
2. Yash builds `src/integrations/real/` against `src/contracts.mjs`, testing each adapter on its own.
3. Switching `NIGHTSHIFT_INTEGRATIONS=real` makes `src/integrations/index.mjs` load
   `src/integrations/real/index.mjs`. The loader checks every adapter method exists at startup
   (`assertIntegrations`), so a missing method fails at once, not at 3 a.m.
4. Together: first real night against the target repo, the 6-hour run, the crash demo, the video.
