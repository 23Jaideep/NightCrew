#!/usr/bin/env node
/**
 * What the scheduler runs every 15 minutes (Windows Task Scheduler or cron, cookbook recipe 41).
 * It is `nightshift tick` (src/cli.mjs, which starts or resumes tonight's `run` unless it is alive)
 * with three guards a bare scheduled `npm run tick` does not have:
 *
 * 1. It always works from the repository root, so `.env`, `state/` and `runs/` are the right ones
 *    whatever folder the scheduler starts it in.
 * 2. It only ticks inside the night window (`--start` to `NIGHT_WINDOW_END`). A `run` started
 *    outside it would work until the *next* NIGHT_WINDOW_END, up to a whole day.
 * 3. It loads the settings and the integrations first, so a missing token or a bad setting is
 *    reported here instead of being lost: `tick` starts `run` with its output discarded.
 *
 * Every outcome is one line on stdout/stderr and in `<NIGHTSHIFT_RUNS_DIR>/scheduler.log`.
 * Exit codes: 0 ticked or nothing to do, 1 the settings or the tick failed, 2 bad arguments.
 *
 *   node scripts/scheduler/tick.mjs --start 22:00 [--hours <n>] [--exit-when-idle]
 */
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { main as cliMain } from "../../src/cli.mjs";
import { loadConfig } from "../../src/config.mjs";
import { appendLine } from "../../src/fs-atomic.mjs";
import { loadIntegrations } from "../../src/integrations/index.mjs";
import { formatClock, inWindow, minuteOfDay, nightWindow, parseClock } from "./window.mjs";

export const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
export const DEFAULT_START = "22:00";
export const LOG_NAME = "scheduler.log";

export const USAGE = `Usage: node scripts/scheduler/tick.mjs [options]

Runs "nightshift tick" from the repository root, but only inside the night window
(--start to NIGHT_WINDOW_END), after checking the settings and integrations.

Options:
  --start <HH:MM>     Start of the night window (default ${DEFAULT_START}); it ends at NIGHT_WINDOW_END.
  --hours <n>         Passed to tick: the run stops after n hours instead of at NIGHT_WINDOW_END.
  --exit-when-idle    Passed to tick: the run stops when there is no work left.
  -h, --help          Show this help.`;

const OPTIONS = {
  start: { type: "string", default: DEFAULT_START },
  hours: { type: "string" },
  "exit-when-idle": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false }
};

/** The default tick: src/cli.mjs, which reads .env and state/ from the current directory. */
const defaultTick = (args) => cliMain(["tick", ...args]);

function tickArgs(values) {
  const args = [];
  if (values.hours !== undefined) {
    const hours = Number(values.hours);
    if (!Number.isFinite(hours) || hours <= 0) throw new TypeError(`--hours must be a positive number, not "${values.hours}".`);
    args.push("--hours", values.hours);
  }
  if (values["exit-when-idle"]) args.push("--exit-when-idle");
  return args;
}

/**
 * One scheduled tick. Never throws: every failure becomes a logged line and an exit code.
 * @param {object} [options]
 * @param {string[]} [options.argv]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.cwd]   Where .env, state/ and runs/ are resolved (the repository root).
 * @param {Date} [options.now]     The time the window is checked against.
 * @param {(args: string[]) => Promise<number>|number} [options.tick]
 */
export async function scheduledTick({ argv = [], env = process.env, cwd = REPO_ROOT, now = new Date(), tick = defaultTick, out = console.log, err = console.error } = {}) {
  let logFile = resolve(cwd, env.NIGHTSHIFT_RUNS_DIR?.trim() || "runs", LOG_NAME);
  const record = (event, details, write = out) => {
    const line = `${new Date().toISOString()} ${event} ${JSON.stringify(details)}`;
    write(line);
    try {
      appendLine(logFile, line);
    } catch {
      // The console line is the record when the log folder cannot be written.
    }
  };

  let values;
  let args;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false }));
    parseClock(values.start, "--start");
    args = tickArgs(values);
  } catch (error) {
    err(`scheduler tick: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    out(USAGE);
    return 0;
  }

  let config;
  let window;
  try {
    config = loadConfig({ env, cwd });
    logFile = join(config.runsDir, LOG_NAME);
  } catch (error) {
    record("scheduler.config_invalid", { error: error.message }, err);
    return 1;
  }
  try {
    window = nightWindow(values.start, config.nightEnd);
  } catch (error) {
    record("scheduler.window_invalid", { error: error.message }, err);
    return 2;
  }

  const minute = minuteOfDay(now);
  const windowText = `${window.startText}-${window.endText}`;
  if (!inWindow(minute, window.start, window.end)) {
    record("scheduler.outside_window", { at: formatClock(minute), window: windowText });
    return 0;
  }

  try {
    const integrations = await loadIntegrations(config, env);
    integrations.dispose?.();
  } catch (error) {
    record("scheduler.preflight_failed", { integrations: config.integrations, error: error.message }, err);
    return 1;
  }

  try {
    const code = await tick(args);
    record("scheduler.tick", { window: windowText, integrations: config.integrations, args, code }, code === 0 ? out : err);
    return code;
  } catch (error) {
    record("scheduler.tick_failed", { error: error.message }, err);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // src/cli.mjs reads .env and state/ from the current directory; a scheduler sets none.
  process.chdir(REPO_ROOT);
  process.exitCode = await scheduledTick({ argv: process.argv.slice(2), cwd: REPO_ROOT });
}
