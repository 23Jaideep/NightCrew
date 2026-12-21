import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { appendLine, writeFileAtomic } from "../../fs-atomic.mjs";

const FIXTURE = JSON.parse(readFileSync(new URL("./issues.json", import.meta.url), "utf8"));
const BASE_SHA = "0000000base";
const LINES_PER_FILE = 12;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha(...parts) {
  return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 12);
}

/**
 * The reference implementation of every adapter in `src/contracts.mjs`, with no network, no git and
 * no Tirion. Its world (branches, commits, pull requests, gate checks) is a JSON file in `dir`, so it
 * survives a killed process just like a real repository does.
 *
 * Fixture issues carry `fake` hints that script the outcomes the night loop must handle:
 * `lintFailAttempts` (Tirion's first N attempts leave a lint issue), `gateFailAttempts` (the
 * SonarQube gate fails for the first N attempts) and `tirionFails` (Tirion never succeeds).
 */
export function createFakeIntegrations({ dir, issues = FIXTURE, tirionDelayMs = 0, gatePendingChecks = 0 }) {
  const worldFile = join(dir, "world.json");
  const hintsByFile = new Map();
  for (const issue of issues) hintsByFile.set(issue.file, { ...hintsByFile.get(issue.file), ...issue.fake });

  const load = () =>
    existsSync(worldFile)
      ? JSON.parse(readFileSync(worldFile, "utf8"))
      : { seq: 0, worktrees: {}, branches: {}, pushes: {}, prs: [], gateChecks: {}, tirionRuns: [] };
  const save = (world) => writeFileAtomic(worldFile, JSON.stringify(world, null, 2));
  const update = (change) => {
    const world = load();
    const result = change(world);
    save(world);
    return result;
  };

  const branchOf = (world, path) => {
    const entry = world.worktrees[path];
    if (!entry) throw new Error(`No fake worktree at ${path}.`);
    return world.branches[entry.branch];
  };
  const headOf = (branch) => branch.commits.at(-1)?.sha ?? branch.baseSha;
  const hintsFor = (files) => Object.assign({}, ...files.map((file) => hintsByFile.get(file) ?? {}));

  const sonar = {
    listOpenIssues: async () => issues.map(withoutHints),
    getPullRequestGate: async ({ pullRequest }) =>
      update((world) => {
        const pr = world.prs.find((entry) => entry.number === pullRequest);
        if (!pr) throw new Error(`No fake pull request #${pullRequest}.`);
        const commit = world.branches[pr.branch].commits.at(-1);
        const key = `${pullRequest}@${commit.sha}`;
        world.gateChecks[key] = (world.gateChecks[key] ?? 0) + 1;
        if (world.gateChecks[key] <= gatePendingChecks) return { status: "pending", conditions: [] };
        const failing = commit.attempt <= (hintsFor(commit.files).gateFailAttempts ?? 0);
        return {
          status: failing ? "failed" : "passed",
          conditions: [
            { metric: "new_duplicated_lines_density", status: failing ? "ERROR" : "OK", actual: failing ? "8.2" : "0.0", threshold: "3" },
            { metric: "new_coverage", status: "OK", actual: "86.0", threshold: "80" }
          ],
          url: `fake://sonar/pull/${pullRequest}`
        };
      })
  };

  const git = {
    prepareWorktree: async ({ itemId, branch }) =>
      update((world) => {
        const path = join(dir, "worktrees", itemId);
        mkdirSync(path, { recursive: true });
        world.worktrees[path] = { branch, itemId };
        world.branches[branch] ??= { baseSha: BASE_SHA, commits: [] };
        const entry = world.branches[branch];
        return { path, branch, baseSha: entry.baseSha, headSha: headOf(entry) };
      }),
    findItemCommit: async ({ path, trailer }) => {
      const commit = branchOf(load(), path).commits.findLast((entry) => entry.trailer === trailer);
      return commit ? { sha: commit.sha } : null;
    },
    diff: async ({ path }) => {
      const files = [...new Set(branchOf(load(), path).commits.flatMap((commit) => commit.files))];
      const patch = files.map((file) => `--- a/${file}\n+++ b/${file}\n@@ -1,4 +1,8 @@\n- // smell\n+ // fixed`).join("\n");
      return { files: files.map((file) => ({ path: file, additions: 8, deletions: 4 })), linesChanged: files.length * LINES_PER_FILE, patch };
    },
    push: async ({ path, branch }) =>
      update((world) => {
        const headSha = headOf(branchOf(world, path));
        world.pushes[branch] = headSha;
        return { pushed: true, headSha };
      }),
    removeWorktree: async ({ path }) =>
      update((world) => {
        const removed = Boolean(world.worktrees[path]);
        delete world.worktrees[path];
        rmSync(path, { recursive: true, force: true });
        return { removed };
      })
  };

  const github = {
    findPullRequest: async ({ branch }) => load().prs.find((entry) => entry.branch === branch) ?? null,
    openDraftPullRequest: async ({ branch, title, body }) =>
      update((world) => {
        world.seq += 1;
        const pr = { number: 100 + world.seq, url: `fake://pull/${100 + world.seq}`, draft: true, state: "open", labels: [], branch, title, body, comments: [] };
        world.prs.push(pr);
        return pr;
      }),
    markReadyForReview: async ({ number }) => update((world) => Object.assign(prByNumber(world, number), { draft: false })),
    addLabels: async ({ number, labels }) =>
      update((world) => {
        const pr = prByNumber(world, number);
        pr.labels = [...new Set([...pr.labels, ...labels])];
        return pr;
      }),
    comment: async ({ number, body }) =>
      update((world) => {
        const pr = prByNumber(world, number);
        pr.comments.push(body);
        return { id: `${number}-${pr.comments.length}` };
      })
  };

  const tirion = {
    runFix: async ({ itemId, attempt, path, allowedFiles, trailer, transcriptFile }) => {
      update((world) => world.tirionRuns.push({ itemId, attempt, at: new Date().toISOString() }));
      appendLine(transcriptFile, JSON.stringify({ type: "fake-tirion.started", itemId, attempt }));
      if (tirionDelayMs > 0) await pause(tirionDelayMs);
      const hints = hintsFor(allowedFiles);
      if (hints.tirionFails) {
        appendLine(transcriptFile, JSON.stringify({ type: "fake-tirion.failed", itemId, attempt }));
        return { status: "failed", summary: "Could not find a change that keeps behaviour identical.", filesChanged: [], exitCode: 1, transcriptFile };
      }
      const commit = update((world) => {
        const entry = {
          sha: sha(itemId, String(attempt), String(world.seq)),
          trailer,
          attempt,
          files: allowedFiles,
          lintClean: attempt > (hints.lintFailAttempts ?? 0)
        };
        branchOf(world, path).commits.push(entry);
        return entry;
      });
      appendLine(transcriptFile, JSON.stringify({ type: "fake-tirion.committed", itemId, attempt, sha: commit.sha }));
      return { status: "succeeded", commitSha: commit.sha, summary: `Fixed the listed issues in ${allowedFiles.join(", ")}.`, filesChanged: allowedFiles, exitCode: 0, transcriptFile };
    }
  };

  const verifier = {
    verify: async ({ path, baseSha, allowedFiles, maxDiffLines }) => {
      const branch = branchOf(load(), path);
      const commit = branch.commits.at(-1);
      const files = [...new Set(branch.commits.flatMap((entry) => entry.files))];
      const violations = [];
      if (!commit || headOf(branch) === baseSha) violations.push("There is no commit on the branch.");
      for (const file of files) if (!allowedFiles.includes(file)) violations.push(`${file} is outside the brief.`);
      if (files.length * LINES_PER_FILE > maxDiffLines) violations.push(`The diff is larger than ${maxDiffLines} lines.`);
      const lintIssues = commit && !commit.lintClean
        ? commit.files.map((file) => ({ file, line: 8, rule: "javascript:S3776", message: "Cognitive Complexity is still 17 (15 allowed)." }))
        : [];
      const tests = { passed: Boolean(commit), summary: commit ? "12 passed" : "not run: nothing to test" };
      const lint = { passed: lintIssues.length === 0, issues: lintIssues };
      const scope = { passed: violations.length === 0, violations };
      return { passed: tests.passed && lint.passed && scope.passed, tests, lint, scope };
    }
  };

  return { kind: "fake", sonar, git, github, tirion, verifier, world: load };
}

/** A fixture issue as the real Sonar adapter would return it: without the `fake` test hints. */
function withoutHints(issue) {
  const copy = { ...issue };
  delete copy.fake;
  return copy;
}

function prByNumber(world, number) {
  const pr = world.prs.find((entry) => entry.number === number);
  if (!pr) throw new Error(`No fake pull request #${number}.`);
  return pr;
}
