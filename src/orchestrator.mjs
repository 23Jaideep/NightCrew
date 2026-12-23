import { join } from "node:path";
import process from "node:process";
import { createGatekeeper } from "./agents/gatekeeper.mjs";
import { createScout, parseScoutPlan, scoutPrompt } from "./agents/scout.mjs";
import { itemBranch } from "./contracts.mjs";
import { ITEM_STATUS, Ledger, nightStateDir } from "./ledger.mjs";
import { acquireLock } from "./lock.mjs";
import { OutcomeMemory } from "./memory.mjs";
import { createModel } from "./model.mjs";
import { groupIssues } from "./planner.mjs";
import { writeMorningReport } from "./report.mjs";
import { nightRunsDir } from "./run-log.mjs";
import { attemptOutcome, createItemTools, itemWorkflow } from "./workflows/item-workflow.mjs";
import { parsePlanTool, planWorkflow } from "./workflows/plan-workflow.mjs";
import { NightRunner, firstStepError } from "./workflows/runner.mjs";

const MINUTE_MS = 60 * 1000;

/** Sleeps `ms`, waking early when `signal` aborts. */
export function interruptibleSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function prBody(item) {
  const issues = item.issues.map((issue) => `- \`${issue.key}\` line ${issue.line ?? "?"}: ${issue.message}`).join("\n");
  return [
    `Automated fix for SonarQube rule \`${item.rule}\` in \`${item.file}\`, made by Tirion overnight and checked by the Night Shift Gatekeeper.`,
    "",
    "Issues:",
    issues,
    "",
    "Brief given to Tirion:",
    "",
    item.brief
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n"),
    "",
    "This PR stays a draft until tests, Sonar lint, the scope check and the SonarQube Cloud quality gate pass. It is never merged automatically."
  ].join("\n");
}

function gateFindings(gate) {
  const failed = (gate?.conditions ?? []).filter((condition) => condition.status === "ERROR");
  const findings = failed.map((condition) => `SonarQube quality gate: ${condition.metric} is ${condition.actual ?? "?"} (threshold ${condition.threshold ?? "?"}).`);
  return findings.length > 0 ? findings : ["The SonarQube Cloud quality gate failed."];
}

/**
 * One night of work: plan with Scout, hand each item to Tirion, review with Gatekeeper, gate on
 * SonarQube, record everything, repeat until the deadline. Safe to kill at any point: a restart with
 * the same night id continues from the ledger and the saved workflow checkpoints.
 */
export class NightShift {
  constructor({ config, integrations, nightId, deadline, log, exitWhenIdle = false, signal, now = () => new Date(), sleep = interruptibleSleep }) {
    Object.assign(this, { config, integrations, nightId, deadline, log, exitWhenIdle, signal, now, sleep });
    this.nightDir = nightStateDir(config.stateDir, nightId);
    this.runsDir = nightRunsDir(config.runsDir, nightId);
    this.ledger = Ledger.open(config.stateDir, nightId, now());
    this.memory = new OutcomeMemory(config.stateDir);
    const model = createModel(config.model);
    this.scout = createScout(model.id);
    this.gatekeeper = createGatekeeper(model.id);
    this.runner = new NightRunner({ nightDir: this.nightDir, model, log });
    this.tools = createItemTools({
      integrations,
      transcriptsDir: join(this.runsDir, "tirion"),
      gate: { timeoutMs: config.gateTimeoutMinutes * MINUTE_MS, pollMs: config.gatePollSeconds * 1000 }
    });
    this.lastScanAt = 0;
  }

  get stopping() {
    return Boolean(this.signal?.aborted);
  }

  /** Runs the night until the deadline, a stop signal, or (with `exitWhenIdle`) an empty queue. */
  async run() {
    const lock = acquireLock(join(this.nightDir, "nightshift.lock"));
    if (!lock) {
      this.log.write("night.locked", { night: this.nightId });
      return { status: "locked", nightId: this.nightId };
    }
    const resumed = this.ledger.recordProcessStart(
      { pid: process.pid, logFile: this.log.file, deadline: this.deadline.toISOString(), takeover: lock.previous },
      this.now()
    );
    this.log.write(resumed ? "night.resumed" : "night.started", {
      night: this.nightId,
      pid: process.pid,
      deadline: this.deadline.toISOString(),
      model: this.config.model,
      integrations: this.integrations.kind ?? this.config.integrations,
      previousLock: lock.previous ?? null
    });

    let reason = "deadline";
    try {
      reason = await this.#loop();
      return { status: reason, nightId: this.nightId, report: this.#report().markdownFile };
    } catch (error) {
      reason = "error";
      this.log.write("night.error", { error: error.message });
      throw error;
    } finally {
      this.ledger.recordProcessEnd(reason, this.now());
      this.log.write("night.stopped", { night: this.nightId, reason });
      this.#report();
      lock.release();
    }
  }

  async #loop() {
    for (;;) {
      const ended = await this.#step();
      if (ended) return ended;
    }
  }

  /** One turn of the night loop. Returns why the night ends, or undefined to keep going. */
  async #step() {
    if (this.stopping) return "stopped";
    if (this.now() >= this.deadline) return "deadline";

    const openRound = this.ledger.openPlanRound();
    if (openRound) return (await this.#finishPlanRound(openRound)) === "drained" ? "stopped" : undefined;

    const item = this.ledger.nextItem();
    if (item) {
      if ((await this.#workItem(item)) === "drained") return "stopped";
      this.#report();
      return undefined;
    }
    if (this.#scanDue()) {
      const planned = await this.#planRound();
      if (planned === "drained") return "stopped";
      if (planned > 0) return undefined;
    }
    if (this.exitWhenIdle) return "idle";
    await this.#idle();
    return undefined;
  }

  #agentItemCount() {
    return this.ledger.items.filter((entry) => !entry.humanOnly).length;
  }

  #budgetLeft() {
    return Math.max(0, this.config.maxItemsPerNight - this.#agentItemCount());
  }

  #scanDue() {
    return this.now().getTime() - this.lastScanAt >= this.config.rescanMinutes * MINUTE_MS;
  }

  async #idle() {
    const nextScan = this.lastScanAt + this.config.rescanMinutes * MINUTE_MS;
    const wakeAt = Math.min(nextScan, this.deadline.getTime());
    this.log.write("night.idle", { until: new Date(wakeAt).toISOString(), budgetLeft: this.#budgetLeft() });
    await this.sleep(Math.max(0, wakeAt - this.now().getTime()), this.signal);
  }

  /** Scans Sonar for issues not yet handled and starts a plan round for them. Returns the items planned. */
  async #planRound() {
    this.lastScanAt = this.now().getTime();
    const issues = await this.integrations.sonar.listOpenIssues();
    const exhausted = await this.memory.exhaustedIssueKeys(this.config.maxFailuresPerIssue);
    const exclude = new Set([...this.ledger.knownIssueKeys(), ...exhausted]);
    const groups = groupIssues(issues, { exclude });
    const human = groups.filter((group) => group.humanOnly);
    const candidates = this.#budgetLeft() > 0 ? groups.filter((group) => !group.humanOnly).slice(0, this.config.maxCandidates) : [];
    this.log.write("plan.scanned", { openIssues: issues.length, excluded: exclude.size, candidates: candidates.length, humanOnly: human.length, budgetLeft: this.#budgetLeft() });
    if (candidates.length === 0 && human.length === 0) return 0;

    const round = this.ledger.startPlanRound({ agent: candidates, human, limit: this.#budgetLeft(), history: await this.memory.ruleHistory() }, this.now());
    return this.#finishPlanRound(round);
  }

  async #finishPlanRound(round) {
    const { agent: candidates, human, limit, history } = round.candidates;
    let plan = { fallback: false, items: [], skipped: [] };
    if (candidates.length > 0 && limit > 0) {
      const out = await this.runner.runOrResume(`plan-r${round.n}`, {
        workflow: planWorkflow(this.scout),
        input: { prompt: scoutPrompt({ candidates, history, limit }), candidates, limit },
        tools: [parsePlanTool],
        agents: [this.scout],
        drain: this.signal
      });
      if (out.status === "waiting") return "drained";
      if (out.status === "succeeded") {
        plan = out.recovered ? out.output.parse_plan.content : out.output;
      } else {
        this.log.write("plan.scout_failed", { round: round.n, error: firstStepError(out) });
        plan = parseScoutPlan("", candidates, limit);
      }
    }
    const items = [
      ...plan.items.map((candidate) => this.#ledgerItem(candidate, ITEM_STATUS.queued)),
      ...human.map((candidate) => ({
        ...this.#ledgerItem(candidate, ITEM_STATUS.needsHuman),
        reason: `Security-sensitive ${candidate.type}: fixing it unattended is not allowed; a person must review it.`
      }))
    ];
    this.ledger.finishPlanRound(round.n, { items, skipped: plan.skipped, scoutFallback: plan.fallback }, this.now());
    this.log.write("plan.done", { round: round.n, planned: plan.items.map((entry) => entry.id), humanOnly: human.map((entry) => entry.id), skipped: plan.skipped, scoutFallback: plan.fallback });
    for (const entry of items.filter((candidate) => candidate.status === ITEM_STATUS.needsHuman)) {
      await this.memory.record({ nightId: this.nightId, item: entry, status: entry.status, reason: entry.reason });
    }
    return plan.items.length;
  }

  #ledgerItem(candidate, status) {
    const entry = { ...candidate, brief: candidate.brief ?? null, branch: itemBranch(this.nightId, candidate.id), status };
    delete entry.rank;
    return entry;
  }

  async #workItem(item) {
    let attempt = this.ledger.openAttempt(item.id);
    if (attempt) {
      this.log.write("item.resuming_attempt", { item: item.id, attempt: attempt.n });
    } else {
      const findings = item.attempts.at(-1)?.nextFindings ?? [];
      attempt = this.ledger.startAttempt(item.id, findings, this.now());
      this.log.write("item.attempt_started", { item: item.id, attempt: attempt.n, rule: item.rule, file: item.file, findings });
    }

    const out = await this.runner.runOrResume(`${item.id}-a${attempt.n}`, {
      workflow: itemWorkflow(this.gatekeeper),
      input: {
        itemId: item.id,
        attempt: attempt.n,
        branch: item.branch,
        brief: item.brief,
        findings: attempt.findings,
        allowedFiles: [item.file],
        maxDiffLines: this.config.maxDiffLines,
        title: `fix(sonar): ${item.rule} in ${item.file}`,
        prBody: prBody(item)
      },
      tools: this.tools,
      agents: [this.gatekeeper],
      drain: this.signal
    });

    if (out.status === "waiting") {
      this.log.write("item.drained", { item: item.id, attempt: attempt.n });
      return "drained";
    }
    if (out.status !== "succeeded") {
      const error = firstStepError(out);
      this.ledger.finishAttempt(item.id, attempt.n, { status: "error", error, nextFindings: [`The previous attempt stopped with an error: ${error}`] }, this.now());
      this.log.write("item.attempt_error", { item: item.id, attempt: attempt.n, error });
      return this.#retryOrFail(item, `Attempt ${attempt.n} stopped with an error: ${error}`);
    }
    return this.#route(item, attempt, attemptOutcome(out.output));
  }

  async #route(item, attempt, outcome) {
    const { verdict, reason, gate, pr } = outcome;
    let nextFindings = outcome.findings;
    if (verdict === "approve" && gate?.status === "failed") nextFindings = gateFindings(gate);

    this.ledger.finishAttempt(
      item.id,
      attempt.n,
      {
        status: "done",
        worktreePath: outcome.worktreePath ?? null,
        verdict,
        reason,
        fix: outcome.fix && { status: outcome.fix.status, commitSha: outcome.fix.commitSha ?? null, summary: outcome.fix.summary, reused: Boolean(outcome.fix.reused) },
        verification: outcome.verification && { passed: outcome.verification.passed, tests: outcome.verification.tests.summary, lintIssues: outcome.verification.lint.issues.length, scopeViolations: outcome.verification.scope.violations, guardFindings: outcome.verification.guards?.findings ?? [] },
        pr: pr ? { number: pr.number, url: pr.url } : null,
        gate: gate ? { status: gate.status, timedOut: Boolean(gate.timedOut), conditions: gate.conditions, url: gate.url ?? null } : null,
        nextFindings
      },
      this.now()
    );
    this.log.write("item.attempt_done", { item: item.id, attempt: attempt.n, verdict, gate: gate?.status ?? null, pr: pr?.number ?? null });

    const prRef = pr ? { pr: { number: pr.number, url: pr.url } } : {};
    if (verdict === "approve" && gate?.status === "passed" && outcome.finalized) {
      return this.#settle(item, ITEM_STATUS.passed, { ...prRef, gate: { status: gate.status, url: gate.url ?? null }, reason: "All checks and the SonarQube Cloud quality gate passed; waiting for human approval." });
    }
    if (verdict === "approve" && gate?.timedOut) {
      return this.#settle(item, ITEM_STATUS.needsHuman, { ...prRef, reason: `The SonarQube Cloud gate did not report within ${this.config.gateTimeoutMinutes} minutes; the PR stays a draft.` });
    }
    if (verdict === "approve") return this.#retryOrFail(item, "The SonarQube Cloud quality gate failed.", prRef);
    if (verdict === "retry") return this.#retryOrFail(item, reason || "Gatekeeper asked for another attempt.", prRef);
    if (verdict === "reject") return this.#settle(item, ITEM_STATUS.rejected, { ...prRef, reason: reason || "Gatekeeper rejected the change." });
    return this.#settle(item, ITEM_STATUS.needsHuman, { ...prRef, reason: reason || "Gatekeeper asked for a human decision." });
  }

  async #retryOrFail(item, reason, details = {}) {
    const current = this.ledger.item(item.id);
    if (current.attempts.length < this.config.maxAttempts) {
      this.log.write("item.retry", { item: item.id, after: current.attempts.length, reason });
      return "retry";
    }
    return this.#settle(item, ITEM_STATUS.failed, { ...details, reason: `${reason} (gave up after ${current.attempts.length} attempts)` });
  }

  async #settle(item, status, details) {
    this.ledger.settleItem(item.id, status, details, this.now());
    this.log.write("item.settled", { item: item.id, status, reason: details.reason, pr: details.pr?.number ?? null });
    await this.memory.record({ nightId: this.nightId, item: this.ledger.item(item.id), status, reason: details.reason });
    // The branch (and its PR) stay; only the local checkout is removed.
    const path = this.ledger.item(item.id).attempts.findLast((attempt) => attempt.worktreePath)?.worktreePath;
    if (path) {
      await this.integrations.git.removeWorktree({ path }).catch((error) => {
        this.log.write("item.cleanup_failed", { item: item.id, error: error.message });
      });
    }
    return status;
  }

  #report() {
    return writeMorningReport(this.config.runsDir, this.ledger.data);
  }
}
