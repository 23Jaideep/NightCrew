import { createHash } from "node:crypto";

/** Issue types the team never fixes unattended: they go to a human. */
export const HUMAN_ONLY_TYPES = new Set(["VULNERABILITY", "SECURITY_HOTSPOT"]);
const MAX_ISSUES_PER_ITEM = 5;
const SEVERITY_RANK = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 };

function itemId(file, rule, issueKeys) {
  const digest = createHash("sha256").update(`${file}\n${rule}\n${[...issueKeys].sort((a, b) => a.localeCompare(b)).join(",")}`).digest("hex");
  return `item-${digest.slice(0, 10)}`;
}

function chunk(list, size) {
  const chunks = [];
  for (let index = 0; index < list.length; index += size) chunks.push(list.slice(index, index + size));
  return chunks;
}

function worstSeverity(issues) {
  return Math.max(...issues.map((issue) => SEVERITY_RANK[issue.severity] ?? 0));
}

/**
 * Turns open Sonar issues into work items: one rule in one file, at most 5 issues each, worst
 * severity first. Issues already planned tonight or exhausted on earlier nights are dropped;
 * security issues become `humanOnly` items that no agent works on.
 */
export function groupIssues(issues, { exclude = new Set() } = {}) {
  const groups = new Map();
  for (const issue of issues) {
    if (exclude.has(issue.key)) continue;
    const groupKey = `${issue.file}\n${issue.rule}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(issue);
  }

  const items = [];
  for (const members of groups.values()) {
    const sorted = members.toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0));
    for (const part of chunk(sorted, MAX_ISSUES_PER_ITEM)) {
      const { file, rule, type } = part[0];
      const issueKeys = part.map((issue) => issue.key);
      items.push({
        id: itemId(file, rule, issueKeys),
        file,
        rule,
        type,
        severity: part[0].severity,
        humanOnly: HUMAN_ONLY_TYPES.has(type),
        issueKeys,
        issues: part.map(({ key, line, message, severity }) => ({ key, line, message, severity })),
        rank: worstSeverity(part)
      });
    }
  }
  return items.toSorted((a, b) => b.rank - a.rank || a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule));
}

/** A brief that names the issues exactly, used when Scout's own answer cannot be used. */
export function defaultBrief(candidate) {
  const lines = candidate.issues.map((issue) => `- line ${issue.line ?? "?"}: ${issue.message} (${issue.key})`);
  return [
    `Fix SonarQube rule ${candidate.rule} in ${candidate.file}:`,
    ...lines,
    `Change only ${candidate.file}. Keep behaviour identical, keep or add tests, and make the smallest change that resolves every listed issue.`,
    "Do not reduce accessibility: never remove or negate tabIndex on an element with onFocus/onBlur/onKeyDown handlers; make it interactive instead (role=\"button\" or a <button>, with an aria-label)."
  ].join("\n");
}
