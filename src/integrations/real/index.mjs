/**
 * The real integrations (owner: Yash): the five adapters of `src/contracts.mjs` on SonarQube Cloud,
 * local git worktrees, GitHub, a supervised headless Tirion and the verifier.
 *
 * `src/integrations/index.mjs` loads this file when `NIGHTSHIFT_INTEGRATIONS=real` and checks the
 * result with `assertIntegrations`. Every setting is checked here first, and all problems are reported
 * together, so a missing token fails at startup rather than at 3 a.m.
 *
 * Secrets (`SONAR_TOKEN`, `GITHUB_TOKEN`) are read from `env`, never from `config`, and only their
 * names ever appear in an error message.
 *
 * Wiring beyond the contract: the sonar adapter asks the github adapter for the PR's head commit, so
 * a quality gate SonarQube computed on an earlier attempt's commit is reported as `pending`, not as
 * the new commit's result.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { createGitAdapter, defaultExec } from "./git.mjs";
import { createGithubAdapter } from "./github.mjs";
import { createSonarAdapter } from "./sonar.mjs";
import { DEFAULT_FIX_SCHEMA, createTirionAdapter } from "./tirion.mjs";
import { createVerifierAdapter } from "./verifier.mjs";

/** The value `.env.example` ships with, which is not a real repository. */
const PLACEHOLDER_SLUG = "owner/repo";

function text(value) {
  return (typeof value === "string" ? value.trim() : "") || undefined;
}

function targetProblems(target = {}) {
  const problems = [];
  if (!target.repoDir) problems.push("TARGET_REPO_DIR is not set (the target repository's local checkout).");
  else if (!existsSync(join(target.repoDir, ".git"))) problems.push(`TARGET_REPO_DIR (${target.repoDir}) is not a git checkout.`);
  if (!target.slug) problems.push("TARGET_REPO_SLUG is not set (owner/repo on GitHub).");
  else if (target.slug === PLACEHOLDER_SLUG) problems.push('TARGET_REPO_SLUG is still the placeholder "owner/repo".');
  return problems;
}

function serviceProblems(config, env) {
  const required = {
    SONAR_ORGANIZATION: config.sonar?.organization,
    SONAR_PROJECT_KEY: config.sonar?.projectKey,
    SONAR_TOKEN: text(env.SONAR_TOKEN),
    GITHUB_TOKEN: text(env.GITHUB_TOKEN)
  };
  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => `${name} is not set.`);
}

function tirionProblems(tirion = {}, env) {
  return (tirion.passEnv ?? [])
    .filter((name) => !text(env[name]))
    .map((name) => `TIRION_PASS_ENV names ${name}, which is not set: Tirion would start without it.`);
}

/** Every reason the real integrations cannot start with these settings; empty when they can. */
export function realSettingsProblems(config, env = process.env) {
  return [...targetProblems(config.target), ...serviceProblems(config, env), ...tirionProblems(config.tirion, env)];
}

/**
 * @param {object} config  The frozen object from `src/config.mjs` (`loadConfig`).
 * @param {NodeJS.ProcessEnv} [env]  Where the secrets are read from.
 * @param {{ fetch?: typeof fetch, exec?: typeof defaultExec }} [deps]  For tests: no network, no git.
 */
export async function createRealIntegrations(config, env = process.env, { fetch = globalThis.fetch, exec = defaultExec } = {}) {
  const problems = realSettingsProblems(config, env);
  if (problems.length > 0) {
    throw new Error(`The real integrations cannot start:\n- ${problems.join("\n- ")}\nSet them in .env (see .env.example), or use NIGHTSHIFT_INTEGRATIONS=fake.`);
  }
  const githubToken = text(env.GITHUB_TOKEN);
  const { baseBranch } = config.target;

  const github = createGithubAdapter({ slug: config.target.slug, token: githubToken, baseBranch, fetch });
  const sonar = createSonarAdapter({
    hostUrl: config.sonar.hostUrl,
    organization: config.sonar.organization,
    projectKey: config.sonar.projectKey,
    token: text(env.SONAR_TOKEN),
    fetch,
    expectedRevision: ({ pullRequest }) => github.headSha({ number: Number(pullRequest) })
  });
  const git = createGitAdapter({ repoDir: config.target.repoDir, worktreesDir: config.target.worktreesDir, baseBranch, pushToken: githubToken, exec });
  const tirion = createTirionAdapter({
    sessionsFile: join(config.stateDir, "subagent-sessions.json"),
    bin: config.tirion.bin,
    timeoutSeconds: config.tirion.timeoutSeconds,
    passEnv: config.tirion.passEnv,
    schemaFile: config.tirion.outputSchema ? DEFAULT_FIX_SCHEMA : null,
    exec
  });
  const verifier = createVerifierAdapter({ exec, testDir: config.target.testDir });

  return {
    kind: "real",
    sonar,
    git,
    github,
    tirion,
    verifier,
    /** Releases the Tirion supervisor id (Omega allows one per process), for tests and restarts. */
    dispose() {
      tirion.dispose();
    }
  };
}
