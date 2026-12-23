import { agent } from "@future-agi/omega-sdk";
import { clip, dataBlock, extractJsonObject } from "../json-text.mjs";

export const GATEKEEPER_ID = "gatekeeper";
export const VERDICTS = Object.freeze(["approve", "retry", "reject", "needs_human"]);
const MAX_PATCH_CHARS = 12_000;

const INSTRUCTIONS = `ROLE: GATEKEEPER
You are Gatekeeper, the reviewer of an overnight code-quality team. A coding agent (Tirion) was given a
brief to fix SonarQube issues. You get the brief, Tirion's own summary, the verification results
(tests, Sonar lint on the changed files, scope check) and the diff. Decide:
- "approve": the diff fixes the listed issues, stays in scope, and every check passed;
- "retry": it can be fixed with another attempt; give concrete findings Tirion must address;
- "reject": the change is wrong or harmful and should not be retried;
- "needs_human": a person must decide (behaviour change, public API, unclear intent).
The CHECKS line was produced by running the checks and is authoritative: never claim a check did not run
when it says PASSED, and never approve when one says FAILED. Never approve a change that reduces accessibility, such as removing or
setting tabIndex to -1 on an element that keeps onFocus/onBlur/onKeyDown handlers: answer "retry" with a
finding to make the element interactive (role="button" or a <button>, with an aria-label) instead.
Answer with JSON only:
{"verdict":"approve|retry|reject|needs_human","reason":"<one sentence>","findings":["<what to fix>"]}`;

export function createGatekeeper(modelId) {
  return agent({ id: GATEKEEPER_ID, name: "Gatekeeper", instructions: INSTRUCTIONS, model: modelId, tools: [] });
}

/** The review packet: everything Gatekeeper decides on, in one user turn. */
export function reviewPacket({ brief, fix, verification, diff }) {
  const data = {
    fix: { status: fix.status, summary: fix.summary, filesChanged: fix.filesChanged, reused: Boolean(fix.reused) },
    verification,
    diff: { files: diff.files, linesChanged: diff.linesChanged }
  };
  return `Review this change.\n\nCHECKS: ${checksLine(fix, verification)}\n\nBRIEF\n${brief}\n\n${dataBlock(data)}\n\nPATCH\n${clip(diff.patch, MAX_PATCH_CHARS)}`;
}

/** One line a small model cannot misread: every check and its result. */
function checksLine(fix, verification) {
  const mark = (passed) => (passed ? "PASSED" : "FAILED");
  return [
    `Tirion ${fix.status === "succeeded" ? "SUCCEEDED" : "FAILED"}`,
    `tests ${mark(verification.tests.passed)}`,
    `lint ${mark(verification.lint.passed)} (${verification.lint.issues.length} new issue(s))`,
    `scope ${mark(verification.scope.passed)}`,
    `fix-quality guards ${mark(verification.guards?.passed ?? true)}`
  ].join(" | ");
}

function verificationFindings(fix, verification) {
  const findings = [];
  if (fix.status !== "succeeded") findings.push(`Tirion did not finish (${fix.status}): ${fix.summary}`);
  if (!verification.tests.passed) findings.push(`Tests failed: ${verification.tests.summary}`);
  for (const issue of verification.lint.issues) {
    const where = issue.line ? `${issue.file}:${issue.line}` : issue.file;
    findings.push(`${where} ${issue.rule}: ${issue.message}`);
  }
  for (const violation of verification.scope.violations) findings.push(`Scope: ${violation}`);
  for (const finding of verification.guards?.findings ?? []) findings.push(`Guard: ${finding}`);
  return findings;
}

/**
 * Gatekeeper's verdict, with the deterministic safety net that makes "only changes passing the
 * checks are eligible" hold whatever the model says:
 * - an unreadable answer or unknown verdict becomes `needs_human`;
 * - `approve` while a check failed, or Tirion did not succeed, becomes `retry` with the failures as findings.
 */
export function decideVerdict(text, { fix, verification }) {
  const answer = extractJsonObject(text);
  const mechanical = verificationFindings(fix, verification);
  const checksPassed = fix.status === "succeeded" && verification.passed;

  if (!answer || !VERDICTS.includes(answer.verdict)) {
    return { verdict: "needs_human", reason: "Gatekeeper's answer could not be read.", findings: mechanical, overridden: true };
  }
  const findings = Array.isArray(answer.findings) ? answer.findings.map(String) : [];
  const reason = String(answer.reason ?? "");
  if (answer.verdict === "approve" && !checksPassed) {
    return { verdict: "retry", reason: `Approval overridden: a check failed. ${reason}`.trim(), findings: [...mechanical, ...findings], overridden: true };
  }
  if (answer.verdict === "reject" && fix.status !== "succeeded") {
    return { verdict: "retry", reason: `Rejection overridden: Tirion made no change to judge. ${reason}`.trim(), findings: [...mechanical, ...findings], overridden: true };
  }
  return { verdict: answer.verdict, reason, findings: answer.verdict === "retry" ? [...findings, ...mechanical] : findings, overridden: false };
}
