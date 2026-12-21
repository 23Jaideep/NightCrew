/**
 * The `git` adapter of `src/contracts.mjs`: local git in `TARGET_REPO_DIR`, one isolated worktree
 * per work item under `TARGET_WORKTREES_DIR`, never the main checkout.
 *
 * Every method is safe to call again after a crash:
 * - `prepareWorktree` reuses the item's branch and worktree, and throws away uncommitted leftovers
 *   inside that worktree only (`reset --hard` + `clean -fd`);
 * - `findItemCommit` finds the commit an earlier run already made, by its exact trailer;
 * - `push` is a plain push of the item branch (never forced, never the base branch).
 *
 * `exec` is injectable; the default runs `git` with `GIT_TERMINAL_PROMPT=0`, so a missing credential
 * fails at once instead of waiting all night for a password prompt. An optional `pushToken` is handed
 * to git through `GIT_CONFIG_*` environment variables, never on the command line.
 */
import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { ITEM_TRAILER } from "../../contracts.mjs";

const PATCH_LIMIT = 20_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SAFE_BRANCH = /^[\w.][\w./-]*$/;
const SAFE_ITEM_ID = /^[\w.-]{1,64}$/;
const SHA = /^[0-9a-f]{4,64}$/i;
const RECORD = "\u001e";
const FIELD = "\u001f";

/** Runs `file` with `args`; resolves `{ stdout, stderr }`, rejects with `stderr` attached. */
export function defaultExec(file, args, options = {}) {
  return new Promise((done, fail) => {
    execFile(file, args, { ...options, maxBuffer: MAX_BUFFER, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        Object.assign(error, { stdout, stderr });
        fail(error);
      } else {
        done({ stdout, stderr });
      }
    });
  });
}

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function assertBranch(branch) {
  if (typeof branch !== "string" || !SAFE_BRANCH.test(branch) || branch.includes("..")) {
    throw new TypeError(`Not a safe branch name: "${branch}".`);
  }
}

function credentialEnv(token, host) {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${host}.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

function gitError(args, error) {
  const exit = typeof error.code === "number" ? ` (exit ${error.code})` : "";
  const detail = String(error.stderr ?? "").trim() || error.message;
  return new Error(`git ${args[0]} failed${exit}: ${detail}`);
}

function parseWorktree(block) {
  const entry = {};
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) entry.path = resolve(line.slice("worktree ".length));
    else if (line.startsWith("branch ")) entry.branch = line.slice("branch ".length);
  }
  return entry;
}

function parseNumstat(record) {
  const [added, deleted, ...path] = record.split("\t");
  return { path: path.join("\t"), additions: Number(added) || 0, deletions: Number(deleted) || 0 };
}

/**
 * @param {object} options
 * @param {string} options.repoDir        `TARGET_REPO_DIR`: the target repository's main checkout.
 * @param {string} options.worktreesDir   `TARGET_WORKTREES_DIR`: where item worktrees are created.
 * @param {string} [options.baseBranch]   `TARGET_BASE_BRANCH`, default `main`.
 * @param {string} [options.remote]       Default `origin`.
 * @param {string} [options.pushToken]    Optional token for pushes (e.g. `GITHUB_TOKEN`).
 * @param {string} [options.credentialHost] The URL prefix the token is for, default https://github.com/.
 * @param {typeof defaultExec} [options.exec]
 */
export function createGitAdapter({ repoDir, worktreesDir, baseBranch = "main", remote = "origin", pushToken, credentialHost = "https://github.com/", exec = defaultExec } = {}) {
  if (!repoDir) throw new TypeError("The git adapter needs TARGET_REPO_DIR (the target repository's checkout).");
  if (!worktreesDir) throw new TypeError("The git adapter needs a worktrees folder (TARGET_WORKTREES_DIR).");
  assertBranch(baseBranch);
  const baseRef = `refs/remotes/${remote}/${baseBranch}`;
  const pushEnv = credentialEnv(pushToken, credentialHost);

  async function git(args, { cwd = repoDir, env = {}, allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env } });
      return String(stdout);
    } catch (error) {
      if (allowFailure) return undefined;
      throw gitError(args, error);
    }
  }

  const headSha = async (path) => (await git(["rev-parse", "HEAD"], { cwd: path })).trim();
  const branchExists = async (branch) => (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true })) !== undefined;

  async function listWorktrees() {
    const out = await git(["worktree", "list", "--porcelain"]);
    return out
      .split(/\r?\n\r?\n/)
      .map(parseWorktree)
      .filter((entry) => entry.path);
  }

  /** Adds the item's worktree: on its existing branch, or on a new branch from the freshly fetched base. */
  async function addWorktree(itemId, branch) {
    if (!SAFE_ITEM_ID.test(String(itemId))) throw new TypeError(`Not a safe item id: "${itemId}".`);
    const path = resolve(worktreesDir, itemId);
    await git(["worktree", "prune"]);
    // A folder left by a crash in the middle of `worktree add` is not a registered worktree: start it again.
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    if (await branchExists(branch)) {
      await git(["worktree", "add", "--quiet", path, branch]);
    } else {
      await git(["fetch", "--quiet", remote, baseBranch]);
      await git(["worktree", "add", "--quiet", "--no-track", "-b", branch, path, baseRef]);
    }
    return path;
  }

  return {
    async prepareWorktree({ itemId, branch }) {
      assertBranch(branch);
      if (branch === baseBranch) throw new Error(`Refusing to work on the base branch ${baseBranch}.`);
      const existing = (await listWorktrees()).find((entry) => entry.branch === `refs/heads/${branch}`);
      let path;
      if (existing) {
        path = existing.path;
        await git(["reset", "--hard", "--quiet", "HEAD"], { cwd: path });
        await git(["clean", "-fd", "--quiet"], { cwd: path });
      } else {
        path = await addWorktree(itemId, branch);
      }
      const baseSha = (await git(["merge-base", "HEAD", baseRef], { cwd: path })).trim();
      return { path, branch, baseSha, headSha: await headSha(path) };
    },

    /** The newest commit on the branch, and not on the base branch, whose trailer is exactly `trailer`. */
    async findItemCommit({ path, trailer }) {
      const format = `--format=%H%x1f%(trailers:key=${ITEM_TRAILER},valueonly,separator=%x1f)%x1e`;
      const out = await git(["log", format, "--fixed-strings", `--grep=${ITEM_TRAILER}: ${trailer}`, "HEAD", "--not", baseRef, "--"], { cwd: path });
      for (const record of out.split(RECORD)) {
        const [sha, ...values] = record.trim().split(FIELD);
        if (SHA.test(sha ?? "") && values.some((value) => value.trim() === trailer)) return { sha };
      }
      return null;
    },

    async diff({ path, baseSha }) {
      if (!SHA.test(String(baseSha))) throw new TypeError(`Not a commit id: "${baseSha}".`);
      const numstat = await git(["diff", "--numstat", "-z", "--no-renames", baseSha, "HEAD", "--"], { cwd: path });
      const files = numstat.split("\0").filter(Boolean).map(parseNumstat);
      const patch = await git(["diff", "--no-renames", "--no-color", baseSha, "HEAD", "--"], { cwd: path });
      return { files, linesChanged: files.reduce((sum, file) => sum + file.additions + file.deletions, 0), patch: patch.slice(0, PATCH_LIMIT) };
    },

    async push({ path, branch }) {
      assertBranch(branch);
      if (branch === baseBranch) throw new Error(`Refusing to push the base branch ${baseBranch}.`);
      const current = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: path, allowFailure: true }))?.trim();
      if (current !== branch) throw new Error(`The worktree at ${path} is on ${current || "a detached HEAD"}, not ${branch}.`);
      // No "+" and no --force: a branch that moved on the remote makes the push fail instead of overwriting it.
      await git(["push", "--quiet", remote, `refs/heads/${branch}:refs/heads/${branch}`], { cwd: path, env: pushEnv });
      return { pushed: true, headSha: await headSha(path) };
    },

    /** Removes the item's worktree folder; the branch stays (a pull request may point at it). */
    async removeWorktree({ path }) {
      const entry = (await listWorktrees()).find((candidate) => samePath(candidate.path, path));
      if (!entry || samePath(entry.path, repoDir)) {
        await git(["worktree", "prune"]);
        return { removed: false };
      }
      await git(["worktree", "remove", "--force", entry.path]);
      return { removed: true };
    }
  };
}
