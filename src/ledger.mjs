import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./fs-atomic.mjs";

export const ITEM_STATUS = Object.freeze({
  queued: "queued",
  inProgress: "in_progress",
  passed: "passed",
  failed: "failed",
  rejected: "rejected",
  needsHuman: "needs_human"
});

const TERMINAL = new Set([ITEM_STATUS.passed, ITEM_STATUS.failed, ITEM_STATUS.rejected, ITEM_STATUS.needsHuman]);

export function isTerminal(status) {
  return TERMINAL.has(status);
}

/** Where everything durable about one night lives. */
export function nightStateDir(stateDir, nightId) {
  return join(stateDir, "nights", nightId);
}

/**
 * The night's ledger: every work item, every attempt and its outcome, every plan round and every
 * process start. It is the high-level progress record a restarted process reads to decide what is
 * left; finished items are never worked on again. Saved atomically after every change.
 */
export class Ledger {
  constructor(file, data) {
    this.file = file;
    this.data = data;
  }

  static open(stateDir, nightId, now = new Date()) {
    const file = join(nightStateDir(stateDir, nightId), "ledger.json");
    if (existsSync(file)) return new Ledger(file, JSON.parse(readFileSync(file, "utf8")));
    const at = now.toISOString();
    return new Ledger(file, { nightId, createdAt: at, updatedAt: at, processes: [], planRounds: [], items: [] });
  }

  save(now = new Date()) {
    this.data.updatedAt = now.toISOString();
    writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
  }

  get items() {
    return this.data.items;
  }

  item(id) {
    const found = this.data.items.find((entry) => entry.id === id);
    if (!found) throw new RangeError(`No work item ${id} in night ${this.data.nightId}.`);
    return found;
  }

  recordProcessStart({ pid, logFile, deadline, takeover }, now = new Date()) {
    const resumed = this.data.processes.length > 0;
    this.data.processes.push({ pid, startedAt: now.toISOString(), logFile, deadline, resumed, takeover: Boolean(takeover) });
    this.save(now);
    return resumed;
  }

  recordProcessEnd(reason, now = new Date()) {
    const current = this.data.processes.at(-1);
    if (current) Object.assign(current, { endedAt: now.toISOString(), endReason: reason });
    this.save(now);
  }

  /** Issue keys already planned on this night, whatever became of them. */
  knownIssueKeys() {
    return new Set(this.data.items.flatMap((entry) => entry.issueKeys));
  }

  /** The plan round still to be finished (its workflow was interrupted), if any. */
  openPlanRound() {
    return this.data.planRounds.find((round) => round.status === "running");
  }

  startPlanRound(candidates, now = new Date()) {
    const round = { n: this.data.planRounds.length + 1, status: "running", startedAt: now.toISOString(), candidates };
    this.data.planRounds.push(round);
    this.save(now);
    return round;
  }

  finishPlanRound(n, { items, skipped, scoutFallback }, now = new Date()) {
    const round = this.data.planRounds.find((entry) => entry.n === n);
    Object.assign(round, { status: "done", endedAt: now.toISOString(), selected: items.map((entry) => entry.id), skipped, scoutFallback });
    delete round.candidates;
    for (const entry of items) this.data.items.push({ status: ITEM_STATUS.queued, ...entry, planRound: n, attempts: [] });
    this.save(now);
  }

  /** The first item that still has work left, in plan order. */
  nextItem() {
    return this.data.items.find((entry) => !isTerminal(entry.status));
  }

  /** The item's attempt that was started and never recorded as finished, if any. */
  openAttempt(itemId) {
    return this.item(itemId).attempts.find((attempt) => attempt.status === "running");
  }

  startAttempt(itemId, findings, now = new Date()) {
    const entry = this.item(itemId);
    const attempt = { n: entry.attempts.length + 1, status: "running", startedAt: now.toISOString(), findings };
    entry.attempts.push(attempt);
    entry.status = ITEM_STATUS.inProgress;
    this.save(now);
    return attempt;
  }

  finishAttempt(itemId, n, outcome, now = new Date()) {
    const attempt = this.item(itemId).attempts.find((entry) => entry.n === n);
    Object.assign(attempt, outcome, { endedAt: now.toISOString() });
    this.save(now);
    return attempt;
  }

  settleItem(itemId, status, details = {}, now = new Date()) {
    Object.assign(this.item(itemId), details, { status, settledAt: now.toISOString() });
    this.save(now);
  }

  /** Items planned tonight, whatever became of them: they count against MAX_ITEMS_PER_NIGHT. */
  plannedCount() {
    return this.data.items.length;
  }
}
