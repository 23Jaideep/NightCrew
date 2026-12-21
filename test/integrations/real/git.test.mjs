import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { createGitAdapter, defaultExec } from "../../../src/integrations/real/git.mjs";
import { tempDir } from "../../core/fixtures.mjs";

const BRANCH = "nightshift/n1/item-1";
const IDENTITY = ["-c", "user.name=Night Shift Test", "-c", "user.email=nightshift@example.invalid", "-c", "commit.gpgsign=false"];

function run(cwd, ...args) {
  // The tests drive the git found on PATH on purpose, like the adapter does.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd, files, ...messages) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  run(cwd, "add", "-A");
  run(cwd, "commit", "--quiet", ...messages.flatMap((message) => ["-m", message]));
  return run(cwd, "rev-parse", "HEAD");
}

const lf = (text) => text.replaceAll("\r\n", "\n");

/** A bare "origin" and a checkout of it with one commit on main, in a throwaway folder. */
function setup(options = {}) {
  const root = tempDir("nightshift-git-");
  const origin = join(root, "origin.git");
  const repo = join(root, "target");
  const worktrees = join(root, "worktrees");
  run(root, "init", "--quiet", "--bare", "-b", "main", origin);
  run(root, "init", "--quiet", "-b", "main", repo);
  run(repo, "remote", "add", "origin", origin);
  const base = commit(repo, { "src/a.js": "export const a = 1;\n" }, "initial");
  run(repo, "push", "--quiet", "origin", "main");
  return { root, origin, repo, worktrees, base, git: createGitAdapter({ repoDir: repo, worktreesDir: worktrees, ...options }) };
}

test("git: prepareWorktree branches from origin/main, then reuses the worktree and drops leftovers", { timeout: 60_000 }, async () => {
  const { repo, worktrees, base, git } = setup();
  const first = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  assert.deepEqual(first, { path: resolve(worktrees, "item-1"), branch: BRANCH, baseSha: base, headSha: base });
  assert.equal(run(first.path, "symbolic-ref", "--short", "HEAD"), BRANCH);

  const fix = commit(first.path, { "src/a.js": "export const a = 2;\n" }, "fix");
  writeFileSync(join(first.path, "src/a.js"), "half-done edit from a killed run\n");
  writeFileSync(join(first.path, "stray.txt"), "untracked leftover\n");
  commit(repo, { "src/b.js": "export const b = 1;\n" }, "main moves on");
  run(repo, "push", "--quiet", "origin", "main");

  const again = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  assert.deepEqual(again, { path: first.path, branch: BRANCH, baseSha: base, headSha: fix }, "same worktree, same fork point, committed work kept");
  assert.equal(lf(readFileSync(join(first.path, "src/a.js"), "utf8")), "export const a = 2;\n");
  assert.equal(existsSync(join(first.path, "stray.txt")), false);
  assert.equal(lf(readFileSync(join(repo, "src/a.js"), "utf8")), "export const a = 1;\n", "the main checkout is untouched");

  await assert.rejects(git.prepareWorktree({ itemId: "item-x", branch: "main" }), /base branch/);
  await assert.rejects(git.prepareWorktree({ itemId: "../escape", branch: "nightshift/n1/x" }), /safe item id/);
});

test("git: prepareWorktree recovers from a removed worktree and a half-made folder", { timeout: 60_000 }, async () => {
  const { worktrees, base, git } = setup();
  const first = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  const fix = commit(first.path, { "src/a.js": "export const a = 2;\n" }, "fix");
  assert.deepEqual(await git.removeWorktree({ path: first.path }), { removed: true });

  const back = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  assert.equal(back.headSha, fix, "the existing branch is checked out again");
  assert.equal(back.baseSha, base);

  mkdirSync(join(worktrees, "item-2"), { recursive: true });
  writeFileSync(join(worktrees, "item-2", "junk.txt"), "left by a crash\n");
  const second = await git.prepareWorktree({ itemId: "item-2", branch: "nightshift/n1/item-2" });
  assert.equal(second.headSha, base);
  assert.equal(existsSync(join(second.path, "junk.txt")), false);
});

test("git: findItemCommit matches the exact trailer on the item branch only", { timeout: 60_000 }, async () => {
  const { repo, git } = setup();
  commit(repo, { "src/old.js": "old\n" }, "an earlier fix, merged into main", "Nightshift-Item: item-1/a2");
  run(repo, "push", "--quiet", "origin", "main");
  const { path } = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });

  const a1 = commit(path, { "src/a.js": "export const a = 2;\n" }, "fix attempt 1", "Nightshift-Item: item-1/a1");
  const a10 = commit(path, { "src/a.js": "export const a = 3;\n" }, "fix attempt 10", "Nightshift-Item: item-1/a10");
  commit(path, { "src/a.js": "export const a = 4;\n" }, "mentions Nightshift-Item: item-1/a1 in the body", "but has no trailer");

  assert.deepEqual(await git.findItemCommit({ path, trailer: "item-1/a1" }), { sha: a1 }, "a1 does not match a10, nor a mention in prose");
  assert.deepEqual(await git.findItemCommit({ path, trailer: "item-1/a10" }), { sha: a10 });
  assert.equal(await git.findItemCommit({ path, trailer: "item-1/a2" }), null, "commits already on main are not this branch's work");
  assert.equal(await git.findItemCommit({ path, trailer: "item-1/a3" }), null);
});

test("git: diff summarises the branch against its base and cuts the patch", { timeout: 60_000 }, async () => {
  const { git } = setup();
  const { path, baseSha } = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  assert.deepEqual(await git.diff({ path, baseSha }), { files: [], linesChanged: 0, patch: "" });

  commit(path, { "src/a.js": "export const a = 2;\n", "big.txt": `${"x".repeat(25_000)}\n` }, "fix");
  const diff = await git.diff({ path, baseSha });
  assert.deepEqual(diff.files, [
    { path: "big.txt", additions: 1, deletions: 0 },
    { path: "src/a.js", additions: 1, deletions: 1 }
  ]);
  assert.equal(diff.linesChanged, 3);
  assert.equal(diff.patch.length, 20_000);
  assert.ok(diff.patch.startsWith("diff --git a/big.txt b/big.txt"));
  await assert.rejects(git.diff({ path, baseSha: "--output=x" }), /commit id/);
});

test("git: push sends only the item branch and never overwrites a branch that moved", { timeout: 60_000 }, async () => {
  const { root, origin, git } = setup();
  const { path } = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  const fix = commit(path, { "src/a.js": "export const a = 2;\n" }, "fix");

  assert.deepEqual(await git.push({ path, branch: BRANCH }), { pushed: true, headSha: fix });
  assert.equal(run(origin, "rev-parse", `refs/heads/${BRANCH}`), fix);
  assert.deepEqual(await git.push({ path, branch: BRANCH }), { pushed: true, headSha: fix }, "pushing again is a no-op");

  await assert.rejects(git.push({ path, branch: "main" }), /base branch/);
  await assert.rejects(git.push({ path, branch: "nightshift/n1/other" }), /not nightshift\/n1\/other/);

  const other = join(root, "other");
  run(root, "clone", "--quiet", origin, other);
  run(other, "checkout", "--quiet", BRANCH);
  const theirs = commit(other, { "src/a.js": "export const a = 99;\n" }, "someone else's change");
  run(other, "push", "--quiet", "origin", BRANCH);

  commit(path, { "src/a.js": "export const a = 3;\n" }, "fix again");
  await assert.rejects(git.push({ path, branch: BRANCH }), /git push failed/);
  assert.equal(run(origin, "rev-parse", `refs/heads/${BRANCH}`), theirs, "the remote branch was not overwritten");
});

test("git: a push token goes to git through the environment, never the command line", { timeout: 60_000 }, async () => {
  const token = "secret-github-token";
  const calls = [];
  const exec = (file, args, options) => {
    calls.push({ args, env: options.env });
    return defaultExec(file, args, options);
  };
  const { git } = setup({ pushToken: token, exec });
  const { path } = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  commit(path, { "src/a.js": "export const a = 2;\n" }, "fix");
  await git.push({ path, branch: BRANCH });

  assert.ok(calls.every((call) => !call.args.join(" ").includes(token)));
  assert.ok(calls.every((call) => call.env.GIT_TERMINAL_PROMPT === "0"));
  const push = calls.find((call) => call.args[0] === "push");
  assert.equal(push.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  assert.equal(push.env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${basic}`);
  assert.equal(calls.find((call) => call.args[0] === "worktree").env.GIT_CONFIG_VALUE_0, undefined, "only pushes get the token");
});

test("git: removeWorktree keeps the branch and never removes the main checkout", { timeout: 60_000 }, async () => {
  const { repo, git } = setup();
  const { path } = await git.prepareWorktree({ itemId: "item-1", branch: BRANCH });
  assert.deepEqual(await git.removeWorktree({ path }), { removed: true });
  assert.equal(existsSync(path), false);
  assert.ok(run(repo, "rev-parse", "--verify", `refs/heads/${BRANCH}`), "the branch stays");
  assert.deepEqual(await git.removeWorktree({ path }), { removed: false });
  assert.deepEqual(await git.removeWorktree({ path: repo }), { removed: false });
  assert.ok(existsSync(join(repo, "src/a.js")));

  assert.throws(() => createGitAdapter({ worktreesDir: "w" }), /TARGET_REPO_DIR/);
});
