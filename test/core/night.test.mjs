import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadConfig } from "../../src/config.mjs";
import { GATE_PASSED_LABEL } from "../../src/contracts.mjs";
import { createFakeIntegrations } from "../../src/integrations/fake/index.mjs";
import { NightShift } from "../../src/orchestrator.mjs";
import { RunLog } from "../../src/run-log.mjs";
import { EXPECTED_NIGHT, outcomesByFile, tempDir } from "./fixtures.mjs";

const HOUR_MS = 60 * 60 * 1000;

function setup(env = {}) {
  const config = loadConfig({ env, cwd: tempDir() });
  return { config, integrations: createFakeIntegrations({ dir: config.fakeDir }) };
}

function nightShift(ctx, { nightId = "n1", signal, echo } = {}) {
  const log = new RunLog(ctx.config.runsDir, nightId, { echo });
  const deadline = new Date(Date.now() + HOUR_MS);
  return new NightShift({ config: ctx.config, integrations: ctx.integrations, nightId, deadline, log, exitWhenIdle: true, signal });
}

test("a whole night: Scout plans, Tirion fixes, Gatekeeper and the gate decide", { timeout: 120_000 }, async () => {
  const ctx = setup();
  const shift = nightShift(ctx);
  const result = await shift.run();

  assert.equal(result.status, "idle");
  assert.deepEqual(outcomesByFile(shift.ledger.items), EXPECTED_NIGHT);
  const world = ctx.integrations.world();
  assert.equal(world.tirionRuns.length, 9);
  assert.equal(world.prs.filter((pr) => pr.labels.includes(GATE_PASSED_LABEL) && !pr.draft).length, 4);
  assert.ok(world.prs.every((pr) => pr.state === "open"), "nothing is merged");

  const messages = shift.ledger.items.find((item) => item.file === "src/messages.js");
  assert.equal(messages.attempts[0].gate.status, "failed");
  assert.equal(messages.attempts[0].pr.number, messages.attempts[1].pr.number, "the retry reuses the open PR");

  const report = readFileSync(result.report, "utf8");
  assert.match(report, /Waiting for your approval: 4\*\*/);
});

test("a drained night resumes from its checkpoint without repeating finished steps", { timeout: 120_000 }, async () => {
  const ctx = setup();
  const stop = new AbortController();
  const first = nightShift(ctx, {
    signal: stop.signal,
    echo: (line) => {
      if (line.includes("workflow.step.finished") && line.includes('"node":"fix"')) stop.abort();
    }
  });
  assert.equal((await first.run()).status, "stopped");
  assert.ok(first.ledger.items.some((item) => item.attempts.some((attempt) => attempt.status === "running")), "an attempt was left open");
  assert.equal(ctx.integrations.world().tirionRuns.length, 1);

  const second = nightShift(ctx);
  assert.equal((await second.run()).status, "idle");
  assert.deepEqual(outcomesByFile(second.ledger.items), EXPECTED_NIGHT);
  assert.equal(ctx.integrations.world().tirionRuns.length, 9, "the finished Tirion call was not run again");
  assert.equal(second.ledger.data.processes.length, 2);
  assert.equal(second.ledger.data.processes[1].resumed, true);
  assert.match(readFileSync(second.log.file, "utf8"), /workflow\.resuming/);
});

test("issues that keep failing are not planned again on a later night", { timeout: 120_000 }, async () => {
  const ctx = setup({ MAX_FAILURES_PER_ISSUE: "1" });
  await nightShift(ctx, { nightId: "n1" }).run();
  const next = nightShift(ctx, { nightId: "n2" });
  await next.run();
  assert.ok(!next.ledger.items.some((item) => item.file === "src/legacy/report.js"));
  assert.equal(next.ledger.items.length, 5);
});
