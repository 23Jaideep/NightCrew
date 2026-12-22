/**
 * The `verifier` adapter of `src/contracts.mjs`: tests, Sonar lint and the scope check on one
 * item's commit, in its worktree. `passed` is true only when all three pass.
 *
 * - tests: `npm ci` once per worktree (`npm install --no-package-lock` when there is no lockfile),
 *   then `npm test`, each with a timeout. The commands run without the night's secrets (tokens and
 *   keys are removed from their environment) and with `CI=true`.
 * - lint: ESLint on the changed JS files at HEAD, with the target's own `eslint.config.*` when its
 *   root has one, else the `eslint-plugin-sonarjs` recommended rules. Only issues the change
 *   introduced count: each file is linted at `baseSha` too, so the file's existing backlog (other
 *   Sonar issues on the same file) does not fail every attempt.
 * - scope: every changed file is in `allowedFiles`, at most `maxDiffLines` lines changed, no test
 *   file deleted, and at least one commit on the branch.
 *
 * Everything is read from commits (`baseSha`, HEAD), so verifying the same commit twice gives the
 * same answer.
 */
import { ESLint } from "eslint";
import sonarjs from "eslint-plugin-sonarjs";
import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import process from "node:process";
import { clip } from "../../json-text.mjs";
import { defaultExec } from "./git.mjs";

const SHA = /^[0-9a-f]{4,64}$/i;
const TARGET_CONFIGS = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts"];
const SHIPPED_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx"]);
const TARGET_EXTENSIONS = new Set([...SHIPPED_EXTENSIONS, ".ts", ".mts", ".cts", ".tsx"]);
const TEST_FILE = /(?:(?:^|\/)(?:test|tests|__tests__|spec)\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
/** Environment variables that look like credentials never reach the target's tests. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|_KEY$)/i;
const SUMMARY_CHARS = 1500;

/** The sonarjs recommended rules, for a target without an ESLint config of its own. */
const SHIPPED_CONFIG = [
  { files: ["**/*.{js,mjs,jsx}"], ...sonarjs.configs.recommended, languageOptions: { ecmaVersion: "latest", sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } } },
  { files: ["**/*.cjs"], ...sonarjs.configs.recommended, languageOptions: { ecmaVersion: "latest", sourceType: "commonjs" } }
];

const normalize = (file) => String(file).replaceAll("\\", "/").replace(/^\.\//, "");

/** How to run npm: through node and npm-cli.js where it can be found (Windows cannot exec `npm.cmd` without a shell). */
export function resolveNpm(env = process.env) {
  const candidates = [
    env.npm_execpath,
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
  ];
  const cli = candidates.find((file) => file && /npm-cli\.[cm]?js$/.test(file) && existsSync(file));
  if (cli) return [process.execPath, cli];
  return process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", "npm"] : ["npm"];
}

/** The host environment without credentials, for commands that run the target's (Tirion-edited) code. */
export function testEnv(env = process.env) {
  const safe = Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
  return { ...safe, CI: "true", GIT_TERMINAL_PROMPT: "0" };
}

function tail(text) {
  const value = String(text ?? "").trim();
  return value.length <= SUMMARY_CHARS ? value : `[...] ${value.slice(-SUMMARY_CHARS)}`;
}

function messageKey(message) {
  return `${message.ruleId}\u0000${message.message}`;
}

/** Messages of `after` that `before` does not account for, matched by rule and message text. */
function introduced(before, after) {
  const left = new Map();
  for (const message of before) left.set(messageKey(message), (left.get(messageKey(message)) ?? 0) + 1);
  return after.filter((message) => {
    const count = left.get(messageKey(message)) ?? 0;
    if (count === 0) return true;
    left.set(messageKey(message), count - 1);
    return false;
  });
}

/**
 * @param {object} [options]
 * @param {string[]} [options.npm]              How to start npm (default: `resolveNpm()`).
 * @param {string[] | null} [options.installCommand] Overrides `npm ci`; `null` skips installing.
 * @param {string[]} [options.testCommand]      Overrides `npm test`.
 * @param {string} [options.testDir]           `TARGET_TEST_DIR`: the folder, relative to the worktree, that
 *   install and tests run in (e.g. `frontend` in a repo whose package.json is not at the root).
 * @param {number} [options.installTimeoutSeconds] Default 900.
 * @param {number} [options.testTimeoutSeconds] Default 900.
 * @param {typeof defaultExec} [options.exec]
 */
export function createVerifierAdapter({ npm = resolveNpm(), installCommand, testCommand, testDir, installTimeoutSeconds = 900, testTimeoutSeconds = 900, exec = defaultExec } = {}) {
  async function git(path, args) {
    try {
      const { stdout } = await exec("git", args, { cwd: path, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return String(stdout);
    } catch (error) {
      throw new Error(`git ${args[0]} failed: ${String(error.stderr ?? "").trim() || error.message}`, { cause: error });
    }
  }

  /** Runs one command; resolves `{ ok, output }`, never rejects. */
  async function runStep(path, [file, ...args], timeoutSeconds) {
    try {
      const { stdout, stderr } = await exec(file, args, { cwd: path, env: testEnv(), timeout: timeoutSeconds * 1000 });
      return { ok: true, output: `${stdout}\n${stderr}` };
    } catch (error) {
      const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
      if (error.killed || error.signal === "SIGTERM") return { ok: false, output: `timed out after ${timeoutSeconds} s\n${output}` };
      const exit = typeof error.code === "number" ? `exit ${error.code}` : error.message;
      return { ok: false, output: `${exit}\n${output}` };
    }
  }

  async function runTests(worktree) {
    const path = testDir ? join(worktree, testDir) : worktree;
    const where = testDir ? `${testDir}/` : "the worktree";
    if (testDir && !existsSync(path)) return { passed: false, summary: `not run: TARGET_TEST_DIR ${testDir} does not exist in the worktree.` };
    const hasPackage = existsSync(join(path, "package.json"));
    if (!testCommand && !hasPackage) return { passed: false, summary: `not run: ${where} has no package.json, so there is no test command.` };
    let install = installCommand;
    if (install === undefined) install = existsSync(join(path, "package-lock.json")) ? [...npm, "ci", "--no-audit", "--no-fund"] : [...npm, "install", "--no-audit", "--no-fund", "--no-package-lock"];
    if (install && hasPackage && !existsSync(join(path, "node_modules"))) {
      const installed = await runStep(path, install, installTimeoutSeconds);
      if (!installed.ok) return { passed: false, summary: clip(`Installing dependencies failed: ${tail(installed.output)}`, SUMMARY_CHARS + 100) };
    }
    const tested = await runStep(path, testCommand ?? [...npm, "test"], testTimeoutSeconds);
    return { passed: tested.ok, summary: tail(tested.output) || (tested.ok ? "tests passed" : "tests failed") };
  }

  async function lintVersion(eslint, path, file, sha) {
    let code;
    try {
      code = await git(path, ["show", `${sha}:${file}`]);
    } catch {
      return []; // the file does not exist at that commit (added by the change)
    }
    const [result] = await eslint.lintText(code, { filePath: join(path, file) });
    return (result?.messages ?? []).filter((message) => message.ruleId || message.fatal);
  }

  async function lintWith(eslint, path, files, baseSha) {
    const issues = [];
    for (const file of files) {
      const before = await lintVersion(eslint, path, file, baseSha);
      const after = await lintVersion(eslint, path, file, "HEAD");
      for (const message of introduced(before, after)) {
        issues.push({ file, line: message.line, rule: message.ruleId ?? "parsing-error", message: message.message });
      }
    }
    return issues;
  }

  async function runLint(path, files, baseSha) {
    const hasTargetConfig = TARGET_CONFIGS.some((name) => existsSync(join(path, name)));
    let config = "shipped";
    let issues;
    if (hasTargetConfig) {
      try {
        const own = files.filter((file) => TARGET_EXTENSIONS.has(extname(file).toLowerCase()));
        issues = await lintWith(new ESLint({ cwd: path }), path, own, baseSha);
        config = "target";
        return { passed: issues.length === 0, issues, config, notLinted: files.filter((file) => !own.includes(file)) };
      } catch (error) {
        config = `shipped (the target's ESLint config could not be used: ${clip(error.message, 300)})`;
      }
    }
    const linted = files.filter((file) => SHIPPED_EXTENSIONS.has(extname(file).toLowerCase()));
    issues = await lintWith(new ESLint({ cwd: path, overrideConfigFile: true, overrideConfig: SHIPPED_CONFIG }), path, linted, baseSha);
    return { passed: issues.length === 0, issues, config, notLinted: files.filter((file) => !linted.includes(file)) };
  }

  return {
    async verify({ path, baseSha, allowedFiles, maxDiffLines }) {
      if (!SHA.test(String(baseSha))) throw new TypeError(`Not a commit id: "${baseSha}".`);
      const head = (await git(path, ["rev-parse", "HEAD"])).trim();
      const base = (await git(path, ["rev-parse", baseSha])).trim();
      if (head === base) {
        return {
          passed: false,
          tests: { passed: false, summary: "not run: there is no commit on the branch." },
          lint: { passed: true, issues: [] },
          scope: { passed: false, violations: ["There is no commit on the branch."] }
        };
      }

      const statuses = (await git(path, ["diff", "--name-status", "-z", "--no-renames", baseSha, "HEAD", "--"])).split("\0").filter(Boolean);
      const changes = [];
      for (let index = 0; index + 1 < statuses.length; index += 2) changes.push({ status: statuses[index], file: normalize(statuses[index + 1]) });
      const numstat = (await git(path, ["diff", "--numstat", "-z", "--no-renames", baseSha, "HEAD", "--"])).split("\0").filter(Boolean);
      const linesChanged = numstat.reduce((sum, record) => {
        const [added, deleted] = record.split("\t");
        return sum + (Number(added) || 0) + (Number(deleted) || 0);
      }, 0);

      const allowed = new Set((allowedFiles ?? []).map(normalize));
      const violations = [];
      for (const { file } of changes) if (!allowed.has(file)) violations.push(`${file} is outside the brief.`);
      for (const { status, file } of changes) if (status === "D" && TEST_FILE.test(file)) violations.push(`The test file ${file} was deleted.`);
      if (linesChanged > maxDiffLines) violations.push(`The diff changes ${linesChanged} lines, more than the ${maxDiffLines} allowed.`);
      if (changes.length === 0) violations.push("The branch's commits change no file.");

      const present = changes.filter((change) => change.status !== "D").map((change) => change.file);
      const tests = await runTests(path);
      const lint = await runLint(path, present, baseSha);
      const scope = { passed: violations.length === 0, violations };
      return { passed: tests.passed && lint.passed && scope.passed, tests, lint, scope };
    }
  };
}
