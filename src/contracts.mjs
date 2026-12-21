/**
 * The contract between the Omega core (owner: Jai) and the integrations (owner: Yash).
 *
 * The core never talks to SonarQube Cloud, git, GitHub or Tirion directly: it calls the five
 * adapters below through one `integrations` object. `src/integrations/fake/` implements them for
 * tests and the offline demo; `src/integrations/real/` (Yash) implements them for real.
 *
 * Changing this file changes both halves: do it in a PR that both owners review.
 * Every method is async and returns plain JSON (it is stored in checkpoints).
 */

/** The commit trailer every Tirion fix carries, so a re-run after a crash can find the commit it already made. */
export const ITEM_TRAILER = "Nightshift-Item";

/** `Nightshift-Item: <itemId>/a<attempt>` */
export function itemTrailerValue(itemId, attempt) {
  return `${itemId}/a${attempt}`;
}

/** The branch a work item's fixes live on. */
export function itemBranch(nightId, itemId) {
  return `nightshift/${nightId}/${itemId}`;
}

/** Labels the core puts on a pull request whose change passed every gate. */
export const GATE_PASSED_LABEL = "nightshift:gate-passed";

/**
 * @typedef {object} SonarIssue
 * @property {string} key       Sonar issue key.
 * @property {string} rule      Rule key, e.g. `javascript:S1481`.
 * @property {"BLOCKER"|"CRITICAL"|"MAJOR"|"MINOR"|"INFO"} severity
 * @property {"BUG"|"VULNERABILITY"|"CODE_SMELL"|"SECURITY_HOTSPOT"} type
 * @property {string} message
 * @property {string} file      Path relative to the target repository root, `/`-separated.
 * @property {number} [line]
 *
 * @typedef {object} GateCondition
 * @property {string} metric
 * @property {"OK"|"ERROR"} status
 * @property {string} [actual]
 * @property {string} [threshold]
 *
 * @typedef {object} GateResult
 * @property {"passed"|"failed"|"pending"} status  `pending`: analysis not finished yet.
 * @property {GateCondition[]} conditions
 * @property {string} [url]  Link to the analysis.
 *
 * @typedef {object} Worktree
 * @property {string} path     Absolute path of the isolated checkout for this item.
 * @property {string} branch
 * @property {string} baseSha  Commit the branch started from.
 * @property {string} headSha  Current tip of the branch.
 *
 * @typedef {object} DiffSummary
 * @property {{ path: string, additions: number, deletions: number }[]} files
 * @property {number} linesChanged
 * @property {string} patch    Unified diff, cut to at most 20 000 characters.
 *
 * @typedef {object} PullRequest
 * @property {number} number
 * @property {string} url
 * @property {boolean} draft
 * @property {"open"|"closed"|"merged"} state
 * @property {string[]} labels
 *
 * @typedef {object} FixResult
 * @property {"succeeded"|"failed"|"timed_out"|"cancelled"} status
 * @property {string} [commitSha]     Set when a commit with the item trailer exists.
 * @property {string} summary         Tirion's own account of what it changed (or why it could not).
 * @property {string[]} filesChanged
 * @property {number} [exitCode]
 * @property {string} [transcriptFile]
 * @property {boolean} [reused]        True when the commit was found from an earlier (crashed) run.
 *
 * @typedef {object} Verification
 * @property {boolean} passed                         All three checks passed.
 * @property {{ passed: boolean, summary: string }} tests
 * @property {{ passed: boolean, issues: { file: string, line?: number, rule: string, message: string }[] }} lint
 * @property {{ passed: boolean, violations: string[] }} scope
 */

/**
 * The adapter interfaces, as method names. `assertIntegrations` checks an object against them.
 *
 * sonar.listOpenIssues()                                   -> SonarIssue[]
 * sonar.getPullRequestGate({ pullRequest })                -> GateResult
 *
 * git.prepareWorktree({ itemId, branch })                  -> Worktree
 *     Idempotent: reuses an existing branch/worktree and discards uncommitted leftovers.
 * git.findItemCommit({ path, trailer })                    -> { sha } | null
 *     The newest commit on the branch whose message has `Nightshift-Item: <trailer>`.
 * git.diff({ path, baseSha })                              -> DiffSummary
 * git.push({ path, branch })                               -> { pushed: true, headSha }
 * git.removeWorktree({ path })                             -> { removed: boolean }
 *
 * github.findPullRequest({ branch })                       -> PullRequest | null
 * github.openDraftPullRequest({ branch, title, body })     -> PullRequest
 * github.markReadyForReview({ number })                    -> PullRequest
 * github.addLabels({ number, labels })                     -> PullRequest
 * github.comment({ number, body })                         -> { id }
 *
 * tirion.runFix({ itemId, attempt, path, brief, findings, allowedFiles, trailer, transcriptFile }) -> FixResult
 *     Runs Tirion headless in `path` on the brief; `findings` are what the last attempt must address
 *     (empty on attempt 1); only `allowedFiles` may change. Must leave the change committed with
 *     `Nightshift-Item: <trailer>` in the message, or report a non-succeeded status. Never pushes.
 *     Writes Tirion's transcript (`--format jsonl`) to `transcriptFile`.
 *
 * verifier.verify({ path, baseSha, allowedFiles, maxDiffLines }) -> Verification
 *     Tests, eslint-plugin-sonarjs on the changed files, and the scope check.
 */
export const INTEGRATION_METHODS = Object.freeze({
  sonar: ["listOpenIssues", "getPullRequestGate"],
  git: ["prepareWorktree", "findItemCommit", "diff", "push", "removeWorktree"],
  github: ["findPullRequest", "openDraftPullRequest", "markReadyForReview", "addLabels", "comment"],
  tirion: ["runFix"],
  verifier: ["verify"]
});

/** Throws a TypeError naming every missing adapter method. */
export function assertIntegrations(integrations) {
  const missing = [];
  for (const [adapter, methods] of Object.entries(INTEGRATION_METHODS)) {
    for (const method of methods) {
      if (typeof integrations?.[adapter]?.[method] !== "function") missing.push(`${adapter}.${method}`);
    }
  }
  if (missing.length > 0) throw new TypeError(`Integrations are missing: ${missing.join(", ")}`);
  return integrations;
}
