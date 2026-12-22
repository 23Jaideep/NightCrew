import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileSubagentSessionStore } from "@future-agi/omega-core";
import { DEFAULT_FIX_SCHEMA, TIRION_SUPERVISOR_ID, createTirionAdapter } from "../../../src/integrations/real/tirion.mjs";
import { tempDir } from "../../core/fixtures.mjs";

const FAKE_TIRION = fileURLToPath(new URL("./fake-tirion.mjs", import.meta.url));
const ORIGINAL = "export const a = 1;\n";

// Omega encrypts the session store; give the tests a throwaway key instead of the user's ~/.omega one.
process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");

function run(cwd, ...args) {
  // The tests drive the git found on PATH on purpose, like the adapter does.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

const lf = (value) => value.replaceAll("\r\n", "\n");

/** A repository with one commit, a fake Tirion, and the arguments of one runFix call. */
function setup(t, mode, options = {}) {
  process.env.FAKE_TIRION_MODE = mode;
  const root = tempDir("nightshift-tirion-");
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  run(root, "init", "--quiet", "-b", "main", repo);
  writeFileSync(join(repo, "src/a.js"), ORIGINAL);
  run(repo, "add", "-A");
  run(repo, "commit", "--quiet", "-m", "initial");
  const sessionsFile = join(root, "state", "subagent-sessions.json");
  const tirion = createTirionAdapter({ sessionsFile, bin: process.execPath, binArgs: [FAKE_TIRION], passEnv: ["FAKE_TIRION_MODE"], ...options });
  t.after(() => tirion.dispose());
  const call = {
    itemId: "item-1",
    attempt: 2,
    path: repo,
    brief: "Fix SonarQube rule javascript:S1481 in src/a.js.",
    findings: ["src/a.js:3 javascript:S1481: still unused"],
    allowedFiles: ["src/a.js"],
    trailer: "item-1/a2",
    transcriptFile: join(root, "runs", "tirion", "item-1-a2.jsonl")
  };
  return { root, repo, sessionsFile, tirion, call, base: run(repo, "rev-parse", "HEAD") };
}

const transcript = (file) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("tirion: a successful run is committed with the item trailer, and Tirion sees no secrets", { timeout: 60_000 }, async (t) => {
  process.env.NIGHTSHIFT_TEST_SECRET = "do-not-leak";
  try {
    const { repo, tirion, call, base } = setup(t, "edit");
    writeFileSync(join(repo, "stray.txt"), "left by a killed run\n");

    const fix = await tirion.runFix(call);
    assert.equal(fix.status, "succeeded");
    assert.equal(fix.summary, "Removed the unused variable.");
    assert.deepEqual(fix.filesChanged, ["src/a.js"], "the killed run's leftovers were discarded first");
    assert.equal(fix.exitCode, 0);
    assert.equal(fix.commitSha, run(repo, "rev-parse", "HEAD"));
    assert.equal(run(repo, "rev-parse", "HEAD~1"), base);
    assert.equal(run(repo, "log", "-1", "--format=%(trailers:key=Nightshift-Item,valueonly)"), "item-1/a2");
    assert.equal(run(repo, "log", "-1", "--format=%an"), "Night Shift");
    assert.equal(run(repo, "status", "--porcelain"), "");

    const lines = transcript(call.transcriptFile);
    assert.deepEqual(lines.map((line) => line.type), ["nightshift.tirion_started", "fake.started", "fake.finished", "nightshift.tirion_finished"]);
    const { args, prompt, sawSecret } = lines[1].data;
    assert.equal(sawSecret, false, "only TIRION_PASS_ENV variables reach Tirion");
    const stem = call.transcriptFile.replace(/\.jsonl$/, "");
    assert.deepEqual(args.slice(0, 12), ["-C", repo, "--mode", "build", "--prompt", "-", "--format", "jsonl", "--result-file", `${stem}.result.json`, "--output-last-message", `${stem}.last-message.txt`]);
    assert.deepEqual(args.slice(12), ["--timeout", "1200", "--prompt-permission-mode", "allow-and-record"]);
    assert.match(prompt, /^Fix SonarQube rule javascript:S1481 in src\/a\.js\./);
    assert.match(prompt, /- src\/a\.js:3 javascript:S1481: still unused/);
    assert.match(prompt, /Change only these files: src\/a\.js\./);
    assert.match(prompt, /Do not commit, push/);
  } finally {
    delete process.env.NIGHTSHIFT_TEST_SECRET;
  }
});

test("tirion: --output-schema is passed only when a schema file is set, and its summary wins", { timeout: 60_000 }, async (t) => {
  const { tirion, call } = setup(t, "edit", { schemaFile: DEFAULT_FIX_SCHEMA });
  const fix = await tirion.runFix(call);
  assert.equal(fix.status, "succeeded");
  assert.equal(fix.summary, "Removed the unused variable.");
  const { args } = transcript(call.transcriptFile)[1].data;
  assert.deepEqual(args.slice(8, 10), ["--output-schema", `@${DEFAULT_FIX_SCHEMA}`]);
});

test("tirion: a run that changes nothing, or fails, leaves the worktree at its starting commit", { timeout: 60_000 }, async (t) => {
  const nothing = setup(t, "nochange");
  const unchanged = await nothing.tirion.runFix(nothing.call);
  assert.equal(unchanged.status, "failed");
  assert.match(unchanged.summary, /changed no file\. Nothing needed changing\./);
  assert.equal(unchanged.commitSha, undefined);
  assert.equal(run(nothing.repo, "rev-parse", "HEAD"), nothing.base);

  nothing.tirion.dispose();
  const broken = setup(t, "fail");
  const failed = await broken.tirion.runFix(broken.call);
  assert.equal(failed.status, "failed");
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.summary, "stopped at the step limit");
  assert.equal(run(broken.repo, "rev-parse", "HEAD"), broken.base);
  assert.equal(lf(readFileSync(join(broken.repo, "src/a.js"), "utf8")), ORIGINAL, "the half-made edit was discarded");
});

test("tirion: a commit Tirion made itself is redone with the trailer", { timeout: 60_000 }, async (t) => {
  const { repo, tirion, call, base } = setup(t, "selfcommit");
  const fix = await tirion.runFix(call);
  assert.equal(fix.status, "succeeded");
  assert.equal(run(repo, "rev-parse", "HEAD~1"), base, "one commit, not two");
  assert.equal(run(repo, "log", "-1", "--format=%(trailers:key=Nightshift-Item,valueonly)"), "item-1/a2");
});

test("tirion: a Tirion that never finishes is stopped and reported as timed out", { timeout: 60_000 }, async (t) => {
  const { repo, tirion, call, base } = setup(t, "hang", { timeoutSeconds: 1, graceSeconds: 0 });
  const fix = await tirion.runFix(call);
  assert.equal(fix.status, "timed_out");
  assert.equal(run(repo, "rev-parse", "HEAD"), base);
});

test("tirion: sessions a crashed process left running are swept, and settings are checked", { timeout: 60_000 }, async (t) => {
  const { sessionsFile, tirion, call } = setup(t, "edit");
  const now = new Date().toISOString();
  await new FileSubagentSessionStore(sessionsFile).save({
    id: "orphan",
    supervisorId: TIRION_SUPERVISOR_ID,
    supervisorProcessId: 2147483646,
    task: "an attempt that was killed",
    profileId: "tirion",
    profileName: "Tirion",
    runtime: "code-agent",
    status: "running",
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    budget: { maxDurationMs: 1000 }
  });

  assert.equal((await tirion.runFix(call)).status, "succeeded");
  const orphan = await new FileSubagentSessionStore(sessionsFile).get("orphan");
  assert.equal(orphan.status, "failed");
  assert.match(orphan.error, /restarted/);

  assert.throws(() => createTirionAdapter({}), /sessions file/);
  assert.throws(() => createTirionAdapter({ sessionsFile, schemaFile: join(tempDir(), "missing.json") }), /output schema is missing/);
});
