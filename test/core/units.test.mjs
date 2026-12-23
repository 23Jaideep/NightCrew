import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decideVerdict } from "../../src/agents/gatekeeper.mjs";
import { parseScoutPlan } from "../../src/agents/scout.mjs";
import { loadConfig } from "../../src/config.mjs";
import { assertIntegrations, itemBranch, itemTrailerValue } from "../../src/contracts.mjs";
import { clip, dataBlock, extractJsonObject, readDataBlock } from "../../src/json-text.mjs";
import { acquireLock, lockIsHeld, readLock } from "../../src/lock.mjs";
import { assertNightId, nightDeadline, nightIdFor } from "../../src/night.mjs";
import { defaultBrief, fixGuidance, groupIssues } from "../../src/planner.mjs";
import { diffGuards } from "../../src/guards.mjs";
import { renderMorningReport, summarize } from "../../src/report.mjs";
import { tempDir } from "./fixtures.mjs";

const issue = (key, extra = {}) => ({ key, rule: "javascript:S1481", severity: "MAJOR", type: "CODE_SMELL", message: "m", file: "a.js", line: 1, ...extra });

test("config: defaults, overrides and validation", () => {
  const cwd = tempDir();
  const config = loadConfig({ env: {}, cwd });
  assert.equal(config.model, "offline");
  assert.equal(config.integrations, "fake");
  assert.equal(config.stateDir, join(cwd, "state"));
  assert.equal(config.maxAttempts, 3);
  assert.deepEqual(config.tirion.passEnv, []);

  const custom = loadConfig({ env: { NIGHT_WINDOW_END: "6:30", MAX_TIRION_ATTEMPTS: "5", TIRION_PASS_ENV: "A, B,", TARGET_REPO_DIR: "repo" }, cwd });
  assert.equal(custom.nightEnd, "06:30");
  assert.equal(custom.maxAttempts, 5);
  assert.deepEqual(custom.tirion.passEnv, ["A", "B"]);
  assert.equal(custom.target.repoDir, join(cwd, "repo"));
  assert.equal(config.target.testDir, undefined);
  assert.equal(config.tirion.outputSchema, false);
  const more = loadConfig({ env: { TARGET_TEST_DIR: ".\\frontend\\", TIRION_OUTPUT_SCHEMA: "ON" }, cwd });
  assert.equal(more.target.testDir, "frontend");
  assert.equal(more.tirion.outputSchema, true);
  for (const bad of ["../x", "C:\\x", "/x"]) assert.throws(() => loadConfig({ env: { TARGET_TEST_DIR: bad }, cwd }), /TARGET_TEST_DIR/);
  assert.throws(() => loadConfig({ env: { TIRION_OUTPUT_SCHEMA: "maybe" }, cwd }), /TIRION_OUTPUT_SCHEMA/);

  assert.throws(() => loadConfig({ env: { NIGHTSHIFT_INTEGRATIONS: "live" }, cwd }), /"fake" or "real"/);
  assert.throws(() => loadConfig({ env: { NIGHT_WINDOW_END: "25:00" }, cwd }), /NIGHT_WINDOW_END/);
  for (const bad of ["0", "2.5", "x"]) {
    assert.throws(() => loadConfig({ env: { MAX_TIRION_ATTEMPTS: bad }, cwd }), /MAX_TIRION_ATTEMPTS/);
  }
});

test("night: ids run noon to noon, deadlines, safe ids", () => {
  assert.equal(nightIdFor(new Date(2026, 11, 21, 23, 30)), "2026-12-21");
  assert.equal(nightIdFor(new Date(2026, 11, 22, 3, 0)), "2026-12-21");
  assert.equal(nightIdFor(new Date(2026, 11, 22, 13, 0)), "2026-12-22");
  const evening = new Date(2026, 11, 21, 22, 0);
  assert.deepEqual(nightDeadline(evening, { nightEnd: "07:00" }), new Date(2026, 11, 22, 7, 0));
  assert.deepEqual(nightDeadline(new Date(2026, 11, 22, 6, 0), { nightEnd: "07:00" }), new Date(2026, 11, 22, 7, 0));
  assert.deepEqual(nightDeadline(evening, { nightEnd: "07:00", hours: 2 }), new Date(2026, 11, 22, 0, 0));
  assert.equal(assertNightId("2026-12-21"), "2026-12-21");
  assert.throws(() => assertNightId("../etc"), /night id/);
});

test("planner: one rule in one file, at most 5 issues, security to humans, worst first", () => {
  const issues = [
    issue("A1"),
    issue("A2", { line: 9 }),
    issue("B1", { file: "b.js", rule: "javascript:S3776", severity: "CRITICAL" }),
    issue("S1", { file: "c.js", rule: "javascript:S2068", type: "VULNERABILITY", severity: "BLOCKER" }),
    ...Array.from({ length: 6 }, (_, index) => issue(`D${index}`, { file: "d.js", line: index }))
  ];
  const items = groupIssues(issues);
  assert.deepEqual(items.map((item) => item.file), ["c.js", "b.js", "a.js", "d.js", "d.js"]);
  assert.equal(items[0].humanOnly, true);
  assert.equal(items[1].humanOnly, false);
  assert.deepEqual(items[2].issueKeys, ["A1", "A2"]);
  assert.deepEqual(items.filter((item) => item.file === "d.js").map((item) => item.issueKeys.length), [5, 1]);
  assert.equal(groupIssues(issues)[2].id, items[2].id, "ids are stable");
  assert.ok(!groupIssues(issues, { exclude: new Set(["A1", "A2"]) }).some((item) => item.file === "a.js"));
  assert.match(defaultBrief(items[2]), /Change only a\.js/);
  assert.match(defaultBrief(items[2]), /- Remove the unused declaration/, "rule-specific guidance");
  assert.match(fixGuidance("typescript:S6845"), /keep tabIndex=\{0\}/);
  assert.doesNotMatch(fixGuidance("javascript:S9999"), /tabIndex=\{0\}, give/);
});

test("scout: the plan is checked against the candidates it was shown", () => {
  const candidates = groupIssues([issue("A1"), issue("B1", { file: "b.js" }), issue("C1", { file: "c.js" })]);
  const ids = candidates.map((candidate) => candidate.id);

  const fallback = parseScoutPlan("not json", candidates, 2);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.items.length, 2);

  const answer = {
    items: [{ id: "unknown", brief: "x" }, { id: ids[1], brief: " fix b " }, { id: ids[1] }, { id: ids[0] }, { id: ids[2] }],
    skipped: [{ id: ids[2], reason: "risky" }, { id: ids[1], reason: "chosen anyway" }]
  };
  const plan = parseScoutPlan(JSON.stringify(answer), candidates, 2);
  assert.equal(plan.fallback, false);
  assert.deepEqual(plan.items.map((item) => item.id), [ids[1], ids[0]]);
  assert.match(plan.items[0].brief, /^fix b\n\nRules for this fix:\n- Remove the unused declaration[^\n]*\n- Never silence/, "Scout's brief always gets the fix rules");
  assert.match(plan.items[1].brief, /Fix SonarQube rule/);
  assert.deepEqual(plan.skipped, [{ id: ids[2], reason: "risky" }]);
});

test("guards: fixes that silence a rule are caught from the diff", () => {
  const patch = (file, ...lines) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.join("\n")}`;
  assert.deepEqual(diffGuards(patch("a.tsx", "-  tabIndex={0}", "+  role=\"button\"", "+  tabIndex={0}")).findings, []);
  assert.match(diffGuards(patch("a.tsx", "-  tabIndex={0}")).findings[0], /keyboard focus .* was removed/);
  assert.match(diffGuards(patch("a.tsx", "-  tabIndex={0}", "+  tabIndex={-1}")).findings.join(), /tabIndex=-1/);
  assert.match(diffGuards(patch("a.ts", "+// eslint-disable-next-line sonarjs/x")).findings[0], /suppresses/);

  const root = tempDir();
  writeFileSync(join(root, "b.tsx"), "<div role=\"button\" tabIndex={0} />\n");
  writeFileSync(join(root, "c.tsx"), "<div role=\"button\" onKeyDown={k} />\n");
  assert.match(diffGuards(patch("b.tsx", "+  role=\"button\""), { root }).findings[0], /nothing handles activation/);
  assert.equal(diffGuards(patch("c.tsx", "+  role=\"button\""), { root }).passed, true);
});

test("gatekeeper: no approval while a check failed", () => {
  const passing = { passed: true, tests: { passed: true, summary: "ok" }, lint: { passed: true, issues: [] }, scope: { passed: true, violations: [] } };
  const failing = {
    passed: false,
    tests: { passed: true, summary: "ok" },
    lint: { passed: false, issues: [{ file: "a.js", line: 3, rule: "S1", message: "still bad" }] },
    scope: { passed: false, violations: ["b.js is outside the brief."] }
  };
  const fixed = { status: "succeeded", summary: "done" };

  assert.equal(decideVerdict('{"verdict":"approve","reason":"fine"}', { fix: fixed, verification: passing }).verdict, "approve");
  const overridden = decideVerdict('{"verdict":"approve"}', { fix: fixed, verification: failing });
  assert.equal(overridden.verdict, "retry");
  assert.equal(overridden.overridden, true);
  assert.deepEqual(overridden.findings, ["a.js:3 S1: still bad", "Scope: b.js is outside the brief."]);
  assert.equal(decideVerdict("Echo: hi", { fix: fixed, verification: passing }).verdict, "needs_human");
  assert.equal(decideVerdict('{"verdict":"merge"}', { fix: fixed, verification: passing }).verdict, "needs_human");
  const retry = decideVerdict('{"verdict":"retry","findings":["rename x"]}', { fix: { status: "failed", summary: "no" }, verification: passing });
  assert.deepEqual(retry.findings, ["rename x", "Tirion did not finish (failed): no"]);
  assert.equal(decideVerdict('{"verdict":"reject","reason":"wrong"}', { fix: fixed, verification: failing }).verdict, "reject");
  const guarded = { ...passing, passed: false, guards: { passed: false, findings: ["a.tsx: keyboard focus removed"] } };
  const blocked = decideVerdict('{"verdict":"approve"}', { fix: fixed, verification: guarded });
  assert.equal(blocked.verdict, "retry");
  assert.deepEqual(blocked.findings, ["Guard: a.tsx: keyboard focus removed"]);
  const noChange = decideVerdict('{"verdict":"reject","reason":"no commit"}', { fix: { status: "failed", summary: "cli error" }, verification: failing });
  assert.equal(noChange.verdict, "retry", "a run that made no change is retried, not rejected");
  assert.equal(noChange.overridden, true);
});

test("json-text helpers", () => {
  assert.deepEqual(extractJsonObject('Sure:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.equal(extractJsonObject("[1]"), undefined);
  assert.equal(extractJsonObject("{bad}"), undefined);
  assert.equal(extractJsonObject(42), undefined);
  assert.deepEqual(readDataBlock(`x\n${dataBlock({ b: [1] })}\ny`), { b: [1] });
  assert.equal(readDataBlock("none"), undefined);
  assert.equal(clip("abc", 5), "abc");
  assert.equal(clip("abcdef", 2), "ab\n[... 4 more characters cut]");
});

test("contracts: names and the startup check", () => {
  assert.equal(itemBranch("2026-12-21", "item-1"), "nightshift/2026-12-21/item-1");
  assert.equal(itemTrailerValue("item-1", 2), "item-1/a2");
  assert.throws(() => assertIntegrations({ sonar: { listOpenIssues() {} } }), /sonar\.getPullRequestGate, git\.prepareWorktree/);
});

test("lock: taken, released, and taken over from a dead process", () => {
  const file = join(tempDir(), "night.lock");
  assert.equal(readLock(file), undefined);
  assert.equal(lockIsHeld(file), false);

  const lock = acquireLock(file);
  assert.ok(lock);
  assert.equal(lock.previous, undefined);
  assert.equal(lockIsHeld(file), true);
  lock.release();
  assert.equal(readLock(file), undefined);

  writeFileSync(file, JSON.stringify({ pid: 2147483646, startedAt: "x", heartbeatAt: new Date().toISOString() }));
  assert.equal(lockIsHeld(file), false);
  const takeover = acquireLock(file);
  assert.equal(takeover.previous.pid, 2147483646);
  takeover.release();
});

test("report: summary and morning report", () => {
  const ledger = {
    nightId: "n1",
    updatedAt: "2026-12-22T06:00:00.000Z",
    processes: [
      { pid: 1, startedAt: "2026-12-21T22:00:00.000Z", logFile: "/runs/n1/a.log", resumed: false },
      { pid: 2, startedAt: "2026-12-21T23:00:00.000Z", endedAt: "2026-12-22T06:00:00.000Z", endReason: "deadline", logFile: "/runs/n1/b.log", resumed: true }
    ],
    planRounds: [{ n: 1, skipped: [{ id: "item-s", reason: "needs a design | decision" }] }],
    items: [
      { id: "item-p", status: "passed", rule: "r1", file: "a.js", issueKeys: ["K1"], attempts: [{ n: 1 }], pr: { number: 7, url: "u7" }, gate: { status: "passed" } },
      { id: "item-f", status: "failed", rule: "r2", file: "b.js", issueKeys: ["K2"], attempts: [{ n: 1 }, { n: 2 }], reason: "tests failed" },
      { id: "item-h", status: "needs_human", rule: "r3", file: "c.js", issueKeys: ["K3"], attempts: [], reason: "security" },
      { id: "item-q", status: "queued", rule: "r4", file: "d.js", issueKeys: ["K4"], attempts: [] }
    ]
  };
  const summary = summarize(ledger);
  assert.deepEqual(
    [summary.passed, summary.failed, summary.needsHuman, summary.pending, summary.attempts, summary.processStarts, summary.resumes, summary.crashesRecovered],
    [1, 1, 1, 1, 3, 2, 1, 1]
  );
  const markdown = renderMorningReport(ledger);
  assert.match(markdown, /\| \[#7\]\(u7\) \| r1 \| a\.js \| K1 \| 1 \| passed \|/);
  assert.match(markdown, /tirion\/item-f-a2\.jsonl/);
  assert.match(markdown, /needs a design \\\| decision/);
  assert.match(markdown, /\(killed, no clean stop\)/);
});
