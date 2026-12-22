/**
 * The `github` adapter of `src/contracts.mjs`: GitHub REST (and GraphQL where REST cannot do it) for
 * the target repository `TARGET_REPO_SLUG`, with `GITHUB_TOKEN` (`contents: write` and
 * `pull-requests: write` on the target only).
 *
 * It never merges: there is no merge call anywhere in this file. Merging is the human approval.
 *
 * Every write is safe to repeat after a crash:
 * - `openDraftPullRequest` returns the open pull request GitHub already has for the branch;
 * - `markReadyForReview` does nothing to a pull request that is no longer a draft;
 * - `addLabels` is idempotent on GitHub's side;
 * - `comment` reuses an identical comment instead of posting it twice.
 *
 * `headSha({ number })` (not part of the contract) gives the sonar adapter the PR's head commit, so
 * a quality gate computed on an older commit is never taken for the new one.
 *
 * `fetch` is injectable so the tests run with no network. The token is only ever sent in the
 * Authorization header; it never appears in a result or an error message.
 */
import { clip } from "../../json-text.mjs";

const API = "https://api.github.com";
const SLUG = /^[\w.-]+\/[\w.-]+$/;
const ALREADY_EXISTS = /already exists/i;
const DETAIL_CHARS = 300;
const HTTP_HINTS = Object.freeze({
  401: " (check GITHUB_TOKEN)",
  403: " (GITHUB_TOKEN needs contents: write and pull-requests: write on the target repository)",
  404: " (no such repository or pull request, or GITHUB_TOKEN cannot see it)"
});
const MARK_READY = "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";

function trimTrailingSlashes(value) {
  let text = value;
  while (text.endsWith("/")) text = text.slice(0, -1);
  return text;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** GitHub's own explanation of a failed request: its message and the first validation error. */
function errorDetail(body) {
  const parts = [body?.message, ...(body?.errors ?? []).map((entry) => (typeof entry === "string" ? entry : entry?.message))].filter(Boolean);
  return parts.length > 0 ? `: ${clip(parts.join("; "), DETAIL_CHARS)}` : "";
}

/** A GitHub pull request in the contract's `PullRequest` shape. */
export function toPullRequest(raw) {
  let state = raw.state === "open" ? "open" : "closed";
  if (raw.merged_at) state = "merged";
  const labels = (raw.labels ?? []).map((label) => (typeof label === "string" ? label : label?.name)).filter(Boolean);
  return { number: raw.number, url: raw.html_url, draft: Boolean(raw.draft), state, labels };
}

function assertNumber(number) {
  if (!Number.isInteger(number) || number < 1) throw new TypeError(`Not a pull request number: "${number}".`);
}

/**
 * @param {object} options
 * @param {string} options.slug          `TARGET_REPO_SLUG`, `owner/repo`.
 * @param {string} options.token         `GITHUB_TOKEN`.
 * @param {string} [options.baseBranch]  `TARGET_BASE_BRANCH`, default `main`: the base of every pull request.
 * @param {string} [options.apiUrl]      REST root, default https://api.github.com (GitHub Enterprise: https://<host>/api/v3).
 * @param {string} [options.graphqlUrl]  Default: the REST root with `/v3` dropped, plus `/graphql`.
 * @param {typeof fetch} [options.fetch]
 */
export function createGithubAdapter({ slug, token, baseBranch = "main", apiUrl = API, graphqlUrl, fetch = globalThis.fetch } = {}) {
  const missing = Object.entries({ TARGET_REPO_SLUG: slug, GITHUB_TOKEN: token })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) throw new TypeError(`The github adapter needs ${missing.join(", ")}.`);
  if (!SLUG.test(slug)) throw new TypeError(`TARGET_REPO_SLUG must look like owner/repo, not "${slug}".`);
  const [owner] = slug.split("/");
  const api = trimTrailingSlashes(apiUrl);
  const graphqlEndpoint = graphqlUrl ?? `${api.replace(/\/v3$/, "")}/graphql`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "nightshift-agent"
  };

  /** One REST call. Statuses in `allow` are returned instead of thrown. */
  async function request(method, path, { body, query, allow = [] } = {}) {
    const url = new URL(`${api}${path}`);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, String(value));
    const init = { method, headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetch(url.href, init);
    const json = await readJson(response);
    if (response.ok || allow.includes(response.status)) return { status: response.status, body: json };
    throw new Error(`GitHub ${method} ${path} answered HTTP ${response.status}${HTTP_HINTS[response.status] ?? ""}${errorDetail(json)}.`);
  }

  async function graphql(query, variables) {
    const response = await fetch(graphqlEndpoint, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    const json = await readJson(response);
    if (!response.ok) throw new Error(`GitHub GraphQL answered HTTP ${response.status}${HTTP_HINTS[response.status] ?? ""}${errorDetail(json)}.`);
    if (Array.isArray(json?.errors) && json.errors.length > 0) throw new Error(`GitHub GraphQL failed${errorDetail({ errors: json.errors })}.`);
    return json?.data;
  }

  const pull = async (number) => (await request("GET", `/repos/${slug}/pulls/${number}`)).body;

  async function findPullRequest({ branch }) {
    const { body } = await request("GET", `/repos/${slug}/pulls`, { query: { head: `${owner}:${branch}`, state: "all", per_page: 100 } });
    const newest = (body ?? []).toSorted((a, b) => b.number - a.number)[0];
    return newest ? toPullRequest(newest) : null;
  }

  return {
    findPullRequest,

    async openDraftPullRequest({ branch, title, body }) {
      const created = await request("POST", `/repos/${slug}/pulls`, { body: { title, head: branch, base: baseBranch, body, draft: true }, allow: [422] });
      if (created.status !== 422) return toPullRequest(created.body);
      // Usually a crash after GitHub created the PR but before the checkpoint recorded it.
      const existing = await findPullRequest({ branch });
      if (existing?.state === "open" && ALREADY_EXISTS.test(errorDetail(created.body))) return existing;
      throw new Error(`GitHub POST /repos/${slug}/pulls answered HTTP 422${errorDetail(created.body)}.`);
    },

    async markReadyForReview({ number }) {
      assertNumber(number);
      const raw = await pull(number);
      if (!raw.draft) return toPullRequest(raw);
      // REST cannot take a pull request out of draft; GraphQL can.
      const data = await graphql(MARK_READY, { id: raw.node_id });
      if (data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) {
        throw new Error(`GitHub did not mark pull request #${number} ready for review.`);
      }
      return { ...toPullRequest(raw), draft: false };
    },

    async addLabels({ number, labels }) {
      assertNumber(number);
      await request("POST", `/repos/${slug}/issues/${number}/labels`, { body: { labels } });
      return toPullRequest(await pull(number));
    },

    async comment({ number, body }) {
      assertNumber(number);
      const { body: comments } = await request("GET", `/repos/${slug}/issues/${number}/comments`, { query: { per_page: 100 } });
      const same = (comments ?? []).find((entry) => entry.body === body);
      if (same) return { id: same.id, reused: true };
      const { body: created } = await request("POST", `/repos/${slug}/issues/${number}/comments`, { body: { body } });
      return { id: created.id };
    },

    /** The commit the pull request's branch points at on GitHub. */
    async headSha({ number }) {
      assertNumber(number);
      return (await pull(number)).head?.sha;
    }
  };
}
