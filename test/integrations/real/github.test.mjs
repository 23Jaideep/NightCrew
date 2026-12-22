import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubAdapter, toPullRequest } from "../../../src/integrations/real/github.mjs";

const TOKEN = "test-github-token";
const OPTIONS = { slug: "octo/target", token: TOKEN, baseBranch: "main", apiUrl: "https://api.github.example/" };
const BRANCH = "nightshift/n1/item-1";

/** A `fetch` that answers from `routes` (`METHOD /path` -> (call) => { status, body } | undefined) and records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (href, init = {}) => {
    const url = new URL(href);
    const call = {
      method: init.method ?? "GET",
      origin: url.origin,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body)
    };
    calls.push(call);
    const answer = routes[`${call.method} ${call.path}`]?.(call);
    if (!answer) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status ?? 200 });
  };
  return { fetch, calls };
}

const rawPr = (number, extra = {}) => ({
  number,
  html_url: `https://github.com/octo/target/pull/${number}`,
  node_id: `PR_node_${number}`,
  draft: true,
  state: "open",
  merged_at: null,
  labels: [],
  head: { sha: `sha${number}` },
  ...extra
});

test("github: findPullRequest looks up the branch's newest pull request, in any state", async () => {
  let answer = [rawPr(7, { state: "closed", draft: false, merged_at: "2026-12-20T00:00:00Z" }), rawPr(9, { labels: [{ name: "x" }] })];
  const { fetch, calls } = fakeFetch({ "GET /repos/octo/target/pulls": () => ({ body: answer }) });
  const github = createGithubAdapter({ ...OPTIONS, fetch });

  assert.deepEqual(await github.findPullRequest({ branch: BRANCH }), { number: 9, url: "https://github.com/octo/target/pull/9", draft: true, state: "open", labels: ["x"] });
  assert.equal(calls[0].origin, "https://api.github.example");
  assert.deepEqual(calls[0].query, { head: `octo:${BRANCH}`, state: "all", per_page: "100" });
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].headers.Accept, "application/vnd.github+json");

  answer = [rawPr(7, { state: "closed", draft: false, merged_at: "2026-12-20T00:00:00Z" })];
  assert.equal((await github.findPullRequest({ branch: BRANCH })).state, "merged");
  answer = [];
  assert.equal(await github.findPullRequest({ branch: BRANCH }), null);
  assert.equal(toPullRequest(rawPr(3, { state: "closed" })).state, "closed");
});

test("github: openDraftPullRequest opens a draft against the base branch, or returns the one that exists", async () => {
  let create = { status: 201, body: rawPr(12) };
  let existing = [];
  const { fetch, calls } = fakeFetch({
    "POST /repos/octo/target/pulls": () => create,
    "GET /repos/octo/target/pulls": () => ({ body: existing })
  });
  const github = createGithubAdapter({ ...OPTIONS, fetch });

  const pr = await github.openDraftPullRequest({ branch: BRANCH, title: "fix(sonar): S1481 in a.js", body: "why" });
  assert.deepEqual(pr, { number: 12, url: "https://github.com/octo/target/pull/12", draft: true, state: "open", labels: [] });
  assert.deepEqual(calls[0].body, { title: "fix(sonar): S1481 in a.js", head: BRANCH, base: "main", body: "why", draft: true });
  assert.equal(calls[0].headers["Content-Type"], "application/json");

  create = { status: 422, body: { message: "Validation Failed", errors: [{ message: `A pull request already exists for octo:${BRANCH}.` }] } };
  existing = [rawPr(12)];
  assert.equal((await github.openDraftPullRequest({ branch: BRANCH, title: "t", body: "b" })).number, 12, "a crash after creating it does not make a second PR");

  create = { status: 422, body: { message: "Validation Failed", errors: [{ message: "No commits between main and the branch" }] } };
  existing = [];
  await assert.rejects(github.openDraftPullRequest({ branch: BRANCH, title: "t", body: "b" }), /HTTP 422: Validation Failed; No commits between main/);
});

test("github: markReadyForReview uses GraphQL only for a draft, and checks the answer", async () => {
  let current = rawPr(12);
  let graphqlAnswer = { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } };
  const { fetch, calls } = fakeFetch({
    "GET /api/v3/repos/octo/target/pulls/12": () => ({ body: current }),
    "POST /api/graphql": () => ({ body: graphqlAnswer })
  });
  const github = createGithubAdapter({ ...OPTIONS, apiUrl: "https://ghe.example/api/v3", fetch });

  assert.equal((await github.markReadyForReview({ number: 12 })).draft, false);
  assert.equal(calls[0].path, "/api/v3/repos/octo/target/pulls/12");
  const mutation = calls.find((call) => call.method === "POST");
  assert.equal(mutation.origin, "https://ghe.example");
  assert.equal(mutation.path, "/api/graphql", "GitHub Enterprise GraphQL lives next to /api/v3");
  assert.match(mutation.body.query, /markPullRequestReadyForReview/);
  assert.deepEqual(mutation.body.variables, { id: "PR_node_12" });

  calls.length = 0;
  current = rawPr(12, { draft: false });
  assert.equal((await github.markReadyForReview({ number: 12 })).draft, false);
  assert.ok(!calls.some((call) => call.path.endsWith("/graphql")), "a PR that is already ready is left alone");

  current = rawPr(12);
  graphqlAnswer = { errors: [{ message: "Resource not accessible by integration" }] };
  await assert.rejects(github.markReadyForReview({ number: 12 }), /GraphQL failed: Resource not accessible by integration/);
  graphqlAnswer = { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: true } } } };
  await assert.rejects(github.markReadyForReview({ number: 12 }), /did not mark pull request #12/);
  await assert.rejects(github.markReadyForReview({ number: 0 }), /pull request number/);
});

test("github: addLabels returns the labelled PR, and comment never posts the same comment twice", async () => {
  const comments = [];
  const { fetch, calls } = fakeFetch({
    "POST /repos/octo/target/issues/12/labels": () => ({ body: [{ name: "nightshift:gate-passed" }] }),
    "GET /repos/octo/target/pulls/12": () => ({ body: rawPr(12, { draft: false, labels: [{ name: "nightshift:gate-passed" }] }) }),
    "GET /repos/octo/target/issues/12/comments": () => ({ body: comments }),
    "POST /repos/octo/target/issues/12/comments": (call) => {
      comments.push({ id: 500 + comments.length, body: call.body.body });
      return { status: 201, body: comments.at(-1) };
    }
  });
  const github = createGithubAdapter({ ...OPTIONS, fetch });

  const labelled = await github.addLabels({ number: 12, labels: ["nightshift:gate-passed"] });
  assert.deepEqual(labelled.labels, ["nightshift:gate-passed"]);
  assert.deepEqual(calls[0].body, { labels: ["nightshift:gate-passed"] });

  assert.deepEqual(await github.comment({ number: 12, body: "Night Shift: passed." }), { id: 500 });
  assert.deepEqual(await github.comment({ number: 12, body: "Night Shift: passed." }), { id: 500, reused: true });
  assert.deepEqual(await github.comment({ number: 12, body: "Another note." }), { id: 501 });
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/comments")).length, 2);
});

test("github: headSha, settings checks, no merge, and errors never leak the token", async () => {
  const { fetch, calls } = fakeFetch({
    "GET /repos/octo/target/pulls/12": () => ({ body: rawPr(12) }),
    "GET /repos/octo/target/pulls/13": () => ({ status: 403, body: { message: "Resource not accessible by personal access token" } })
  });
  const github = createGithubAdapter({ ...OPTIONS, fetch });
  assert.equal(await github.headSha({ number: 12 }), "sha12");

  await assert.rejects(github.headSha({ number: 13 }), (error) => {
    assert.match(error.message, /HTTP 403 \(GITHUB_TOKEN needs contents: write and pull-requests: write.*\): Resource not accessible/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
  await assert.rejects(github.headSha({ number: 14 }), /HTTP 404 \(no such repository/);

  assert.ok(!Object.keys(github).some((name) => /merge/i.test(name)), "the adapter has no way to merge");
  assert.ok(!calls.some((call) => call.method === "PUT"), "nothing was merged");

  assert.throws(() => createGithubAdapter({ slug: "octo/target" }), /needs GITHUB_TOKEN/);
  assert.throws(() => createGithubAdapter({ token: TOKEN }), /needs TARGET_REPO_SLUG/);
  assert.throws(() => createGithubAdapter({ slug: "not a slug", token: TOKEN }), /owner\/repo/);
});
