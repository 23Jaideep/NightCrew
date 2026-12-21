#!/usr/bin/env node
/**
 * Pull-the-plug demo (cookbook recipe 39, end to end): start a night on the fake integrations,
 * kill the process with SIGKILL while Tirion is mid-fix, start it again, and show that it resumes
 * from disk and repeats only the Tirion call that was in flight.
 *
 *   npm run demo:crash               # writes to ./state-demo (git-ignored)
 *   npm run demo:crash -- --dir <d>
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
export const DEMO_NIGHT = "crash-demo";
const POLL_MS = 50;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function demoPaths(dir) {
  const state = join(dir, "state");
  const runs = join(dir, "runs");
  return {
    state,
    runs,
    fake: join(state, "fake"),
    world: join(state, "fake", "world.json"),
    ledger: join(state, "nights", DEMO_NIGHT, "ledger.json"),
    logs: join(runs, DEMO_NIGHT)
  };
}

/** Starts `nightshift run` as a child process with settings pinned, so the shell's .env cannot change the demo. */
function startNight(dir, tirionDelayMs) {
  const paths = demoPaths(dir);
  const env = {
    ...process.env,
    NIGHTSHIFT_INTEGRATIONS: "fake",
    OMEGA_MODEL: "offline",
    NIGHTSHIFT_STATE_DIR: paths.state,
    NIGHTSHIFT_RUNS_DIR: paths.runs,
    NIGHTSHIFT_FAKE_DIR: paths.fake,
    MAX_ITEMS_PER_NIGHT: "10",
    MAX_TIRION_ATTEMPTS: "3",
    MAX_FAILURES_PER_ISSUE: "2",
    MAX_DIFF_LINES: "200",
    FAKE_TIRION_DELAY_MS: String(tirionDelayMs),
    FAKE_GATE_PENDING_CHECKS: "0"
  };
  const args = [CLI, "run", "--night", DEMO_NIGHT, "--hours", "1", "--exit-when-idle", "--quiet"];
  const child = spawn(process.execPath, args, { cwd: dir, env, stdio: "ignore", windowsHide: true });
  const exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
  return { child, exited };
}

const tirionRuns = (dir) => readJson(demoPaths(dir).world)?.tirionRuns ?? [];
const runKey = (run) => `${run.itemId}/a${run.attempt}`;

/**
 * Runs the crash and the resume in `dir` (emptied first) and returns what happened. The first
 * process is killed once the `killAtTirionRun`-th Tirion call has started and not finished.
 */
export async function crashAndResume({ dir, killAtTirionRun = 3, tirionDelayMs = 2000, timeoutMs = 120_000 }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const paths = demoPaths(dir);

  const first = startNight(dir, tirionDelayMs);
  const started = Date.now();
  while (tirionRuns(dir).length < killAtTirionRun) {
    if (first.child.exitCode !== null) throw new Error("The night ended before the kill point was reached.");
    if (Date.now() - started > timeoutMs) {
      first.child.kill("SIGKILL");
      throw new Error("Timed out waiting for the kill point.");
    }
    await sleep(POLL_MS);
  }
  first.child.kill("SIGKILL");
  const crash = await first.exited;
  const atCrash = { ledger: readJson(paths.ledger), tirionRuns: tirionRuns(dir) };

  const second = startNight(dir, 0);
  const timer = setTimeout(() => second.child.kill("SIGKILL"), timeoutMs);
  const resume = await second.exited;
  clearTimeout(timer);

  const runs = tirionRuns(dir);
  const counts = new Map();
  for (const run of runs) counts.set(runKey(run), (counts.get(runKey(run)) ?? 0) + 1);
  const logs = existsSync(paths.logs) ? readdirSync(paths.logs).filter((name) => name.endsWith(".log")).sort((a, b) => a.localeCompare(b)) : [];

  return {
    dir,
    crash,
    resume,
    inFlight: runKey(atCrash.tirionRuns.at(-1)),
    atCrash,
    ledger: readJson(paths.ledger),
    tirionRuns: runs,
    repeated: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
    logs: logs.map((name) => join(paths.logs, name))
  };
}

function printResult(result) {
  const count = (status) => result.ledger.items.filter((item) => item.status === status).length;
  const open = result.atCrash.ledger.items.find((item) => item.attempts.some((attempt) => attempt.status === "running"));
  console.log(`crash:   night killed (signal ${result.crash.signal ?? "none"}, code ${result.crash.code}) during Tirion run ${result.inFlight}`);
  console.log(`on disk: ${result.atCrash.ledger.items.length} planned items; ${open?.id ?? "none"} had an unfinished attempt`);
  console.log(`resumed: exit ${result.resume.code}; process starts ${result.ledger.processes.length}, second one resumed: ${result.ledger.processes.at(-1).resumed ? "yes" : "no"}`);
  console.log(`repeated after the resume: ${result.repeated.join(", ") || "nothing"} (only the call that was in flight)`);
  console.log(`final:   passed ${count("passed")}, needs human ${count("needs_human")}, failed ${count("failed")}; Tirion runs ${result.tirionRuns.length}`);
  for (const file of result.logs) console.log(`log:     ${file}`);
  const resumedLines = readFileSync(result.logs.at(-1), "utf8")
    .split("\n")
    .filter((line) => /night\.resumed|workflow\.resuming|item\.resuming_attempt/.test(line));
  for (const line of resumedLines) console.log(`  ${line}`);
  console.log(`report:  ${join(demoPaths(result.dir).logs, "morning-report.md")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { dir: { type: "string", default: "state-demo" } } });
  try {
    printResult(await crashAndResume({ dir: resolve(values.dir) }));
  } catch (error) {
    console.error(`demo:crash: ${error.message}`);
    process.exitCode = 1;
  }
}
