import { join, relative } from "node:path";
import { writeFileAtomic } from "./fs-atomic.mjs";
import { ITEM_STATUS } from "./ledger.mjs";
import { nightRunsDir } from "./run-log.mjs";

function byStatus(items, status) {
  return items.filter((item) => item.status === status);
}

function cell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim();
}

function prLink(item) {
  return item.pr ? `[#${item.pr.number}](${item.pr.url})` : "no PR";
}

function lastAttempt(item) {
  return item.attempts.at(-1);
}

function table(header, rows) {
  if (rows.length === 0) return ["_None._"];
  return [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`)];
}

/** The numbers at the top of the report, also written as JSON for tools. */
export function summarize(ledger) {
  const items = ledger.items;
  const processes = ledger.processes ?? [];
  const attempts = items.reduce((sum, item) => sum + item.attempts.length, 0);
  return {
    nightId: ledger.nightId,
    firstStart: processes[0]?.startedAt ?? null,
    lastUpdate: ledger.updatedAt,
    items: items.length,
    attempts,
    passed: byStatus(items, ITEM_STATUS.passed).length,
    needsHuman: byStatus(items, ITEM_STATUS.needsHuman).length,
    failed: byStatus(items, ITEM_STATUS.failed).length,
    rejected: byStatus(items, ITEM_STATUS.rejected).length,
    pending: items.filter((item) => item.status === ITEM_STATUS.queued || item.status === ITEM_STATUS.inProgress).length,
    processStarts: processes.length,
    resumes: processes.filter((entry) => entry.resumed).length,
    crashesRecovered: processes.filter((entry, index) => index < processes.length - 1 && !entry.endedAt).length
  };
}

/** The morning report as Markdown. */
export function renderMorningReport(ledger, { runsDir } = {}) {
  const s = summarize(ledger);
  const items = ledger.items;
  const rel = (file) => (runsDir && file ? relative(runsDir, file).replaceAll("\\", "/") : file);

  const lines = [
    `# Night Shift morning report: ${s.nightId}`,
    "",
    `Run window: ${s.firstStart ?? "not started"} to ${s.lastUpdate}`,
    "",
    "## Summary",
    "",
    `- Work items: ${s.items} (${s.attempts} Tirion attempt(s))`,
    `- **Waiting for your approval: ${s.passed}** pull request(s) passed every check and the SonarQube Cloud gate`,
    `- Needs a human decision: ${s.needsHuman}`,
    `- Failed: ${s.failed} · Rejected by Gatekeeper: ${s.rejected} · Not finished: ${s.pending}`,
    `- Process starts: ${s.processStarts} (${s.resumes} resumed from disk, ${s.crashesRecovered} after a crash)`,
    "",
    "## Pending human approvals",
    "",
    "These PRs are ready for review. Nothing was merged: merging is your approval.",
    "",
    ...table(
      ["PR", "Rule", "File", "Issues", "Attempts", "Gate"],
      byStatus(items, ITEM_STATUS.passed).map((item) => [prLink(item), item.rule, item.file, item.issueKeys.join(", "), item.attempts.length, item.gate?.status ?? "passed"])
    ),
    "",
    "## Needs a human decision",
    "",
    ...table(
      ["Item", "Rule", "File", "PR", "Why"],
      byStatus(items, ITEM_STATUS.needsHuman).map((item) => [item.id, item.rule, item.file, prLink(item), item.reason])
    ),
    "",
    "## Failures",
    "",
    ...table(
      ["Item", "Rule", "File", "Attempts", "Last step / reason", "Transcript"],
      [...byStatus(items, ITEM_STATUS.failed), ...byStatus(items, ITEM_STATUS.rejected)].map((item) => {
        const attempt = lastAttempt(item);
        return [item.id, item.rule, item.file, item.attempts.length, `${item.status}: ${item.reason ?? attempt?.error ?? ""}`, `tirion/${item.id}-a${attempt?.n ?? 1}.jsonl`];
      })
    ),
    "",
    "## Not finished",
    "",
    ...table(
      ["Item", "Rule", "File", "Status", "Attempts"],
      items.filter((item) => item.status === ITEM_STATUS.queued || item.status === ITEM_STATUS.inProgress).map((item) => [item.id, item.rule, item.file, item.status, item.attempts.length])
    ),
    "",
    "## Skipped by Scout",
    "",
    ...table(
      ["Candidate", "Reason"],
      (ledger.planRounds ?? []).flatMap((round) => (round.skipped ?? []).map((entry) => [entry.id, entry.reason]))
    ),
    "",
    "## Reliability evidence",
    "",
    ...table(
      ["#", "PID", "Started", "Ended", "End reason", "Resumed", "Log"],
      (ledger.processes ?? []).map((entry, index) => [
        index + 1,
        entry.pid,
        entry.startedAt,
        entry.endedAt ?? "(killed, no clean stop)",
        entry.endReason ?? "crash",
        entry.resumed ? "yes" : "no",
        rel(entry.logFile)
      ])
    ),
    ""
  ];
  return lines.join("\n");
}

/** Writes `runs/<night>/morning-report.md` and `.json`. Called after every item, so it is always current. */
export function writeMorningReport(runsDir, ledger) {
  const dir = nightRunsDir(runsDir, ledger.nightId);
  const markdownFile = join(dir, "morning-report.md");
  const jsonFile = join(dir, "morning-report.json");
  writeFileAtomic(markdownFile, renderMorningReport(ledger, { runsDir: dir }));
  writeFileAtomic(jsonFile, JSON.stringify({ summary: summarize(ledger), items: ledger.items }, null, 2));
  return { markdownFile, jsonFile };
}
