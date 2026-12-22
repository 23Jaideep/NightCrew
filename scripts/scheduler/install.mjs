#!/usr/bin/env node
/**
 * Prints how to schedule Night Shift on this machine: a tick (scripts/scheduler/tick.mjs) every
 * 15 minutes across the night window, as a Windows Task Scheduler task (PowerShell) or a crontab
 * entry. It installs nothing: you run what it prints (docs/YASH.md section 8).
 *
 * The window runs from `--start` to NIGHT_WINDOW_END (from .env), and every path in the output is
 * this machine's: the Node.js that runs this script and this repository's folder.
 *
 *   node scripts/scheduler/install.mjs [--start 22:00] [--every 15] [--platform windows|cron] [--name "NightCrew tick"]
 */
import { posix, resolve, win32 } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "../../src/config.mjs";
import { DEFAULT_START, LOG_NAME, REPO_ROOT } from "./tick.mjs";
import { coveringHours, hourRanges, nightWindow } from "./window.mjs";

export const DEFAULT_TASK_NAME = "NightCrew tick";
export const DEFAULT_EVERY = 15;
export const CRON_MARKER = "# nightcrew-tick: Night Shift scheduler tick (scripts/scheduler/install.mjs)";
const PLATFORMS = new Set(["windows", "cron"]);
const TASK_NAME = /^[\w .()-]{1,100}$/;

export const USAGE = `Usage: node scripts/scheduler/install.mjs [options]

Prints the commands that schedule a Night Shift tick every few minutes across the night window.
Nothing is installed: run what it prints.

Options:
  --start <HH:MM>               Start of the night window (default ${DEFAULT_START}); it ends at NIGHT_WINDOW_END.
  --every <minutes>             Minutes between ticks, a divisor of 60 from 5 up (default ${DEFAULT_EVERY}).
  --platform <windows|cron>     Windows Task Scheduler or cron (default: this machine's).
  --name <task name>            Windows task name (default "${DEFAULT_TASK_NAME}").
  -h, --help                    Show this help.`;

const OPTIONS = {
  start: { type: "string", default: DEFAULT_START },
  every: { type: "string", default: String(DEFAULT_EVERY) },
  platform: { type: "string" },
  name: { type: "string", default: DEFAULT_TASK_NAME },
  help: { type: "boolean", short: "h", default: false }
};

/** A PowerShell single-quoted string. */
export function powershellQuote(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

/** A POSIX shell single-quoted string. */
export function shellQuote(text) {
  const escapedQuote = String.raw`'\''`;
  return `'${String(text).replaceAll("'", escapedQuote)}'`;
}

/** cron turns an unescaped % into a newline before the shell sees the command. */
function cronEscape(text) {
  return text.replaceAll("%", String.raw`\%`);
}

function parseEvery(raw) {
  const every = Number(raw);
  if (!Number.isInteger(every) || every < 5 || 60 % every !== 0) {
    throw new TypeError(`--every must be a divisor of 60 from 5 up (5, 6, 10, 12, 15, 20, 30, 60), not "${raw}".`);
  }
  return every;
}

/** The PowerShell lines that register the Task Scheduler task. */
export function windowsTask({ nodePath, repoRoot, window, every, name }) {
  const tickScript = win32.join(repoRoot, "scripts", "scheduler", "tick.mjs");
  const program = powershellQuote(`"${nodePath}"`);
  const argument = powershellQuote(`"${tickScript}" --start ${window.startText}`);
  const at = powershellQuote(window.startText);
  const repetition = `-RepetitionInterval (New-TimeSpan -Minutes ${every}) -RepetitionDuration (New-TimeSpan -Minutes ${window.minutes})`;
  const description = powershellQuote(`Night Shift: starts or resumes tonight's run every ${every} minutes from ${window.startText} to ${window.endText}.`);
  return [
    `$action = New-ScheduledTaskAction -Execute ${program} -Argument ${argument} -WorkingDirectory ${powershellQuote(repoRoot)}`,
    `$trigger = New-ScheduledTaskTrigger -Daily -At ${at}`,
    `$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At ${at} ${repetition}).Repetition`,
    "$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)",
    `Register-ScheduledTask -TaskName ${powershellQuote(name)} -Action $action -Trigger $trigger -Settings $settings -Description ${description}`
  ];
}

/** The crontab line. Its hours cover the window; tick.mjs drops the ticks that fall outside it. */
export function cronEntry({ nodePath, repoRoot, window, every }) {
  const tickScript = posix.join(repoRoot, "scripts", "scheduler", "tick.mjs");
  const minute = every === 60 ? "0" : `*/${every}`;
  const command = `${shellQuote(nodePath)} ${shellQuote(tickScript)} --start ${window.startText}`;
  return `${minute} ${hourRanges(coveringHours(window))} * * * ${cronEscape(command)}`;
}

function warnings(config) {
  const notes = [];
  if (config.integrations === "fake") notes.push("NIGHTSHIFT_INTEGRATIONS is fake: the scheduled nights will run on the simulated integrations until .env says real.");
  const synced = [config.stateDir, config.runsDir, config.target.worktreesDir].filter((dir) => /onedrive/i.test(dir));
  if (synced.length > 0) notes.push(`These folders are inside OneDrive, which syncs every checkpoint and lock heartbeat; point NIGHTSHIFT_STATE_DIR, NIGHTSHIFT_RUNS_DIR and TARGET_WORKTREES_DIR elsewhere: ${synced.join(", ")}`);
  return notes;
}

function windowsText({ task, name }) {
  const quoted = powershellQuote(name);
  return [
    "Install: run these lines in PowerShell as the user the nights should run as:",
    "",
    ...task,
    "",
    `Check:    Get-ScheduledTaskInfo -TaskName ${quoted}`,
    `Run now:  Start-ScheduledTask -TaskName ${quoted}`,
    `Remove:   Unregister-ScheduledTask -TaskName ${quoted} -Confirm:$false`,
    "The task runs only while that user is logged on (Task Scheduler's default for Register-ScheduledTask)."
  ];
}

function cronText(entry) {
  return [
    "Install: open your crontab with `crontab -e` and add these two lines:",
    "",
    CRON_MARKER,
    entry,
    "",
    "Check:    crontab -l",
    "Remove:   delete both lines with `crontab -e`.",
    "cron uses the system time zone; the window is checked in this machine's local time (see `date`)."
  ];
}

/** Parses the options; throws a TypeError for anything invalid. */
function readOptions(argv, platform) {
  const { values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false });
  const target = values.platform ?? (platform === "win32" ? "windows" : "cron");
  if (!PLATFORMS.has(target)) throw new TypeError(`--platform must be windows or cron, not "${values.platform}".`);
  if (!TASK_NAME.test(values.name)) throw new TypeError(`--name may hold letters, digits, spaces, ".", "_", "-" and brackets, not "${values.name}".`);
  return { ...values, target, every: parseEvery(values.every) };
}

/**
 * Prints the schedule. Returns 0, 1 (the settings cannot be read) or 2 (bad arguments or window).
 */
export function runInstall({ argv = [], env = process.env, cwd = REPO_ROOT, platform = process.platform, nodePath = process.execPath, repoRoot = REPO_ROOT, out = console.log, err = console.error } = {}) {
  let options;
  try {
    options = readOptions(argv, platform);
  } catch (error) {
    err(`scheduler install: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    out(USAGE);
    return 0;
  }

  let config;
  try {
    config = loadConfig({ env, cwd });
  } catch (error) {
    err(`scheduler install: the settings cannot be read: ${error.message}`);
    return 1;
  }
  let window;
  try {
    window = nightWindow(options.start, config.nightEnd);
  } catch (error) {
    err(`scheduler install: ${error.message}`);
    return 2;
  }

  const lines = [
    `Night window: ${window.startText} to ${window.endText} (${window.minutes} minutes), a tick every ${options.every} minutes.`,
    `Each tick runs: "${nodePath}" scripts/scheduler/tick.mjs --start ${window.startText}  (from ${repoRoot})`,
    `Tick log:     ${resolve(config.runsDir, LOG_NAME)}`,
    "Nothing has been installed.",
    ""
  ];
  if (options.target === "windows") lines.push(...windowsText({ task: windowsTask({ nodePath, repoRoot, window, every: options.every, name: options.name }), name: options.name }));
  else lines.push(...cronText(cronEntry({ nodePath, repoRoot, window, every: options.every })));
  const notes = warnings(config);
  if (notes.length > 0) lines.push("", ...notes.map((note) => `Note: ${note}`));
  out(lines.join("\n"));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runInstall({ argv: process.argv.slice(2) });
}
