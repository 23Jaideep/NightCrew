import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../../src/config.mjs";
import { assertIntegrations } from "../../../src/contracts.mjs";
import { loadIntegrations } from "../../../src/integrations/index.mjs";
import { createRealIntegrations, realSettingsProblems } from "../../../src/integrations/real/index.mjs";
import { tempDir } from "../../core/fixtures.mjs";

const SONAR_TOKEN = "test-sonar-token";
const GITHUB_TOKEN = "test-github-token";

/** A config for `real` whose target checkout is a folder with a `.git` (no real git needed). */
function setup(overrides = {}) {
  const cwd = tempDir("nightshift-real-");
  mkdirSync(join(cwd, "target", ".git"), { recursive: true });
  const env = {
    NIGHTSHIFT_INTEGRATIONS: "real",
    TARGET_REPO_DIR: "target",
    TARGET_REPO_SLUG: "octo/target",
    SONAR_HOST_URL: "https://sonar.example",
    SONAR_ORGANIZATION: "octo",
    SONAR_PROJECT_KEY: "octo_target",
    SONAR_TOKEN,
    GITHUB_TOKEN,
    TIRION_PASS_ENV: "ANTHROPIC_API_KEY",
    ANTHROPIC_API_KEY: "test-model-key",
    ...overrides
  };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return { cwd, env, config: loadConfig({ env, cwd }) };
}

/** A `fetch` that answers by `origin + pathname` and records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (href, init = {}) => {
    const url = new URL(href);
    const key = `${url.origin}${url.pathname}`;
    calls.push({ key, authorization: init.headers?.Authorization });
    const answer = routes[key]?.();
    if (!answer) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  return { fetch, calls };
}

test("real: every missing setting is reported at once, by name, without secret values", async () => {
  const { config, env } = setup({ TARGET_REPO_SLUG: "owner/repo", SONAR_PROJECT_KEY: undefined, SONAR_TOKEN: undefined, ANTHROPIC_API_KEY: undefined });
  await assert.rejects(createRealIntegrations(config, env), (error) => {
    assert.match(error.message, /^The real integrations cannot start:/);
    assert.match(error.message, /TARGET_REPO_SLUG is still the placeholder "owner\/repo"/);
    assert.match(error.message, /SONAR_PROJECT_KEY is not set/);
    assert.match(error.message, /SONAR_TOKEN is not set/);
    assert.match(error.message, /TIRION_PASS_ENV names ANTHROPIC_API_KEY, which is not set/);
    assert.doesNotMatch(error.message, /GITHUB_TOKEN is not set/);
    assert.ok(!error.message.includes(GITHUB_TOKEN), "a secret's value never appears");
    return true;
  });

  const empty = loadConfig({ env: { NIGHTSHIFT_INTEGRATIONS: "real" }, cwd: tempDir() });
  assert.deepEqual(realSettingsProblems(empty, {}), [
    "TARGET_REPO_DIR is not set (the target repository's local checkout).",
    "TARGET_REPO_SLUG is not set (owner/repo on GitHub).",
    "SONAR_ORGANIZATION is not set.",
    "SONAR_PROJECT_KEY is not set.",
    "SONAR_TOKEN is not set.",
    "GITHUB_TOKEN is not set."
  ]);

  const notGit = setup({ TARGET_REPO_DIR: "missing" });
  assert.match(realSettingsProblems(notGit.config, notGit.env)[0], /TARGET_REPO_DIR \(.*missing\) is not a git checkout/);
  assert.deepEqual(realSettingsProblems(setup().config, setup().env), []);
});

test("real: the adapters are wired to the config, and each token goes only to its own service", async (t) => {
  let analysed = "old111";
  const { fetch, calls } = fakeFetch({
    "https://api.github.com/repos/octo/target/pulls/7": () => ({ number: 7, html_url: "u", draft: true, state: "open", labels: [], head: { sha: "NEW222" } }),
    "https://sonar.example/api/project_pull_requests/list": () => ({ pullRequests: [{ key: "7", commit: { sha: analysed } }] }),
    "https://sonar.example/api/qualitygates/project_status": () => ({ projectStatus: { status: "OK", conditions: [] } })
  });
  const execCalls = [];
  const exec = async (file, args, options) => {
    execCalls.push({ file, args, env: options.env });
    if (args[0] === "symbolic-ref") return { stdout: "nightshift/n1/item-1\n", stderr: "" };
    if (args[0] === "rev-parse") return { stdout: "abc123\n", stderr: "" };
    return { stdout: "", stderr: "" };
  };
  const { config, env } = setup();
  const integrations = await createRealIntegrations(config, env, { fetch, exec });
  t.after(() => integrations.dispose());

  assert.equal(integrations.kind, "real");
  assert.equal(assertIntegrations(integrations), integrations);

  const stale = await integrations.sonar.getPullRequestGate({ pullRequest: 7 });
  assert.equal(stale.status, "pending", "an earlier attempt's analysis is not taken for the PR's new head");
  assert.equal(stale.expectedRevision, "NEW222");
  analysed = "new222";
  assert.equal((await integrations.sonar.getPullRequestGate({ pullRequest: 7 })).status, "passed");

  for (const call of calls) {
    const expected = call.key.startsWith("https://sonar.example/") ? SONAR_TOKEN : GITHUB_TOKEN;
    assert.equal(call.authorization, `Bearer ${expected}`, call.key);
  }
  assert.ok(calls.some((call) => call.key.startsWith("https://api.github.com/")));

  await integrations.git.push({ path: join(config.target.worktreesDir, "item-1"), branch: "nightshift/n1/item-1" });
  const push = execCalls.find((call) => call.args[0] === "push");
  assert.equal(push.file, "git");
  assert.deepEqual(push.args.slice(-2), ["origin", "refs/heads/nightshift/n1/item-1:refs/heads/nightshift/n1/item-1"]);
  const basic = Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString("base64");
  assert.equal(push.env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${basic}`, "git pushes with GITHUB_TOKEN");
  assert.ok(execCalls.every((call) => !call.args.join(" ").includes(GITHUB_TOKEN)));
});

test("real: NIGHTSHIFT_INTEGRATIONS=real loads this entry through the loader and passes the startup check", async () => {
  const { config, env } = setup();
  assert.equal(config.integrations, "real");
  const integrations = await loadIntegrations(config, env);
  try {
    assert.equal(integrations.kind, "real");
    assert.equal(typeof integrations.github.headSha, "function");
  } finally {
    integrations.dispose();
  }

  const again = await loadIntegrations(config, env);
  again.dispose();

  const broken = setup({ GITHUB_TOKEN: undefined });
  await assert.rejects(loadIntegrations(broken.config, broken.env), /GITHUB_TOKEN is not set/);
});
