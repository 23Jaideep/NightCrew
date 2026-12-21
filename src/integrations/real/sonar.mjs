/**
 * The `sonar` adapter of `src/contracts.mjs`, on the SonarQube Cloud Web API.
 *
 * - `listOpenIssues()` reads every page of `api/issues/search` for the target project and maps each
 *   issue to the contract's `SonarIssue` (repo-relative `/` path, classic type and severity).
 * - `getPullRequestGate({ pullRequest })` reads `api/qualitygates/project_status` for the pull request.
 *   When `expectedRevision` is given (the PR's head commit, from GitHub), the gate is reported as
 *   `pending` until SonarQube Cloud has analysed exactly that commit, so a retry's new push is never
 *   judged by the previous attempt's analysis.
 *
 * `fetch` is injectable so the tests run with no network. The token is only ever sent in the
 * Authorization header; it never appears in a result or an error message.
 */

const PAGE_SIZE = 500;
/** SonarQube Cloud returns at most 10 000 results for one search. */
const MAX_RESULTS = 10_000;

const TYPES = new Set(["BUG", "VULNERABILITY", "CODE_SMELL", "SECURITY_HOTSPOT"]);
/** The newer software-quality names, mapped to the classic types the contract uses. */
const QUALITY_TYPES = Object.freeze({ RELIABILITY: "BUG", SECURITY: "VULNERABILITY", MAINTAINABILITY: "CODE_SMELL" });
/** Classic severities, worst first. */
const SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
const IMPACT_SEVERITIES = Object.freeze({ BLOCKER: "BLOCKER", HIGH: "CRITICAL", MEDIUM: "MAJOR", LOW: "MINOR", INFO: "INFO" });
const GATE_STATUS = Object.freeze({ OK: "passed", ERROR: "failed" });
const HTTP_HINTS = Object.freeze({ 401: " (check SONAR_TOKEN)", 403: " (SONAR_TOKEN has no access to this project)" });

function trimTrailingSlashes(value) {
  let text = value;
  while (text.endsWith("/")) text = text.slice(0, -1);
  return text;
}

/** The issue's file relative to the repository root, or undefined for a project-level issue. */
function issueFile(raw, paths, projectKey) {
  const prefix = `${projectKey}:`;
  const fromComponent = typeof raw.component === "string" && raw.component.startsWith(prefix) ? raw.component.slice(prefix.length) : undefined;
  const file = paths.get(raw.component) ?? fromComponent;
  return file ? file.replaceAll("\\", "/") : undefined;
}

/**
 * Classic type. An issue with a security impact is always a VULNERABILITY, so it goes to a human
 * (`HUMAN_ONLY_TYPES` in the planner) whatever its other labels say.
 */
function issueType(raw) {
  const qualities = (raw.impacts ?? []).map((impact) => impact.softwareQuality);
  if (qualities.includes("SECURITY")) return "VULNERABILITY";
  if (TYPES.has(raw.type)) return raw.type;
  return QUALITY_TYPES[raw.type] ?? QUALITY_TYPES[qualities[0]] ?? "CODE_SMELL";
}

function issueSeverity(raw) {
  if (SEVERITIES.includes(raw.severity)) return raw.severity;
  const mapped = (raw.impacts ?? []).map((impact) => IMPACT_SEVERITIES[impact.severity]).filter(Boolean);
  return SEVERITIES.find((severity) => mapped.includes(severity)) ?? "MAJOR";
}

function toIssue(raw, paths, projectKey) {
  const file = issueFile(raw, paths, projectKey);
  if (!file || !raw.key || !raw.rule) return undefined;
  const issue = { key: raw.key, rule: raw.rule, severity: issueSeverity(raw), type: issueType(raw), message: String(raw.message ?? ""), file };
  if (Number.isInteger(raw.line)) issue.line = raw.line;
  return issue;
}

function toCondition(raw) {
  return { metric: raw.metricKey, status: raw.status, actual: raw.actualValue, threshold: raw.errorThreshold };
}

function sameSha(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

/**
 * @param {object} options
 * @param {string} [options.hostUrl]        `SONAR_HOST_URL`, default https://sonarcloud.io
 * @param {string} options.organization     `SONAR_ORGANIZATION`
 * @param {string} options.projectKey       `SONAR_PROJECT_KEY`
 * @param {string} options.token            `SONAR_TOKEN`
 * @param {typeof fetch} [options.fetch]
 * @param {(args: { pullRequest: number }) => Promise<string | undefined>} [options.expectedRevision]
 *        The commit the gate must be computed on (the PR's head). Without it the latest gate is used.
 */
export function createSonarAdapter({ hostUrl = "https://sonarcloud.io", organization, projectKey, token, fetch = globalThis.fetch, expectedRevision } = {}) {
  const missing = Object.entries({ SONAR_ORGANIZATION: organization, SONAR_PROJECT_KEY: projectKey, SONAR_TOKEN: token })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) throw new TypeError(`The sonar adapter needs ${missing.join(", ")}.`);
  const base = trimTrailingSlashes(hostUrl);

  async function get(path, params, { allowNotFound = false } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
    const response = await fetch(url.href, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (allowNotFound && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`SonarQube Cloud ${path} answered HTTP ${response.status}${HTTP_HINTS[response.status] ?? ""}.`);
    return response.json();
  }

  async function analysedRevision(pullRequest) {
    const body = await get("/api/project_pull_requests/list", { project: projectKey }, { allowNotFound: true });
    const entry = (body?.pullRequests ?? []).find((pr) => String(pr.key) === String(pullRequest));
    return entry?.commit?.sha;
  }

  return {
    async listOpenIssues() {
      const issues = [];
      for (let page = 1; page * PAGE_SIZE <= MAX_RESULTS; page += 1) {
        const body = await get("/api/issues/search", { organization, componentKeys: projectKey, resolved: "false", ps: PAGE_SIZE, p: page });
        const paths = new Map((body.components ?? []).filter((component) => component.path).map((component) => [component.key, component.path]));
        const raws = body.issues ?? [];
        for (const raw of raws) {
          const issue = toIssue(raw, paths, projectKey);
          if (issue) issues.push(issue);
        }
        const total = body.paging?.total ?? body.total ?? 0;
        if (raws.length === 0 || page * PAGE_SIZE >= total) break;
      }
      return issues;
    },

    async getPullRequestGate({ pullRequest }) {
      const url = `${base}/dashboard?id=${encodeURIComponent(projectKey)}&pullRequest=${encodeURIComponent(pullRequest)}`;
      const expected = expectedRevision ? await expectedRevision({ pullRequest }) : undefined;
      if (expected) {
        const analysed = await analysedRevision(pullRequest);
        if (!sameSha(analysed, expected)) return { status: "pending", conditions: [], url, analysedRevision: analysed ?? null, expectedRevision: expected };
      }
      const body = await get("/api/qualitygates/project_status", { projectKey, pullRequest }, { allowNotFound: true });
      const status = GATE_STATUS[body?.projectStatus?.status];
      if (!status) return { status: "pending", conditions: [], url };
      return { status, conditions: (body.projectStatus.conditions ?? []).map(toCondition), url };
    }
  };
}
