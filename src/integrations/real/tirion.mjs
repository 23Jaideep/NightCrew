/**
 * The `tirion` adapter of `src/contracts.mjs`: Tirion run headless as a supervised worker (cookbook
 * recipe 52), through Omega's `SubagentSupervisor` + `CommandSubagentRunner` in a
 * `LocalSandbox({ inheritEnv: false })`, so Tirion sees no secret except the variables named in
 * `TIRION_PASS_ENV` (its own provider keys).
 *
 * One `runFix` call:
 * 1. sweeps sessions a crashed process left `running` (once per process, fixed `supervisorId`);
 * 2. throws away uncommitted leftovers of a killed run in the worktree, so Tirion starts clean;
 * 3. runs `tirion -C <worktree> --mode build --prompt - --format jsonl --result-file <file>
 *    --output-last-message <file> --timeout <s> --prompt-permission-mode allow-and-record` (plus
 *    `--output-schema @schemas/fix-result.json` when TIRION_OUTPUT_SCHEMA=on: a Claude plan route
 *    refuses it), the prompt on stdin,
 *    streaming the jsonl transcript to `transcriptFile`;
 * 4. on success commits everything Tirion changed with `Nightshift-Item: <trailer>` (the verifier's
 *    scope check catches files outside the brief); on any other outcome it puts the worktree back to
 *    the commit it started from, so verification never sees half-made edits.
 *
 * The session store is encrypted by Omega with the key in `$OMEGA_HOME/store.key` (default `~/.omega`).
 * Omega allows one live supervisor per id in a process: call `dispose()` before making another adapter.
 */
import { CommandSubagentRunner, FileSubagentSessionStore, LocalSandbox, SubagentSupervisor } from "@future-agi/omega-core";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ITEM_TRAILER } from "../../contracts.mjs";
import { clip } from "../../json-text.mjs";
import { appendLine } from "../../fs-atomic.mjs";
import { defaultExec } from "./git.mjs";

export const TIRION_SUPERVISOR_ID = "nightshift-tirion";
export const DEFAULT_FIX_SCHEMA = fileURLToPath(new URL("../../../schemas/fix-result.json", import.meta.url));
const SWEEP_REASON = "Night Shift restarted before this Tirion run finished.";
const BOT = Object.freeze({ name: "Night Shift", email: "nightshift@users.noreply.github.com" });
const MAX_SUMMARY_CHARS = 2000;
/** Not secrets: Windows programs need them to start, find their profile and open sockets. */
const WINDOWS_BASE_ENV = Object.freeze(["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]);

/** The prompt Tirion reads on stdin. */
export function fixPrompt({ brief, findings = [], allowedFiles }) {
  const lines = [String(brief ?? "").trim(), ""];
  if (findings.length > 0) {
    lines.push("The previous attempt was not accepted. Address every finding:", ...findings.map((finding) => `- ${finding}`), "");
  }
  lines.push(
    "Rules:",
    `- Change only these files: ${allowedFiles.join(", ")}.`,
    "- Keep behaviour identical and keep the tests passing.",
    "- Do not commit, push, or create or switch branches: the change is committed for you.",
    "- When you are done, answer with the JSON object the output schema asks for."
  );
  return lines.join("\n");
}

function readResult(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function text(value) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value.trim() : JSON.stringify(value);
}

/** The contract status: success needs a clean exit and Tirion's own `success` classification. */
function runStatus(session, result) {
  const status = session.result?.status ?? session.status;
  const classification = String(result?.exit_classification ?? "");
  if (status === "timed_out" || classification.includes("timeout") || classification.includes("timed_out")) return "timed_out";
  if (status === "cancelled") return "cancelled";
  if (status === "succeeded" && classification === "success") return "succeeded";
  return "failed";
}

/** Tirion's final answer (`--output-last-message`), or undefined when it wrote none. */
function readLastMessage(file) {
  return existsSync(file) ? text(readFileSync(file, "utf8")) || undefined : undefined;
}

function summaryOf(session, result, status, lastMessage) {
  const own = text(result?.structured_output?.summary) || (status === "succeeded" ? lastMessage : undefined);
  if (own) return clip(own, MAX_SUMMARY_CHARS);
  const reason = text(result?.error) || text(result?.structured_output_error) || text(result?.outcome?.reason) || text(session.error) || text(session.result?.stderr);
  return clip(reason || `Tirion ${status}.`, MAX_SUMMARY_CHARS);
}

/**
 * @param {object} options
 * @param {string} options.sessionsFile        Omega session store, e.g. `state/subagent-sessions.json`.
 * @param {string} [options.bin]               `TIRION_BIN`, default `tirion`.
 * @param {string[]} [options.binArgs]         Arguments before Tirion's own (for a wrapper or a test double).
 * @param {number} [options.timeoutSeconds]    `TIRION_TIMEOUT_SECONDS`, default 1200.
 * @param {number} [options.graceSeconds]      Extra time before the supervisor kills a Tirion that ignored its own timeout.
 * @param {string[]} [options.passEnv]         `TIRION_PASS_ENV`: the only host variables Tirion gets, besides PATH/HOME/temp.
 * @param {string | null} [options.schemaFile] Passed as `--output-schema` when set (e.g. `DEFAULT_FIX_SCHEMA`); default none.
 * @param {{ name: string, email: string }} [options.author] Identity of the fix commits.
 * @param {typeof defaultExec} [options.exec]  Runs git.
 */
export function createTirionAdapter({
  sessionsFile,
  bin = "tirion",
  binArgs = [],
  timeoutSeconds = 1200,
  graceSeconds = 60,
  passEnv = [],
  schemaFile = null,
  author = BOT,
  exec = defaultExec
} = {}) {
  if (!sessionsFile) throw new TypeError("The tirion adapter needs a sessions file (state/subagent-sessions.json).");
  if (schemaFile && !existsSync(schemaFile)) throw new TypeError(`The Tirion output schema is missing: ${schemaFile}.`);
  const timeoutMs = (timeoutSeconds + graceSeconds) * 1000;
  const secretEnv = [...new Set([...(process.platform === "win32" ? WINDOWS_BASE_ENV : []), ...passEnv])];
  const identity = ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "-c", "commit.gpgsign=false"];
  const supervisor = new SubagentSupervisor({
    runner: new CommandSubagentRunner({ defaultTimeoutMs: timeoutMs }),
    store: new FileSubagentSessionStore(sessionsFile),
    supervisorId: TIRION_SUPERVISOR_ID
  });

  let swept;
  function sweepOnce() {
    swept ??= supervisor.sweepStaleSessions(SWEEP_REASON).catch((error) => {
      swept = undefined;
      throw error;
    });
    return swept;
  }

  async function git(path, args) {
    try {
      const { stdout } = await exec("git", args, { cwd: path, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return String(stdout);
    } catch (error) {
      const command = args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? args[0];
      throw new Error(`git ${command} failed: ${text(error.stderr) || error.message}`, { cause: error });
    }
  }
  const head = async (path) => (await git(path, ["rev-parse", "HEAD"])).trim();
  const discardLeftovers = async (path, commit = "HEAD") => {
    await git(path, ["reset", "--hard", "--quiet", commit]);
    await git(path, ["clean", "-fd", "--quiet"]);
  };

  /** Commits what Tirion changed with the item trailer; undefined when nothing changed. */
  async function commitChange({ path, before, itemId, attempt, trailer, summary }) {
    // Tirion was told not to commit; if it did anyway, redo its commit with the trailer.
    if ((await head(path)) !== before) await git(path, ["reset", "--soft", "--quiet", before]);
    await git(path, ["add", "-A"]);
    const files = (await git(path, ["diff", "--cached", "--name-only", "-z"])).split("\0").filter(Boolean);
    if (files.length === 0) return undefined;
    await git(path, [...identity, "commit", "--quiet", "-m", `fix(nightshift): ${itemId} attempt ${attempt}`, "-m", summary || "No summary.", "-m", `${ITEM_TRAILER}: ${trailer}`]);
    return { sha: await head(path), files };
  }

  async function runTirion({ itemId, attempt, path, trailer, prompt, transcriptFile, resultFile, lastMessageFile }) {
    const args = [
      ...binArgs,
      "-C", path,
      "--mode", "build",
      "--prompt", "-",
      "--format", "jsonl",
      ...(schemaFile ? ["--output-schema", `@${schemaFile}`] : []),
      "--result-file", resultFile,
      "--output-last-message", lastMessageFile,
      "--timeout", String(timeoutSeconds),
      "--prompt-permission-mode", "allow-and-record"
    ];
    const sandbox = new LocalSandbox({ mode: "local", root: path, inheritEnv: false, secretEnv, timeoutMs });
    try {
      const started = await supervisor.start({
        task: prompt,
        profile: { id: "tirion", name: "Tirion", runtime: "code-agent", command: bin, args, timeoutMs },
        sandbox,
        timeoutMs,
        metadata: { itemId, attempt, trailer },
        onStdoutChunk: (chunk) => appendFileSync(transcriptFile, chunk)
      });
      return await supervisor.wait(started.id);
    } finally {
      await sandbox.dispose?.();
    }
  }

  return {
    /** Releases the supervisor id: Omega allows one live supervisor per id in a process. */
    dispose() {
      supervisor.dispose();
    },

    async runFix({ itemId, attempt, path, brief, findings = [], allowedFiles, trailer, transcriptFile }) {
      await sweepOnce();
      await discardLeftovers(path);
      const before = await head(path);
      const resultFile = `${transcriptFile.replace(/\.jsonl$/, "")}.result.json`;
      const lastMessageFile = `${transcriptFile.replace(/\.jsonl$/, "")}.last-message.txt`;
      mkdirSync(dirname(transcriptFile), { recursive: true });
      rmSync(resultFile, { force: true });
      rmSync(lastMessageFile, { force: true });
      appendLine(transcriptFile, JSON.stringify({ type: "nightshift.tirion_started", itemId, attempt, at: new Date().toISOString() }));

      const session = await runTirion({ itemId, attempt, path, trailer, prompt: fixPrompt({ brief, findings, allowedFiles }), transcriptFile, resultFile, lastMessageFile });
      const result = readResult(resultFile);
      const status = runStatus(session, result);
      const summary = summaryOf(session, result, status, readLastMessage(lastMessageFile));
      const outcome = { status, summary, filesChanged: [], exitCode: session.result?.exitCode ?? -1, transcriptFile };
      appendLine(transcriptFile, JSON.stringify({ type: "nightshift.tirion_finished", itemId, attempt, status, exitCode: outcome.exitCode, at: new Date().toISOString() }));

      if (status === "succeeded") {
        const commit = await commitChange({ path, before, itemId, attempt, trailer, summary });
        if (commit) return { ...outcome, commitSha: commit.sha, filesChanged: commit.files };
        outcome.status = "failed";
        outcome.summary = clip(`Tirion finished but changed no file. ${summary}`, MAX_SUMMARY_CHARS);
      }
      await discardLeftovers(path, before);
      return outcome;
    }
  };
}
