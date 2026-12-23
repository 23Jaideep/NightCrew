import { agent } from "@future-agi/omega-sdk";
import { dataBlock, extractJsonObject } from "../json-text.mjs";
import { defaultBrief, withGuidance } from "../planner.mjs";

export const SCOUT_ID = "scout";

const INSTRUCTIONS = `ROLE: SCOUT
You are Scout, the triage lead of an overnight code-quality team. You receive open SonarQube issues,
already grouped into candidate work items (one rule in one file), and the team's history per rule.
Choose the items that a coding agent can fix safely and unattended tonight, at most "limit" of them,
best first. Skip an item when the fix would need a design decision, touch public APIs, or when the
history says the rule keeps failing. For every chosen item write a brief for the coding agent: the
exact issues with line numbers, the file it may change, the expected behaviour (unchanged), and how
to verify it (tests). Never fix an accessibility rule by removing keyboard focus (tabIndex) from an element
that has onFocus/onBlur/onKeyDown handlers: make it properly interactive instead (role="button" or a real
<button>, with an aria-label and keyboard handling). Answer with JSON only:
{"items":[{"id":"<candidate id>","brief":"<instructions>"}],"skipped":[{"id":"<candidate id>","reason":"<why>"}]}`;

export function createScout(modelId) {
  return agent({ id: SCOUT_ID, name: "Scout", instructions: INSTRUCTIONS, model: modelId, tools: [] });
}

/** The user turn Scout gets: the candidates and history as a data block. */
export function scoutPrompt({ candidates, history, limit }) {
  const slim = candidates.map(({ id, file, rule, type, severity, issues }) => ({ id, file, rule, type, severity, issues }));
  return `Plan tonight's work. Choose at most ${limit} item(s).\n${dataBlock({ limit, candidates: slim, history })}`;
}

/**
 * Scout's plan, checked against the candidates it was shown: unknown ids are dropped, at most
 * `limit` items are kept, and a missing brief is replaced by the default one. When the answer is
 * not usable JSON, the top `limit` candidates are planned with default briefs (`fallback: true`).
 */
export function parseScoutPlan(text, candidates, limit) {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const answer = extractJsonObject(text);
  if (!Array.isArray(answer?.items)) {
    return {
      fallback: true,
      items: candidates.slice(0, limit).map((candidate) => ({ ...candidate, brief: defaultBrief(candidate) })),
      skipped: []
    };
  }

  const chosen = new Set();
  const items = [];
  for (const entry of answer.items) {
    const candidate = byId.get(entry?.id);
    if (!candidate || chosen.has(candidate.id) || items.length >= limit) continue;
    chosen.add(candidate.id);
    const brief = typeof entry.brief === "string" && entry.brief.trim() ? withGuidance(entry.brief, candidate) : defaultBrief(candidate);
    items.push({ ...candidate, brief });
  }
  const skipped = (Array.isArray(answer.skipped) ? answer.skipped : [])
    .filter((entry) => byId.has(entry?.id) && !chosen.has(entry.id))
    .map((entry) => ({ id: entry.id, reason: String(entry.reason ?? "skipped by Scout") }));
  return { fallback: false, items, skipped };
}
