import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { createVerifierAdapter, testEnv } from "../../../src/integrations/real/verifier.mjs";
import { tempDir } from "../../core/fixtures.mjs";

const CLEAN = "export function total(items) {\n  return items.length;\n}\n";
/** One pre-existing sonarjs issue (all branches identical), like a file's Sonar backlog. */
const BACKLOG = "export function pick(flag, run) {\n  if (flag) {\n    run();\n  } else {\n    run();\n  }\n}\n";
/** The tests the fake test command runs: fail when FAIL exists, report whether a secret leaked. */
const TEST_SCRIPT = "const fs = require('node:fs'); if (process.env.NIGHTSHIFT_TEST_TOKEN) { console.log('secret leaked'); process.exit(2); } if (fs.existsSync('FAIL')) { console.log('1 failing'); process.exit(1); } console.log('3 passing');";

function run(cwd, ...args) {
  // The tests drive the git found on PATH on purpose, like the adapter does.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function write(repo, files) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(repo, file));
      continue;
    }
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
}

function commit(repo, files, message = "change") {
  write(repo, files);
  run(repo, "add", "-A");
  run(repo, "commit", "--quiet", "-m", message);
  return run(repo, "rev-parse", "HEAD");
}

/** A repository whose base commit has `files`, and a verifier whose test command is TEST_SCRIPT. */
function setup(files = {}, options = {}) {
  const repo = join(tempDir("nightshift-verify-"), "repo");
  mkdirSync(repo, { recursive: true });
  run(repo, "init", "--quiet", "-b", "main");
  const baseSha = commit(repo, { "src/a.js": CLEAN, "test/a.test.js": "// tests\n", ...files }, "base");
  const verifier = createVerifierAdapter({ installCommand: null, testCommand: [process.execPath, "-e", TEST_SCRIPT], ...options });
  const verify = (extra = {}) => verifier.verify({ path: repo, baseSha, allowedFiles: ["src/a.js"], maxDiffLines: 200, ...extra });
  return { repo, baseSha, verify };
}

test("verifier: TARGET_TEST_DIR runs the tests in that folder, and reports a missing folder or package.json", { timeout: 60_000 }, async () => {
  const cwdTest = [process.execPath, "-e", "process.exit(require('node:path').basename(process.cwd()) === 'frontend' ? 0 : 1)"];
  const inside = setup({ "frontend/index.ts": "export {};\n" }, { testDir: "frontend", testCommand: cwdTest });
  commit(inside.repo, { "src/a.js": CLEAN.replace("items.length", "items.length + 0") });
  assert.equal((await inside.verify()).tests.passed, true);

  const missing = setup({}, { testDir: "frontend" });
  commit(missing.repo, { "src/a.js": CLEAN.replace("items.length", "items.length + 0") });
  assert.match((await missing.verify()).tests.summary, /TARGET_TEST_DIR frontend does not exist/);

  const noPackage = setup({ "frontend/index.ts": "export {};\n" }, { testDir: "frontend", testCommand: undefined });
  commit(noPackage.repo, { "src/a.js": CLEAN.replace("items.length", "items.length + 0") });
  assert.match((await noPackage.verify()).tests.summary, /frontend\/ has no package\.json/);
});

test("verifier: an in-scope, lint-clean change with passing tests passes", { timeout: 60_000 }, async () => {
  const { repo, verify } = setup();
  commit(repo, { "src/a.js": CLEAN.replace("items.length", "items.length + 0") });
  const result = await verify();
  assert.equal(result.passed, true);
  assert.deepEqual(result.tests, { passed: true, summary: "3 passing" });
  assert.deepEqual(result.lint, { passed: true, issues: [], config: "shipped", notLinted: [] });
  assert.deepEqual(result.scope, { passed: true, violations: [] });
  assert.deepEqual(await verify(), result, "verifying the same commit again gives the same answer");
});

test("verifier: lint fails only on issues the change introduced, not on the file's backlog", { timeout: 60_000 }, async () => {
  const { repo, verify } = setup({ "src/a.js": BACKLOG });
  commit(repo, { "src/a.js": BACKLOG.replace("if (flag) {", "const unused = 1;\n  if (flag) {") });
  const failing = await verify();
  assert.equal(failing.passed, false);
  assert.equal(failing.lint.passed, false);
  assert.deepEqual(
    failing.lint.issues.map((issue) => [issue.file, issue.line, issue.rule]),
    [["src/a.js", 2, "sonarjs/no-unused-vars"]],
    "the pre-existing no-all-duplicated-branches issue is not counted"
  );

  commit(repo, { "src/a.js": BACKLOG.replace("export function", "/** Picks. */\nexport function") });
  assert.equal((await verify()).lint.passed, true, "the backlog issue alone does not fail lint");
});

test("verifier: scope violations: other files, a deleted test, too many lines", { timeout: 60_000 }, async () => {
  const { repo, verify } = setup();
  commit(repo, { "src/a.js": `${CLEAN}// x\n`, "src/b.js": "export const b = 1;\n", "test/a.test.js": null, "notes.md": "x\n" });
  const result = await verify({ maxDiffLines: 2 });
  assert.equal(result.passed, false);
  assert.equal(result.tests.passed, true, "tests still run, as evidence for Gatekeeper");
  assert.deepEqual(result.lint.notLinted, ["notes.md"]);
  assert.deepEqual(result.scope.violations, [
    "notes.md is outside the brief.",
    "src/b.js is outside the brief.",
    "test/a.test.js is outside the brief.",
    "The test file test/a.test.js was deleted.",
    "The diff changes 4 lines, more than the 2 allowed."
  ]);
});

test("verifier: no commit on the branch, failing tests, and tests never see secrets", { timeout: 60_000 }, async () => {
  const { repo, baseSha, verify } = setup();
  const none = await verify();
  assert.equal(none.passed, false);
  assert.deepEqual(none.scope.violations, ["There is no commit on the branch."]);
  assert.match(none.tests.summary, /^not run/);

  commit(repo, { "src/a.js": `${CLEAN}// x\n`, FAIL: "" });
  const failed = await verify({ allowedFiles: ["src/a.js", "FAIL"] });
  assert.equal(failed.tests.passed, false);
  assert.match(failed.tests.summary, /exit 1[\s\S]*1 failing/);
  assert.equal(failed.passed, false);

  run(repo, "reset", "--quiet", "--hard", baseSha);
  commit(repo, { "src/a.js": `${CLEAN}// y\n` });
  process.env.NIGHTSHIFT_TEST_TOKEN = "do-not-leak";
  try {
    assert.equal(testEnv().NIGHTSHIFT_TEST_TOKEN, undefined);
    assert.equal(testEnv().CI, "true");
    assert.deepEqual((await verify()).tests, { passed: true, summary: "3 passing" });
  } finally {
    delete process.env.NIGHTSHIFT_TEST_TOKEN;
  }
  await assert.rejects(verify({ baseSha: "--output=x" }), /commit id/);
});

test("verifier: a test command that hangs times out", { timeout: 60_000 }, async () => {
  const { repo, verify } = setup({}, { testCommand: [process.execPath, "-e", "setTimeout(() => {}, 60000)"], testTimeoutSeconds: 1 });
  commit(repo, { "src/a.js": `${CLEAN}// x\n` });
  const result = await verify();
  assert.equal(result.tests.passed, false);
  assert.match(result.tests.summary, /^timed out after 1 s/);
});

test("verifier: the target's own ESLint config is used, and a broken one falls back to sonarjs", { timeout: 60_000 }, async () => {
  const config = 'export default [{ files: ["**/*.js"], rules: { "no-debugger": "error" } }];\n';
  const { repo, verify } = setup({ "eslint.config.mjs": config });
  commit(repo, { "src/a.js": CLEAN.replace("return", "debugger;\n  return") });
  const own = await verify();
  assert.equal(own.lint.config, "target");
  assert.deepEqual(own.lint.issues.map((issue) => issue.rule), ["no-debugger"]);

  commit(repo, { "eslint.config.mjs": 'throw new Error("broken config");\n', "src/a.js": CLEAN.replace("return", "const unused = 1;\n  return") });
  const fallback = await verify({ allowedFiles: ["src/a.js", "eslint.config.mjs"] });
  assert.match(fallback.lint.config, /^shipped \(the target's ESLint config could not be used: .*broken config/);
  assert.ok(fallback.lint.issues.some((issue) => issue.rule === "sonarjs/no-unused-vars"));
});

test("verifier: the default npm flow installs once and runs npm test", { timeout: 120_000 }, async () => {
  const pkg = { name: "verify-target", version: "1.0.0", private: true, scripts: { test: 'node -e "console.log(\'npm test ran\')"' } };
  const { repo, verify } = setup({ "package.json": `${JSON.stringify(pkg, null, 2)}\n` }, { installCommand: undefined, testCommand: undefined });
  commit(repo, { "src/a.js": `${CLEAN}// x\n` });
  const result = await verify();
  assert.equal(result.tests.passed, true, result.tests.summary);
  assert.match(result.tests.summary, /npm test ran/);
});
