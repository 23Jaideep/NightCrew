import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CRON_MARKER, cronEntry, powershellQuote, runInstall, shellQuote, windowsTask } from "../../scripts/scheduler/install.mjs";
import { scheduledTick } from "../../scripts/scheduler/tick.mjs";
import { coveringHours, hourRanges, inWindow, nightWindow, parseClock } from "../../scripts/scheduler/window.mjs";
import { nightIdFor } from "../../src/night.mjs";
import { EXPECTED_NIGHT, outcomesByFile, tempDir } from "../core/fixtures.mjs";

const TICK_SCRIPT = fileURLToPath(new URL("../../scripts/scheduler/tick.mjs", import.meta.url));
const at = (hour, minute = 0) => new Date(2026, 11, 22, hour, minute);

/** Collects what a script prints. */
function sink() {
  const lines = { out: [], err: [] };
  return { lines, out: (line) => lines.out.push(line), err: (line) => lines.err.push(line) };
}

/** A scheduledTick call in a temp folder with a recording tick. */
function tickSetup({ env = {}, argv = [], now = at(23), tick } = {}) {
  const cwd = tempDir("nightshift-scheduler-");
  const calls = [];
  const io = sink();
  const run = () => scheduledTick({ argv, env, cwd, now, tick: tick ?? ((args) => (calls.push(args), 0)), out: io.out, err: io.err });
  const log = () => {
    const file = join(cwd, "runs", "scheduler.log");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  return { cwd, calls, io, run, log };
}

test("scheduler window: parsing, across midnight, boundaries, noon and empty windows", () => {
  assert.equal(parseClock("22:00"), 1320);
  assert.equal(parseClock(" 7:05 "), 425);
  for (const bad of ["25:00", "7", "07:60", "", undefined, "7pm"]) assert.throws(() => parseClock(bad), /--start must be a time like 22:00/);

  const night = nightWindow("22:00", "07:00");
  assert.deepEqual(night, { start: 1320, end: 420, minutes: 540, startText: "22:00", endText: "07:00" });
  assert.ok(inWindow(1320, night.start, night.end), "the start minute is inside");
  assert.ok(inWindow(0, night.start, night.end));
  assert.ok(inWindow(419, night.start, night.end));
  assert.ok(!inWindow(420, night.start, night.end), "the end minute is outside");
  assert.ok(!inWindow(780, night.start, night.end));

  const early = nightWindow("1:00", "05:00");
  assert.ok(inWindow(180, early.start, early.end));
  assert.ok(!inWindow(1380, early.start, early.end));

  assert.equal(nightWindow("12:00", "11:00").minutes, 1380, "a window may start at noon");
  assert.throws(() => nightWindow("10:00", "14:00"), /crosses noon/);
  assert.throws(() => nightWindow("07:00", "07:00"), /window is empty/);
  assert.throws(() => nightWindow("22:00", "7"), /NIGHT_WINDOW_END must be a time/);

  assert.equal(hourRanges(coveringHours(night)), "0-6,22-23");
  assert.equal(hourRanges(coveringHours(nightWindow("22:30", "06:30"))), "0-6,22-23");
  assert.equal(hourRanges(coveringHours(early)), "1-4");
  assert.equal(hourRanges([3]), "3");
});

test("scheduler tick: inside the window it runs nightshift tick and logs the result", async () => {
  const ctx = tickSetup({ argv: ["--start", "22:00", "--hours", "2", "--exit-when-idle"], now: at(23, 30) });
  assert.equal(await ctx.run(), 0);
  assert.deepEqual(ctx.calls, [["--hours", "2", "--exit-when-idle"]]);
  assert.match(ctx.log(), /scheduler\.tick \{"window":"22:00-07:00","integrations":"fake","args":\["--hours","2","--exit-when-idle"\],"code":0\}/);

  const early = tickSetup({ now: at(6, 59) });
  assert.equal(await early.run(), 0);
  assert.deepEqual(early.calls, [[]], "06:59 is still inside the default 22:00-07:00 window");

  const busy = tickSetup({ tick: () => 3 });
  assert.equal(await busy.run(), 3, "the tick's own exit code is passed on");
  assert.match(busy.io.lines.err.join("\n"), /"code":3/);
});

test("scheduler tick: outside the window nothing starts (a run there would last until the next night's end)", async () => {
  for (const now of [at(7), at(13), at(21, 59)]) {
    const ctx = tickSetup({ now });
    assert.equal(await ctx.run(), 0);
    assert.deepEqual(ctx.calls, []);
    assert.match(ctx.log(), /scheduler\.outside_window \{"at":"\d\d:\d\d","window":"22:00-07:00"\}/);
  }
  const custom = tickSetup({ argv: ["--start", "01:00"], env: { NIGHT_WINDOW_END: "05:00" }, now: at(23) });
  assert.equal(await custom.run(), 0);
  assert.deepEqual(custom.calls, []);
});

test("scheduler tick: invalid arguments exit 2 without ticking", async () => {
  for (const argv of [["--start", "25:00"], ["--bogus"], ["extra"], ["--hours", "0"], ["--hours", "x"]]) {
    const ctx = tickSetup({ argv });
    assert.equal(await ctx.run(), 2, argv.join(" "));
    assert.deepEqual(ctx.calls, []);
    assert.match(ctx.io.lines.err.join("\n"), /Usage: node scripts\/scheduler\/tick\.mjs/);
  }
  const empty = tickSetup({ argv: ["--start", "07:00"] });
  assert.equal(await empty.run(), 2);
  assert.match(empty.log(), /scheduler\.window_invalid .*window is empty/);
  const noon = tickSetup({ argv: ["--start", "10:00"], env: { NIGHT_WINDOW_END: "14:00" } });
  assert.equal(await noon.run(), 2);

  const help = tickSetup({ argv: ["--help"] });
  assert.equal(await help.run(), 0);
  assert.deepEqual(help.calls, []);
});

test("scheduler tick: bad settings and integrations that cannot start are logged, and nothing ticks", async () => {
  const config = tickSetup({ env: { NIGHTSHIFT_INTEGRATIONS: "live" } });
  assert.equal(await config.run(), 1);
  assert.deepEqual(config.calls, []);
  assert.match(config.log(), /scheduler\.config_invalid .*"fake\\" or \\"real\\"/);

  const real = tickSetup({ env: { NIGHTSHIFT_INTEGRATIONS: "real", GITHUB_TOKEN: "test-token-value" } });
  assert.equal(await real.run(), 1);
  assert.deepEqual(real.calls, []);
  const line = real.log();
  assert.match(line, /scheduler\.preflight_failed \{"integrations":"real","error":"The real integrations cannot start:/);
  assert.match(line, /SONAR_TOKEN is not set/);
  assert.ok(!line.includes("test-token-value"), "no secret value is logged");

  const runsDir = tickSetup({ env: { NIGHTSHIFT_RUNS_DIR: "elsewhere" } });
  assert.equal(await runsDir.run(), 0);
  assert.ok(existsSync(join(runsDir.cwd, "elsewhere", "scheduler.log")), "the log follows NIGHTSHIFT_RUNS_DIR");
});

test("scheduler tick: a tick that throws is logged and exits 1", async () => {
  const ctx = tickSetup({
    tick: () => {
      throw new Error("spawn failed");
    }
  });
  assert.equal(await ctx.run(), 1);
  assert.match(ctx.log(), /scheduler\.tick_failed \{"error":"spawn failed"\}/);
});

test("scheduler install: Windows task and crontab entry, with quoted paths that have spaces and quotes", () => {
  const window = nightWindow("22:00", "07:00");
  const task = windowsTask({ nodePath: String.raw`C:\Program Files\nodejs\node.exe`, repoRoot: String.raw`C:\Users\O'Brien\Night Shift 2`, window, every: 15, name: "NightCrew tick" });
  assert.equal(task[0], String.raw`$action = New-ScheduledTaskAction -Execute '"C:\Program Files\nodejs\node.exe"' -Argument '"C:\Users\O''Brien\Night Shift 2\scripts\scheduler\tick.mjs" --start 22:00' -WorkingDirectory 'C:\Users\O''Brien\Night Shift 2'`);
  assert.equal(task[1], "$trigger = New-ScheduledTaskTrigger -Daily -At '22:00'");
  assert.match(task[2], /-RepetitionInterval \(New-TimeSpan -Minutes 15\) -RepetitionDuration \(New-TimeSpan -Minutes 540\)\)\.Repetition$/);
  assert.match(task[4], /^Register-ScheduledTask -TaskName 'NightCrew tick' -Action \$action -Trigger \$trigger -Settings \$settings/);

  assert.equal(
    cronEntry({ nodePath: "/usr/bin/node", repoRoot: "/home/o'brien/night shift 100%", window, every: 15 }),
    String.raw`*/15 0-6,22-23 * * * '/usr/bin/node' '/home/o'\''brien/night shift 100\%/scripts/scheduler/tick.mjs' --start 22:00`
  );
  assert.match(cronEntry({ nodePath: "/n", repoRoot: "/r", window: nightWindow("01:00", "05:00"), every: 60 }), /^0 1-4 \* \* \* /);
  assert.equal(powershellQuote("a'b"), "'a''b'");
  assert.equal(shellQuote("a'b"), String.raw`'a'\''b'`);
});

test("scheduler install: prints this machine's schedule and installs nothing", () => {
  const cwd = tempDir("nightshift-install-");
  const io = sink();
  const repoRoot = String.raw`C:\Work\Night Shift 2`;
  assert.equal(runInstall({ argv: ["--start", "23:00", "--every", "20"], env: { NIGHT_WINDOW_END: "06:00" }, cwd, platform: "win32", nodePath: String.raw`C:\node\node.exe`, repoRoot, out: io.out, err: io.err }), 0);
  const text = io.lines.out.join("\n");
  assert.match(text, /^Night window: 23:00 to 06:00 \(420 minutes\), a tick every 20 minutes\./);
  assert.match(text, /Nothing has been installed\./);
  assert.match(text, /-RepetitionDuration \(New-TimeSpan -Minutes 420\)/);
  assert.match(text, /Unregister-ScheduledTask -TaskName 'NightCrew tick' -Confirm:\$false/);
  assert.match(text, /Note: NIGHTSHIFT_INTEGRATIONS is fake/);

  const cron = sink();
  const synced = { NIGHTSHIFT_STATE_DIR: "/home/me/OneDrive/state" };
  assert.equal(runInstall({ argv: ["--platform", "cron"], env: synced, cwd, platform: "linux", nodePath: "/usr/bin/node", repoRoot: "/srv/nightcrew", out: cron.out, err: cron.err }), 0);
  const cronText = cron.lines.out.join("\n");
  assert.ok(cronText.includes(`${CRON_MARKER}\n*/15 0-6,22-23 * * * '/usr/bin/node' '/srv/nightcrew/scripts/scheduler/tick.mjs' --start 22:00`));
  assert.match(cronText, /inside OneDrive/);

  const linuxDefault = sink();
  runInstall({ env: {}, cwd, platform: "linux", nodePath: "/n", repoRoot: "/r", out: linuxDefault.out, err: linuxDefault.err });
  assert.match(linuxDefault.lines.out.join("\n"), /crontab -e/, "cron is the default off Windows");
});

test("scheduler install: invalid arguments exit 2 and unreadable settings exit 1", () => {
  const cwd = tempDir("nightshift-install-");
  const call = (argv, env = {}) => {
    const io = sink();
    const code = runInstall({ argv, env, cwd, platform: "win32", nodePath: "node", repoRoot: "C:\\r", out: io.out, err: io.err });
    return { code, err: io.lines.err.join("\n"), out: io.lines.out.join("\n") };
  };
  for (const argv of [["--every", "7"], ["--every", "120"], ["--platform", "mac"], ["--name", String.raw`a\b`], ["--start", "9pm"], ["--bogus"]]) {
    assert.equal(call(argv).code, 2, argv.join(" "));
  }
  assert.match(call(["--every", "7"]).err, /--every must be a divisor of 60/);
  assert.match(call(["--start", "07:00"]).err, /window is empty/);
  const bad = call([], { NIGHT_WINDOW_END: "25:00" });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /settings cannot be read: NIGHT_WINDOW_END/);
  assert.match(call(["--help"]).out, /^Usage: node scripts\/scheduler\/install\.mjs/);
});

test("scheduler tick end to end: the script starts tonight's run in the background from the repository root", { timeout: 120_000 }, async (t) => {
  const now = new Date();
  const minute = now.getHours() * 60 + now.getMinutes();
  if (minute >= 718 && minute <= 721) return t.skip("too close to noon, where the night id changes");
  const dir = tempDir("nightshift-scheduler-e2e-");
  const env = {
    ...process.env,
    NIGHTSHIFT_INTEGRATIONS: "fake",
    OMEGA_MODEL: "offline",
    NIGHTSHIFT_STATE_DIR: join(dir, "state"),
    NIGHTSHIFT_RUNS_DIR: join(dir, "runs"),
    NIGHTSHIFT_FAKE_DIR: join(dir, "state", "fake"),
    NIGHT_WINDOW_END: "11:59",
    MAX_ITEMS_PER_NIGHT: "10",
    MAX_TIRION_ATTEMPTS: "3",
    MAX_FAILURES_PER_ISSUE: "2",
    MAX_DIFF_LINES: "200",
    FAKE_TIRION_DELAY_MS: "0",
    FAKE_GATE_PENDING_CHECKS: "0"
  };
  // A window from noon to 11:59 contains every minute but one, so this tick is inside it.
  const child = spawn(process.execPath, [TICK_SCRIPT, "--start", "12:00", "--hours", "1", "--exit-when-idle"], { cwd: dir, env, windowsHide: true });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  const code = await new Promise((done) => child.once("exit", done));
  assert.equal(code, 0, stdout);
  assert.match(stdout, /started run in the background/);

  const ledgerFile = join(dir, "state", "nights", nightIdFor(now), "ledger.json");
  const deadline = Date.now() + 90_000;
  let ledger;
  while (Date.now() < deadline) {
    ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, "utf8")) : undefined;
    if (ledger?.processes?.[0]?.endedAt) break;
    await new Promise((done) => setTimeout(done, 200));
  }
  assert.equal(ledger?.processes?.[0]?.endReason, "idle", "the background run finished its night");
  assert.deepEqual(outcomesByFile(ledger.items), EXPECTED_NIGHT);
  assert.match(readFileSync(join(dir, "runs", "scheduler.log"), "utf8"), /scheduler\.tick .*"code":0/);
});
