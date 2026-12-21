import assert from "node:assert/strict";
import { test } from "node:test";
import { createSonarAdapter } from "../../../src/integrations/real/sonar.mjs";

const TOKEN = "test-sonar-token";
const OPTIONS = { hostUrl: "https://sonar.example/", organization: "org", projectKey: "proj", token: TOKEN };

/** A `fetch` that answers from `routes` (pathname -> (params, call) => { status, body } | undefined) and records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (href, init) => {
    const url = new URL(href);
    const params = Object.fromEntries(url.searchParams);
    calls.push({ origin: url.origin, path: url.pathname, params, headers: init?.headers });
    const answer = routes[url.pathname]?.(params, calls.length);
    if (!answer) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
  };
  return { fetch, calls };
}

test("sonar: listOpenIssues reads every page and maps issues to the contract", async () => {
  const pages = {
    1: {
      paging: { pageIndex: 1, pageSize: 500, total: 501 },
      issues: [
        { key: "K1", rule: "javascript:S1481", severity: "MAJOR", type: "CODE_SMELL", message: "unused", component: "proj:src/cart.js", line: 14 },
        { key: "K2", rule: "javascript:S2259", type: "RELIABILITY", message: "null", component: "proj:src/a.js", impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }] },
        { key: "K3", rule: "javascript:S1", message: "project level", component: "proj" }
      ],
      components: [{ key: "proj:src/a.js", path: "src\\a.js" }, { key: "proj" }]
    },
    2: {
      paging: { pageIndex: 2, pageSize: 500, total: 501 },
      issues: [{ key: "K4", rule: "javascript:S2068", severity: "BLOCKER", type: "CODE_SMELL", message: "password", component: "proj:src/config.js", line: 5, impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }] }]
    }
  };
  const { fetch, calls } = fakeFetch({ "/api/issues/search": (params) => ({ body: pages[params.p] }) });
  const issues = await createSonarAdapter({ ...OPTIONS, fetch }).listOpenIssues();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].origin, "https://sonar.example");
  assert.deepEqual(calls[0].params, { organization: "org", componentKeys: "proj", resolved: "false", ps: "500", p: "1" });
  assert.equal(calls[1].params.p, "2");
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(issues, [
    { key: "K1", rule: "javascript:S1481", severity: "MAJOR", type: "CODE_SMELL", message: "unused", file: "src/cart.js", line: 14 },
    { key: "K2", rule: "javascript:S2259", severity: "CRITICAL", type: "BUG", message: "null", file: "src/a.js" },
    { key: "K4", rule: "javascript:S2068", severity: "BLOCKER", type: "VULNERABILITY", message: "password", file: "src/config.js", line: 5 }
  ]);
});

test("sonar: listOpenIssues stops at SonarQube Cloud's 10 000-result limit and on an empty page", async () => {
  const endless = fakeFetch({
    "/api/issues/search": (params) => ({ body: { paging: { total: 1_000_000 }, issues: [{ key: `K${params.p}`, rule: "r", type: "BUG", severity: "MINOR", component: "proj:a.js" }] } })
  });
  assert.equal((await createSonarAdapter({ ...OPTIONS, fetch: endless.fetch }).listOpenIssues()).length, 20);
  assert.equal(endless.calls.length, 20);

  const empty = fakeFetch({ "/api/issues/search": () => ({ body: { paging: { total: 900 }, issues: [] } }) });
  assert.deepEqual(await createSonarAdapter({ ...OPTIONS, fetch: empty.fetch }).listOpenIssues(), []);
  assert.equal(empty.calls.length, 1);
});

test("sonar: getPullRequestGate maps pending, passed and failed", async () => {
  let projectStatus;
  const { fetch, calls } = fakeFetch({ "/api/qualitygates/project_status": () => projectStatus });
  const sonar = createSonarAdapter({ ...OPTIONS, fetch });
  const url = "https://sonar.example/dashboard?id=proj&pullRequest=7";

  projectStatus = undefined; // 404: the pull request has not been analysed yet
  assert.deepEqual(await sonar.getPullRequestGate({ pullRequest: 7 }), { status: "pending", conditions: [], url });
  assert.deepEqual(calls[0].params, { projectKey: "proj", pullRequest: "7" });

  projectStatus = { body: { projectStatus: { status: "NONE", conditions: [] } } };
  assert.equal((await sonar.getPullRequestGate({ pullRequest: 7 })).status, "pending");

  projectStatus = { body: { projectStatus: { status: "OK", conditions: [{ status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "86.0" }] } } };
  assert.deepEqual(await sonar.getPullRequestGate({ pullRequest: 7 }), {
    status: "passed",
    conditions: [{ metric: "new_coverage", status: "OK", actual: "86.0", threshold: "80" }],
    url
  });

  projectStatus = { body: { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_duplicated_lines_density", errorThreshold: "3", actualValue: "8.2" }] } } };
  const failed = await sonar.getPullRequestGate({ pullRequest: 7 });
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.conditions, [{ metric: "new_duplicated_lines_density", status: "ERROR", actual: "8.2", threshold: "3" }]);
});

test("sonar: the gate stays pending until the PR's head commit has been analysed", async () => {
  let analysedSha = "aaa111";
  const { fetch, calls } = fakeFetch({
    "/api/project_pull_requests/list": () => ({ body: { pullRequests: [{ key: "8", commit: { sha: "zzz" } }, { key: "7", commit: { sha: analysedSha } }] } }),
    "/api/qualitygates/project_status": () => ({ body: { projectStatus: { status: "ERROR", conditions: [] } } })
  });
  const asked = [];
  const sonar = createSonarAdapter({ ...OPTIONS, fetch, expectedRevision: async (args) => (asked.push(args), "BBB222") });

  const stale = await sonar.getPullRequestGate({ pullRequest: 7 });
  assert.deepEqual(asked, [{ pullRequest: 7 }]);
  assert.equal(stale.status, "pending", "the previous attempt's ERROR is not reported for the new commit");
  assert.equal(stale.analysedRevision, "aaa111");
  assert.equal(stale.expectedRevision, "BBB222");
  assert.deepEqual(calls.map((call) => call.path), ["/api/project_pull_requests/list"]);
  assert.deepEqual(calls[0].params, { project: "proj" });

  analysedSha = "bbb222";
  assert.equal((await sonar.getPullRequestGate({ pullRequest: 7 })).status, "failed");

  const unknown = await sonar.getPullRequestGate({ pullRequest: 9 });
  assert.equal(unknown.status, "pending");
  assert.equal(unknown.analysedRevision, null);
});

test("sonar: missing settings fail at once, and HTTP errors never leak the token", async () => {
  assert.throws(() => createSonarAdapter({ organization: "org" }), /SONAR_PROJECT_KEY, SONAR_TOKEN/);

  const { fetch } = fakeFetch({ "/api/issues/search": () => ({ status: 401, body: { errors: [{ msg: "unauthorized" }] } }) });
  await assert.rejects(createSonarAdapter({ ...OPTIONS, fetch }).listOpenIssues(), (error) => {
    assert.match(error.message, /HTTP 401 \(check SONAR_TOKEN\)/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });

  const forbidden = fakeFetch({ "/api/qualitygates/project_status": () => ({ status: 403 }) });
  await assert.rejects(createSonarAdapter({ ...OPTIONS, fetch: forbidden.fetch }).getPullRequestGate({ pullRequest: 1 }), /HTTP 403/);
});
