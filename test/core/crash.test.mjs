import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crashAndResume } from "../../scripts/demo-crash.mjs";
import { EXPECTED_NIGHT, outcomesByFile, tempDir } from "./fixtures.mjs";

test("a night killed with SIGKILL mid-fix resumes and repeats only the call in flight", { timeout: 300_000 }, async () => {
  const result = await crashAndResume({ dir: tempDir("nightshift-crash-") });

  assert.notEqual(result.crash.code, 0, "the first process was killed");
  const open = result.atCrash.ledger.items.find((item) => item.attempts.some((attempt) => attempt.status === "running"));
  assert.ok(open, "an attempt was in progress at the crash");

  assert.equal(result.resume.code, 0);
  assert.deepEqual(outcomesByFile(result.ledger.items), EXPECTED_NIGHT);
  assert.deepEqual(result.repeated, [result.inFlight], "only the Tirion call that was in flight ran twice");
  assert.equal(result.tirionRuns.length, 10);

  const [crashed, resumed] = result.ledger.processes;
  assert.equal(result.ledger.processes.length, 2);
  assert.equal(crashed.endedAt, undefined, "the killed process never stopped cleanly");
  assert.equal(resumed.resumed, true);
  assert.ok(resumed.takeover, "the dead process's lock was taken over");

  assert.equal(result.logs.length, 2, "one log file per process");
  const resumedLog = readFileSync(result.logs[1], "utf8");
  assert.match(resumedLog, /night\.resumed/);
  assert.match(resumedLog, /workflow\.resuming/);
});
