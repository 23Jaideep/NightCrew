import { agentStep, defineWorkflow, inputStep, outputStep, toolStep, workflowEdge } from "@future-agi/omega-core";
import { tool } from "@future-agi/omega-sdk";
import { join } from "node:path";
import { decideVerdict, reviewPacket } from "../agents/gatekeeper.mjs";
import { GATE_PASSED_LABEL, itemTrailerValue } from "../contracts.mjs";
import { diffGuards } from "../guards.mjs";

export const ITEM_WORKFLOW_ID = "nightshift-item";

/** Steps that call remote systems retry on their own before the attempt fails. */
const REMOTE_RETRY = { maxAttempts: 3, backoffMs: 2000, backoffFactor: 2 };

const objectSchema = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required });
const STRING = { type: "string" };
const STRINGS = { type: "array", items: { type: "string" } };
const INTEGER = { type: "integer" };
const OBJECT = { type: "object" };

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The tools of one work-item attempt, bound to the integrations. Every tool is safe to run again
 * after a crash: it finds what an earlier run did (worktree, trailer commit, PR) before acting.
 */
export function createItemTools({ integrations, transcriptsDir, gate, sleep = defaultSleep, now = Date.now }) {
  const { git, github, sonar, tirion, verifier } = integrations;

  const prepareWorktree = tool({
    name: "prepare_worktree",
    description: "Create or reuse the item's branch and isolated worktree.",
    annotations: { idempotent: true },
    inputSchema: objectSchema({ itemId: STRING, branch: STRING }),
    execute: ({ itemId, branch }) => git.prepareWorktree({ itemId, branch })
  });

  const runTirion = tool({
    name: "run_tirion",
    description: "Have Tirion implement the brief in the worktree and commit it with the item trailer.",
    annotations: { idempotent: true },
    inputSchema: objectSchema({ itemId: STRING, attempt: INTEGER, path: STRING, brief: STRING, findings: STRINGS, allowedFiles: STRINGS }),
    execute: async ({ itemId, attempt, path, brief, findings, allowedFiles }) => {
      const trailer = itemTrailerValue(itemId, attempt);
      const existing = await git.findItemCommit({ path, trailer });
      if (existing) {
        return { status: "succeeded", commitSha: existing.sha, summary: "Reused the commit an interrupted run of this attempt already made.", filesChanged: [], reused: true };
      }
      const transcriptFile = join(transcriptsDir, `${itemId}-a${attempt}.jsonl`);
      return tirion.runFix({ itemId, attempt, path, brief, findings, allowedFiles, trailer, transcriptFile });
    }
  });

  const verifyChange = tool({
    name: "verify_change",
    description: "Run tests, Sonar lint and the scope check on the change, and build Gatekeeper's review packet.",
    annotations: { readOnly: true, idempotent: true },
    inputSchema: objectSchema({ path: STRING, baseSha: STRING, allowedFiles: STRINGS, maxDiffLines: INTEGER, brief: STRING, fix: OBJECT }),
    execute: async ({ path, baseSha, allowedFiles, maxDiffLines, brief, fix }) => {
      const checked = await verifier.verify({ path, baseSha, allowedFiles, maxDiffLines });
      const diff = await git.diff({ path, baseSha });
      const guards = diffGuards(diff.patch, { root: path });
      const verification = { ...checked, guards, passed: checked.passed && guards.passed };
      return { verification, diff: { files: diff.files, linesChanged: diff.linesChanged }, packet: reviewPacket({ brief, fix, verification, diff }) };
    }
  });

  const decide = tool({
    name: "decide_verdict",
    description: "Read Gatekeeper's verdict and apply the check-must-pass safety net.",
    annotations: { readOnly: true, idempotent: true },
    inputSchema: objectSchema({ answer: STRING, fix: OBJECT, verification: OBJECT }),
    execute: ({ answer, fix, verification }) => decideVerdict(answer, { fix, verification })
  });

  const openDraftPr = tool({
    name: "open_draft_pr",
    description: "Push the branch and open a draft pull request, or reuse the open one.",
    annotations: { idempotent: true },
    inputSchema: objectSchema({ path: STRING, branch: STRING, title: STRING, body: STRING }),
    execute: async ({ path, branch, title, body }) => {
      const pushed = await git.push({ path, branch });
      const existing = await github.findPullRequest({ branch });
      const pr = existing?.state === "open" ? existing : await github.openDraftPullRequest({ branch, title, body });
      return { ...pr, headSha: pushed.headSha, reused: existing?.state === "open" };
    }
  });

  const awaitGate = tool({
    name: "await_sonar_gate",
    description: "Wait for the SonarQube Cloud quality gate of the pull request.",
    annotations: { readOnly: true, idempotent: true },
    inputSchema: objectSchema({ pullRequest: INTEGER }),
    execute: async ({ pullRequest }) => {
      const deadline = now() + gate.timeoutMs;
      let result = await sonar.getPullRequestGate({ pullRequest });
      while (result.status === "pending" && now() < deadline) {
        await sleep(gate.pollMs);
        result = await sonar.getPullRequestGate({ pullRequest });
      }
      return { ...result, timedOut: result.status === "pending" };
    }
  });

  const markReady = tool({
    name: "mark_ready",
    description: "Mark a gate-passed pull request ready for human review and label it. Never merges.",
    annotations: { idempotent: true },
    inputSchema: objectSchema({ number: INTEGER, summary: STRING }),
    execute: async ({ number, summary }) => {
      await github.markReadyForReview({ number });
      const pr = await github.addLabels({ number, labels: [GATE_PASSED_LABEL] });
      await github.comment({ number, body: `Night Shift: every check and the SonarQube Cloud quality gate passed. ${summary}\n\nWaiting for human approval; this bot never merges.` });
      return pr;
    }
  });

  return [prepareWorktree, runTirion, verifyChange, decide, openDraftPr, awaitGate, markReady];
}

/**
 * One attempt at one work item. The Gatekeeper's verdict routes the graph:
 *
 *   input -> prepare_worktree -> fix (Tirion) -> verify -> review (Gatekeeper) -> verdict
 *   verdict --approve--> publish (draft PR) -> sonar_gate --passed--> finalize (ready + label) -> final
 *   verdict --otherwise--> final            sonar_gate --otherwise--> final
 *
 * The night loop reads the outcome from the node outputs and decides on another attempt.
 */
export function itemWorkflow(gatekeeper) {
  const path = "{{nodes.prepare_worktree.content.path}}";
  return defineWorkflow({
    id: ITEM_WORKFLOW_ID,
    name: "Night shift work item",
    steps: [
      inputStep("input"),
      toolStep("prepare_worktree", "prepare_worktree", { arguments: { itemId: "{{input.itemId}}", branch: "{{input.branch}}" }, retry: REMOTE_RETRY }),
      toolStep("fix", "run_tirion", {
        arguments: { itemId: "{{input.itemId}}", attempt: "{{input.attempt}}", path, brief: "{{input.brief}}", findings: "{{input.findings}}", allowedFiles: "{{input.allowedFiles}}" }
      }),
      toolStep("verify", "verify_change", {
        arguments: {
          path,
          baseSha: "{{nodes.prepare_worktree.content.baseSha}}",
          allowedFiles: "{{input.allowedFiles}}",
          maxDiffLines: "{{input.maxDiffLines}}",
          brief: "{{input.brief}}",
          fix: "{{nodes.fix.content}}"
        }
      }),
      agentStep("review", gatekeeper, { input: "{{nodes.verify.content.packet}}" }),
      toolStep("verdict", "decide_verdict", {
        arguments: { answer: "{{nodes.review.content}}", fix: "{{nodes.fix.content}}", verification: "{{nodes.verify.content.verification}}" }
      }),
      toolStep("publish", "open_draft_pr", {
        arguments: { path, branch: "{{input.branch}}", title: "{{input.title}}", body: "{{input.prBody}}" },
        retry: REMOTE_RETRY
      }),
      toolStep("sonar_gate", "await_sonar_gate", { arguments: { pullRequest: "{{nodes.publish.content.number}}" }, retry: REMOTE_RETRY }),
      toolStep("finalize", "mark_ready", { arguments: { number: "{{nodes.publish.content.number}}", summary: "{{nodes.verdict.content.reason}}" }, retry: REMOTE_RETRY }),
      outputStep("final", { inputFrom: "nodes" })
    ],
    edges: [
      workflowEdge("input", "prepare_worktree"),
      workflowEdge("prepare_worktree", "fix"),
      workflowEdge("fix", "verify"),
      workflowEdge("verify", "review"),
      workflowEdge("review", "verdict"),
      workflowEdge("verdict", "publish", { label: "approve", condition: { path: "output.content.verdict", equals: "approve" } }),
      workflowEdge("verdict", "final", { kind: "fallback" }),
      workflowEdge("publish", "sonar_gate"),
      workflowEdge("sonar_gate", "finalize", { label: "gate passed", condition: { path: "output.content.status", equals: "passed" } }),
      workflowEdge("sonar_gate", "final", { kind: "fallback" }),
      workflowEdge("finalize", "final")
    ]
  }).workflow;
}

/** What one attempt came to, read from the workflow's node outputs. */
export function attemptOutcome(nodes) {
  const content = (id) => nodes?.[id]?.content;
  const verdict = content("verdict");
  return {
    worktreePath: content("prepare_worktree")?.path,
    fix: content("fix"),
    verification: content("verify")?.verification,
    diff: content("verify")?.diff,
    verdict: verdict?.verdict,
    reason: verdict?.reason,
    findings: verdict?.findings ?? [],
    pr: content("publish"),
    gate: content("sonar_gate"),
    finalized: Boolean(content("finalize"))
  };
}
