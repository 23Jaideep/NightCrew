import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

const DEFAULTS = Object.freeze({
  model: "offline",
  integrations: "fake",
  nightEnd: "07:00",
  maxItemsPerNight: 10,
  maxAttempts: 3,
  maxDiffLines: 200,
  maxCandidates: 30,
  rescanMinutes: 30,
  gateTimeoutMinutes: 15,
  gatePollSeconds: 30,
  tirionTimeoutSeconds: 1200,
  maxFailuresPerIssue: 2
});

/**
 * Reads settings from the environment. A `.env` file in `cwd` is loaded first when the real
 * process environment is used; variables already set in the shell win over the file.
 * Secrets (tokens, API keys) are not copied here: the integrations read them from `env` themselves.
 */
export function loadConfig({ env = process.env, cwd = process.cwd() } = {}) {
  const envFile = resolve(cwd, ".env");
  if (env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);

  const integrations = text(env.NIGHTSHIFT_INTEGRATIONS) ?? DEFAULTS.integrations;
  if (integrations !== "fake" && integrations !== "real") {
    throw new TypeError(`NIGHTSHIFT_INTEGRATIONS must be "fake" or "real", not "${integrations}".`);
  }
  const stateDir = resolve(cwd, text(env.NIGHTSHIFT_STATE_DIR) ?? "state");

  return Object.freeze({
    model: text(env.OMEGA_MODEL) ?? DEFAULTS.model,
    integrations,
    stateDir,
    runsDir: resolve(cwd, text(env.NIGHTSHIFT_RUNS_DIR) ?? "runs"),
    fakeDir: resolve(cwd, text(env.NIGHTSHIFT_FAKE_DIR) ?? resolve(stateDir, "fake")),
    nightEnd: clock(env.NIGHT_WINDOW_END) ?? DEFAULTS.nightEnd,
    maxItemsPerNight: positiveInt(env, "MAX_ITEMS_PER_NIGHT", DEFAULTS.maxItemsPerNight),
    maxAttempts: positiveInt(env, "MAX_TIRION_ATTEMPTS", DEFAULTS.maxAttempts),
    maxDiffLines: positiveInt(env, "MAX_DIFF_LINES", DEFAULTS.maxDiffLines),
    maxCandidates: positiveInt(env, "MAX_SCOUT_CANDIDATES", DEFAULTS.maxCandidates),
    rescanMinutes: positiveInt(env, "RESCAN_MINUTES", DEFAULTS.rescanMinutes),
    gateTimeoutMinutes: positiveInt(env, "SONAR_GATE_TIMEOUT_MINUTES", DEFAULTS.gateTimeoutMinutes),
    gatePollSeconds: positiveInt(env, "SONAR_GATE_POLL_SECONDS", DEFAULTS.gatePollSeconds),
    maxFailuresPerIssue: positiveInt(env, "MAX_FAILURES_PER_ISSUE", DEFAULTS.maxFailuresPerIssue),
    target: Object.freeze({
      repoDir: text(env.TARGET_REPO_DIR) ? resolve(cwd, env.TARGET_REPO_DIR) : undefined,
      slug: text(env.TARGET_REPO_SLUG),
      baseBranch: text(env.TARGET_BASE_BRANCH) ?? "main",
      testDir: relativeDir(env.TARGET_TEST_DIR, "TARGET_TEST_DIR"),
      worktreesDir: resolve(cwd, text(env.TARGET_WORKTREES_DIR) ?? resolve(stateDir, "worktrees"))
    }),
    sonar: Object.freeze({
      organization: text(env.SONAR_ORGANIZATION),
      projectKey: text(env.SONAR_PROJECT_KEY),
      hostUrl: text(env.SONAR_HOST_URL) ?? "https://sonarcloud.io"
    }),
    tirion: Object.freeze({
      bin: text(env.TIRION_BIN) ?? "tirion",
      timeoutSeconds: positiveInt(env, "TIRION_TIMEOUT_SECONDS", DEFAULTS.tirionTimeoutSeconds),
      passEnv: list(env.TIRION_PASS_ENV),
      outputSchema: onOff(env.TIRION_OUTPUT_SCHEMA, "TIRION_OUTPUT_SCHEMA")
    })
  });
}

function text(value) {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/** `on`/`true`/`1` or `off`/`false`/`0` (default off). */
function onOff(value, name) {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined || ["off", "false", "0"].includes(raw)) return false;
  if (["on", "true", "1"].includes(raw)) return true;
  throw new TypeError(`${name} must be on or off, not "${value}".`);
}

/** A folder inside the repository, `/`-separated; refuses absolute paths and `..`. */
function relativeDir(value, name) {
  const given = text(value)?.replaceAll("\\", "/");
  if (given === undefined) return undefined;
  const parts = given.split("/").filter((part) => part && part !== ".");
  if (given.startsWith("/") || /^[a-z]:/i.test(given) || parts.includes("..")) {
    throw new TypeError(`${name} must be a folder inside the target repository, not "${value}".`);
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

function list(value) {
  return (text(value) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function clock(value) {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new TypeError(`NIGHT_WINDOW_END must look like 07:00, not "${raw}".`);
  }
  return `${match[1].padStart(2, "0")}:${match[2]}`;
}

function positiveInt(env, name, fallback) {
  const raw = text(env[name]);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} must be a whole number of 1 or more, not "${raw}".`);
  return value;
}
