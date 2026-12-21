import { InMemoryMemoryStore } from "@future-agi/omega-memory";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./fs-atomic.mjs";

const TAG = "nightshift-outcome";
const VERSION = 1;

function reasonNote(reason) {
  return reason ? ` because ${reason}` : "";
}

/**
 * What the team remembers across nights: one episodic Omega memory record per settled work item.
 * Scout reads it to avoid issues that keep failing and to know which rules Tirion fixes well.
 *
 * The records live in an Omega `InMemoryMemoryStore` and are persisted to `state/memory.json` with
 * the same atomic write the checkpoints use. Omega's `FileMemoryStore` is not used because every
 * write it makes takes a symlink lock, which Windows refuses (EPERM) unless Developer Mode is on.
 */
export class OutcomeMemory {
  constructor(stateDir) {
    this.file = join(stateDir, "memory.json");
    this.store = new InMemoryMemoryStore();
    this.saved = [];
    this.ready = undefined;
  }

  #load() {
    this.ready ??= (async () => {
      if (!existsSync(this.file)) return;
      const document = JSON.parse(readFileSync(this.file, "utf8"));
      for (const input of document.records ?? []) {
        await this.store.put(input);
        this.saved.push(input);
      }
    })();
    return this.ready;
  }

  async record({ nightId, item, status, reason }) {
    await this.#load();
    const input = {
      kind: "episodic",
      scope: "global",
      content: `${status}: ${item.rule} in ${item.file} (${item.issueKeys.length} issue(s)) on ${nightId}${reasonNote(reason)}`,
      tags: [TAG, item.rule, status],
      importance: status === "passed" ? 0.4 : 0.7,
      metadata: { nightId, itemId: item.id, rule: item.rule, file: item.file, issueKeys: item.issueKeys, status, reason: reason ?? null }
    };
    const stored = await this.store.put(input);
    this.saved.push(input);
    writeFileAtomic(this.file, JSON.stringify({ version: VERSION, records: this.saved }, null, 2));
    return stored;
  }

  async outcomes() {
    await this.#load();
    const records = await this.store.list();
    return records.filter((record) => record.tags.includes(TAG)).map((record) => record.metadata);
  }

  /** Issue keys that failed on `maxFailures` or more settled items: Scout no longer gets them. */
  async exhaustedIssueKeys(maxFailures) {
    const failures = new Map();
    for (const outcome of await this.outcomes()) {
      if (outcome.status !== "failed") continue;
      for (const key of outcome.issueKeys) failures.set(key, (failures.get(key) ?? 0) + 1);
    }
    return new Set([...failures].filter(([, count]) => count >= maxFailures).map(([key]) => key));
  }

  /** Per rule: how many items passed and failed, for Scout's prompt. */
  async ruleHistory() {
    const byRule = {};
    for (const outcome of await this.outcomes()) {
      byRule[outcome.rule] ??= { passed: 0, failed: 0, other: 0 };
      let bucket = "other";
      if (outcome.status === "passed") bucket = "passed";
      else if (outcome.status === "failed") bucket = "failed";
      byRule[outcome.rule][bucket] += 1;
    }
    return byRule;
  }
}
