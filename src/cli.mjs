#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.mjs";
import { loadIntegrations } from "./integrations/index.mjs";
import { nightStateDir } from "./ledger.mjs";
import { lockIsHeld, readLock } from "./lock.mjs";
import { assertNightId, nightDeadline, nightIdFor } from "./night.mjs";
import { NightShift } from "./orchestrator.mjs";
import { summarize, writeMorningReport } from "./report.mjs";
import { RunLog } from "./run-log.mjs";

const USAGE = `Usage: nightshift <command> [options]

Commands:
  run      Work tonight's night until NIGHT_WINDOW_END (resumes from disk if it was interrupted).
  tick     For a scheduler (every 15 min): start "run" in the background unless it is already running.
  status   Print tonight's progress.
  report   Rewrite and print the path of tonight's morning report.

Options:
  --night <id>        Night id (default: the current night, e.g. 2026-12-21).
  --hours <n>         Stop after n hours instead of at NIGHT_WINDOW_END (run only).
  --exit-when-idle    Stop when there is no work left instead of waiting for new issues (run only).
  --quiet             Do not echo the step log to stdout (run only).
  -h, --help          Show this help.`;

const OPTIONS = {
  night: { type: "string" },
  hours: { type: "string" },
  "exit-when-idle": { type: "boolean", default: false },
  quiet: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false }
};

function parseHours(raw) {
  if (raw === undefined) return undefined;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) throw new TypeError(`--hours must be a positive number, not "${raw}".`);
  return hours;
}

function readLedger(config, nightId) {
  const file = join(nightStateDir(config.stateDir, nightId), "ledger.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

async function run(config, nightId, values) {
  const now = new Date();
  const deadline = nightDeadline(now, { nightEnd: config.nightEnd, hours: parseHours(values.hours) });
  const log = new RunLog(config.runsDir, nightId, { echo: values.quiet ? undefined : (line) => console.log(line) });
  const stop = new AbortController();
  let signals = 0;
  const onSignal = (name) => {
    signals += 1;
    if (signals > 1) process.exit(130);
    log.write("night.stop_requested", { signal: name, note: "finishing the current step; send it again to exit at once" });
    stop.abort();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  const integrations = await loadIntegrations(config);
  const shift = new NightShift({ config, integrations, nightId, deadline, log, exitWhenIdle: values["exit-when-idle"], signal: stop.signal });
  const result = await shift.run();
  const reportNote = result.report ? `; report: ${result.report}` : "";
  console.log(`night ${nightId}: ${result.status}${reportNote}`);
  return result.status === "locked" ? 3 : 0;
}

function tick(config, nightId, values) {
  const lockFile = join(nightStateDir(config.stateDir, nightId), "nightshift.lock");
  if (lockIsHeld(lockFile)) {
    console.log(`night ${nightId}: running (pid ${readLock(lockFile).pid}); nothing to do.`);
    return 0;
  }
  const args = [fileURLToPath(import.meta.url), "run", "--night", nightId, "--quiet"];
  if (values.hours) args.push("--hours", values.hours);
  if (values["exit-when-idle"]) args.push("--exit-when-idle");
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true, cwd: process.cwd() });
  child.unref();
  console.log(`night ${nightId}: started run in the background (pid ${child.pid}).`);
  return 0;
}

function status(config, nightId) {
  const ledger = readLedger(config, nightId);
  if (!ledger) {
    console.log(`night ${nightId}: not started.`);
    return 0;
  }
  const lockFile = join(nightStateDir(config.stateDir, nightId), "nightshift.lock");
  console.log(JSON.stringify({ running: lockIsHeld(lockFile), ...summarize(ledger) }, null, 2));
  for (const item of ledger.items) {
    const prNote = item.pr ? `  PR #${item.pr.number}` : "";
    console.log(`  ${item.status.padEnd(11)} ${item.id}  ${item.rule}  ${item.file}  attempts=${item.attempts.length}${prNote}`);
  }
  return 0;
}

function report(config, nightId) {
  const ledger = readLedger(config, nightId);
  if (!ledger) {
    console.log(`night ${nightId}: not started.`);
    return 1;
  }
  console.log(writeMorningReport(config.runsDir, ledger).markdownFile);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [command] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 1;
  }
  const config = loadConfig();
  const nightId = assertNightId(values.night ?? nightIdFor());
  switch (command) {
    case "run":
      return run(config, nightId, values);
    case "tick":
      return tick(config, nightId, values);
    case "status":
      return status(config, nightId);
    case "report":
      return report(config, nightId);
    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`nightshift: ${error.message}`);
    process.exitCode = 1;
  }
}
