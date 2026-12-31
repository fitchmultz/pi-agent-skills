// End-to-end `watch-pr.mjs`, `watch-run.mjs`, and `pr-threads.mjs` over real
// loopback `node:https` with isolated per-test servers and state.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { isRecord, parseJson } from "../test-support/source-files.mjs";
import {
  HEAD,
  RUN_ID,
  createScriptHarness,
  graphqlBody,
  prThreadsScript,
  pullRequestRepositoryData,
  sendJson,
  useTestCert,
  watchPrScript,
  watchRunScript,
} from "./fixtures/watch-pr-https.mjs";

const getCert = useTestCert();

/**
 * Shared PR endpoint handler factory with per-test isolated state.
 * @param {{
 *   expectedToken?: string,
 *   initialPoll?: number,
 *   firstCheckRunsError?: string,
 *   getBaseUrl: () => string,
 * }} options
 */
function createPrHandler({ expectedToken = "tok_e2e_1", initialPoll = 0, firstCheckRunsError, getBaseUrl }) {
  let prPoll = initialPoll;
  let pendingError = firstCheckRunsError;
  return {
    getPolls: () => prPoll,
    /**
     * @param {import("./fixtures/watch-pr-https.mjs").RecordedRequest} req
     * @param {import("node:http").ServerResponse} res
     */
    handler: (req, res) => {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        sendJson(res, 401, { message: "Bad credentials" });
        return;
      }
      if (req.url === "/graphql") {
        const { query } = graphqlBody(req);
        if (query.includes("reviewThreads")) {
          prPoll++;
          sendJson(res, 200, { data: { repository: pullRequestRepositoryData() } });
          return;
        }
        if (query.includes("headRefOid")) {
          sendJson(res, 200, { data: { repository: pullRequestRepositoryData() } });
          return;
        }
        if (query.includes("object(expression")) {
          sendJson(res, 200, { data: { repository: { pull_request: null, pull_request_target: null } } });
          return;
        }
      }
      if (req.url === `/repos/fitchmultz/pi/compare/base...${HEAD}?per_page=1`) {
        sendJson(
          res,
          200,
          { base_commit: { sha: "base" }, behind_by: 0 },
          { Link: `<${getBaseUrl()}/compare-page-2>; rel="next"` },
        );
        return;
      }
      if (req.url.includes(`/commits/${HEAD}/check-runs`)) {
        if (pendingError !== undefined) {
          sendJson(res, 422, { message: pendingError });
          pendingError = undefined;
          return;
        }
        const state =
          prPoll > 1
            ? { status: "completed", conclusion: "success", etag: '"cr-passed"' }
            : { status: "in_progress", conclusion: null, etag: '"cr-pending"' };
        sendJson(
          res,
          200,
          {
            check_runs: [
              {
                id: 1,
                name: "test",
                status: state.status,
                conclusion: state.conclusion,
                html_url: "https://example.test/1",
                check_suite: { id: 1 },
              },
            ],
          },
          { ETag: state.etag },
        );
        return;
      }
      if (req.url.includes(`/commits/${HEAD}/status`)) {
        if (req.headers["if-none-match"] === '"status-empty"') {
          res.writeHead(304, { ETag: '"status-empty"' });
          res.end();
          return;
        }
        sendJson(res, 200, { statuses: [] }, { ETag: '"status-empty"' });
        return;
      }
      if (req.url.includes(`/actions/runs?head_sha=${HEAD}`)) {
        sendJson(res, 200, { workflow_runs: [] }, { ETag: '"runs-empty"' });
        return;
      }
      if (req.url.includes("/rules/branches/")) {
        sendJson(res, 200, [], { ETag: '"rules-empty"' });
        return;
      }
      if (req.url.includes("/branches/")) {
        sendJson(res, 200, { protection: { enabled: false } }, { ETag: '"branch-1"' });
        return;
      }
      sendJson(res, 404, { message: `Unhandled ${req.url}` });
    },
  };
}

nodeTest("watch-pr multi-poll uses direct HTTPS with ETag 304 revalidation and single-page compare", async (t) => {
  let baseUrl = "";
  const pr = createPrHandler({ getBaseUrl: () => baseUrl });
  const { server, runScript } = await createScriptHarness(t, getCert(), {
    prefix: "watch-pr-e2e-multipoll-",
    handler: pr.handler,
  });
  baseUrl = server.baseUrl;

  const result = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ token: "tok_e2e_1" }],
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.match(result.out, /\nREADY\n/);
  assert.equal(result.cliCalls.length, 1);
  assert(result.cliCalls[0]);
  assert.equal(basename(result.cliCalls[0].program), "gh-personal");
  assert.deepEqual(result.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.ok(
    result.httpsRequests.some((r) => r.url.includes("/status") && r.headers["if-none-match"] === '"status-empty"'),
    "second poll should revalidate unchanged REST endpoint via If-None-Match",
  );
  assert.equal(result.httpsRequests.filter((r) => r.url.includes("/compare")).length, 1);
});

nodeTest("watch-pr --once reuses one HTTPS client across multiple PRs for a named wrapper", async (t) => {
  const { server, runScript } = await createScriptHarness(t, getCert(), {
    prefix: "watch-pr-once-reuse-",
    config: { "*": { gh: "gh-work" } },
    executables: ["gh-work"],
    handler(req, res) {
      if (req.url !== "/graphql") {
        sendJson(res, 404, { message: `Unhandled ${req.url}` });
        return;
      }
      const { query, variables } = graphqlBody(req);
      if (!query.includes("reviewThreads")) {
        sendJson(res, 400, { message: "unexpected GraphQL query" });
        return;
      }
      const number = variables["number"];
      assert(typeof number === "number");
      sendJson(res, 200, {
        data: {
          repository: pullRequestRepositoryData({
            url: `https://github.com/acme/app/pull/${number}`,
            state: "MERGED",
            mergedAt: "2026-01-01T00:00:00Z",
            mergeCommit: { oid: "c".repeat(40) },
            mergeable: "UNKNOWN",
            mergeStateStatus: "UNKNOWN",
            headRepository: { nameWithOwner: "acme/app" },
            potentialMergeCommit: null,
            author: { __typename: "User", login: "alice" },
          }),
        },
      });
    },
  });

  const result = await runScript(watchPrScript, ["--once", "--json", "101", "102", "--repo", "acme/app"], {
    tokens: [{ token: "tok_reuse" }],
    useFastClock: false,
  });
  assert.equal(result.code, 0, result.out + result.err);
  const verdicts = parseJson(result.out);
  assert(Array.isArray(verdicts) && verdicts.every(isRecord));
  assert.equal(verdicts.length, 2);
  assert.deepEqual(
    verdicts.map((verdict) => verdict["verdict"]),
    ["MERGED", "MERGED"],
  );
  assert.equal(server.requests.length, 2);
  assert.ok(
    server.getConnections() < server.requests.length,
    `expected keep-alive reuse across PRs (${server.getConnections()} connections for ${server.requests.length} requests)`,
  );
  assert.equal(result.cliCalls.length, 1);
  assert(result.cliCalls[0]);
  assert.equal(basename(result.cliCalls[0].program), "gh-work");
  assert.deepEqual(result.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(result.cliCalls[0].env.hasGhToken, false);
  assert.equal(result.cliCalls[0].env.hasGithubToken, false);
});

nodeTest("watch-pr 401 recovery rotates on poll cadence and aborts persistently after bounded retries", async (t) => {
  const cases = [
    {
      name: "poll-cadence recovery",
      expectedToken: "tok_rotated",
      args: ["418", "--repo", "fitchmultz/pi"],
      tokens: [{ token: "tok_stale" }, { token: "tok_stale" }, { token: "tok_rotated" }],
      code: 0,
      patterns: [/retry 1\/1:.*HTTP 401/, /\nREADY\n/],
      authCalls: 3,
    },
    {
      name: "persistent 401 polling",
      expectedToken: "tok_never",
      args: ["418", "--repo", "fitchmultz/pi"],
      tokens: [{ token: "tok_bad" }],
      code: 7,
      patterns: [/BLOCKED: GitHub query failed:.*HTTP 401/],
      authCalls: 3,
    },
    {
      name: "persistent 401 --once",
      expectedToken: "tok_never",
      args: ["418", "--repo", "fitchmultz/pi", "--once"],
      tokens: [{ token: "tok_bad" }],
      code: 7,
      patterns: [/BLOCKED: GitHub query failed:.*HTTP 401/],
      authCalls: 2,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async (st) => {
      let baseUrl = "";
      const pr = createPrHandler({
        expectedToken: item.expectedToken,
        initialPoll: 1,
        getBaseUrl: () => baseUrl,
      });
      const { server, runScript } = await createScriptHarness(st, getCert(), {
        prefix: "watch-pr-e2e-401-",
        handler: pr.handler,
      });
      baseUrl = server.baseUrl;
      const result = await runScript(watchPrScript, item.args, { tokens: item.tokens });
      assert.equal(result.code, item.code, result.out + result.err);
      for (const pattern of item.patterns) {
        assert.match(result.out, pattern);
      }
      assert.equal(result.cliCalls.length, item.authCalls);
    });
  }
});

nodeTest("watch-pr CLI fallback exit-4 recovers transiently and aborts persistently", async (t) => {
  const cliExit4 = { code: 4, stderr: "To get started with GitHub CLI, please run: gh auth login\n" };
  const cliPrMerged = {
    pages: [
      {
        status: 200,
        body: {
          data: {
            repository: {
              pullRequest: {
                url: "https://github.com/fitchmultz/pi/pull/418",
                state: "MERGED",
                isDraft: false,
                mergedAt: "2026-11-10T17:16:21Z",
                mergeCommit: { oid: "96ab2f855" },
                mergeable: "UNKNOWN",
                mergeStateStatus: "UNKNOWN",
                reviewDecision: null,
                headRefOid: HEAD,
                baseRefName: "main",
                author: { __typename: "User", login: "fitchmultz" },
                comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        },
      },
    ],
  };

  const { runScript } = await createScriptHarness(t, getCert(), {
    prefix: "watch-pr-e2e-cli4-",
    handler(_req, res) {
      sendJson(res, 500, { message: "HTTPS should not be called in CLI fallback" });
    },
  });

  const cases = [
    {
      args: ["418", "--repo", "fitchmultz/pi"],
      cliResponses: [cliExit4, cliPrMerged],
      code: 0,
      patterns: [/retry 1\/1:.*exited 4/, /\nMERGED\n/],
      apiCalls: 2,
    },
    {
      args: ["418", "--repo", "fitchmultz/pi"],
      cliResponses: [cliExit4],
      code: 7,
      patterns: [/BLOCKED: GitHub query failed:.*exited 4/],
      apiCalls: 2,
    },
    {
      args: ["418", "--repo", "fitchmultz/pi", "--once"],
      cliResponses: [cliExit4],
      code: 7,
      patterns: [],
      apiCalls: 1,
    },
  ];

  for (const item of cases) {
    const result = await runScript(watchPrScript, item.args, {
      tokens: [{ code: 1 }],
      cliResponses: item.cliResponses,
    });
    assert.equal(result.code, item.code, result.out + result.err);
    for (const pattern of item.patterns) {
      assert.match(result.out, pattern);
    }
    assert.equal(result.cliCalls.filter((call) => call.argv[0] === "api").length, item.apiCalls);
    assert.equal(result.httpsRequests.length, 0);
  }
});

nodeTest("watch-pr retries a transient 422 fetching check runs", async (t) => {
  let baseUrl = "";
  const pr = createPrHandler({
    firstCheckRunsError: "No commit found for SHA",
    getBaseUrl: () => baseUrl,
  });
  const { server, runScript } = await createScriptHarness(t, getCert(), {
    prefix: "watch-pr-e2e-422-",
    handler: pr.handler,
  });
  baseUrl = server.baseUrl;

  const result = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ token: "tok_e2e_1" }],
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.match(result.out, /retry 1\/5:.*HTTP 422: No commit found for SHA/);
  assert.match(result.out, /\nREADY\n/);
  assert.equal(pr.getPolls(), 2);
});

nodeTest(
  "watch-run uses direct HTTPS, surfaces SAML 403 on pending_deployments, and keeps literal gh CLI routing",
  async (t) => {
    const runUrl = `https://github.com/workos/tars/actions/runs/${RUN_ID}`;
    await t.test("multi-poll direct HTTPS via gh-work", async (st) => {
      let runPoll = 0;
      const { runScript } = await createScriptHarness(st, getCert(), {
        prefix: "watch-run-https-",
        handler(req, res) {
          assert.equal(req.headers.authorization, "Bearer tok_work_1");
          if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}`) {
            runPoll++;
            sendJson(res, 200, {
              id: Number(RUN_ID),
              name: "CI",
              status: runPoll === 1 ? "in_progress" : "completed",
              conclusion: runPoll === 1 ? null : "success",
              head_sha: HEAD,
              html_url: runUrl,
            });
            return;
          }
          if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`) {
            sendJson(res, 200, {
              total_count: 1,
              jobs: [
                {
                  id: 10,
                  name: "Test",
                  status: runPoll === 1 ? "in_progress" : "completed",
                  conclusion: runPoll === 1 ? null : "success",
                  html_url: "https://example.test/job/10",
                },
              ],
            });
            return;
          }
          sendJson(res, 404, { message: `Unhandled ${req.url}` });
        },
      });
      const result = await runScript(watchRunScript, [runUrl], { tokens: [{ token: "tok_work_1" }] });
      assert.equal(result.code, 0, result.out + result.err);
      assert.match(result.out, /\nPASSED\n/);
      assert.equal(result.cliCalls.length, 1);
      assert(result.cliCalls[0]);
      assert.equal(basename(result.cliCalls[0].program), "gh-work");
    });

    await t.test("does not swallow SAML 403 on optional pending_deployments read", async (st) => {
      const { runScript } = await createScriptHarness(st, getCert(), {
        prefix: "watch-run-saml-",
        handler(req, res) {
          if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}`) {
            sendJson(res, 200, {
              id: Number(RUN_ID),
              name: "Deploy",
              status: "waiting",
              conclusion: null,
              head_sha: HEAD,
              html_url: runUrl,
            });
            return;
          }
          if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`) {
            sendJson(res, 200, {
              total_count: 1,
              jobs: [
                {
                  id: 10,
                  name: "Deploy Prod",
                  status: "waiting",
                  conclusion: null,
                  html_url: "https://example.test/job/10",
                },
              ],
            });
            return;
          }
          if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/pending_deployments`) {
            sendJson(
              res,
              403,
              { message: "Resource protected by organization SAML enforcement." },
              { "X-GitHub-SSO": "required; url=https://github.com/orgs/workos/sso?authorization_request=RUNSSO" },
            );
            return;
          }
          sendJson(res, 404, { message: `Unhandled ${req.url}` });
        },
      });
      const result = await runScript(watchRunScript, [runUrl, "--once"], { tokens: [{ token: "tok_work_1" }] });
      assert.equal(result.code, 7, result.out + result.err);
      assert.match(result.out, /SAML SSO authorization required/);
      assert.match(result.out, /authorization_request=RUNSSO/);
    });

    await t.test("default gh keeps repository-aware workflow run routing", async (st) => {
      const { dir, runScript } = await createScriptHarness(st, getCert(), {
        prefix: "watch-run-default-gh-",
        handler(_req, res) {
          sendJson(res, 404, { message: "Not Found" });
        },
      });
      const watchedRun = await runScript(watchRunScript, [runUrl, "--once"], {
        env: { WATCH_PR_CONFIG: join(dir, "absent.json"), WATCH_PR_GH: "" },
        tokens: [{ token: "tok_personal" }],
        cliResponses: [
          {
            path: `repos/workos/tars/actions/runs/${RUN_ID}`,
            pages: [{ status: 200, body: { status: "completed", conclusion: "success", head_sha: HEAD } }],
          },
          {
            path: `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`,
            pages: [{ status: 200, body: { total_count: 0, jobs: [] } }],
          },
        ],
      });
      assert.equal(watchedRun.code, 0, watchedRun.out + watchedRun.err);
      assert.match(watchedRun.out, /^PASSED\n/);
      assert.equal(watchedRun.httpsRequests.length, 0);
      /** @type {(a: string[], b: string[]) => number} */
      const compareCalls = (a, b) => a.join().localeCompare(b.join());
      assert.deepEqual(
        watchedRun.cliCalls.map(({ program, argv }) => [basename(program)].concat(argv.slice(0, 2))).sort(compareCalls),
        [
          ["gh", "api", `repos/workos/tars/actions/runs/${RUN_ID}`],
          ["gh", "api", `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`],
        ].sort(compareCalls),
      );
    });
  },
);

nodeTest(
  "pr-threads uses HTTPS for preflight and --list, keeps mutations on CLI without 401 replay, and pins explicit github.com host",
  async (t) => {
    const { dir, runScript } = await createScriptHarness(t, getCert(), {
      prefix: "pr-threads-https-",
      handler(req, res) {
        assert.equal(req.url, "/graphql");
        const { query, variables } = graphqlBody(req);
        if (query.includes("node(id:$id)")) {
          const isComment = typeof variables["id"] === "string" && variables["id"].startsWith("IC_");
          sendJson(res, 200, {
            data: {
              node: {
                __typename: isComment ? "IssueComment" : "PullRequestReviewThread",
                pullRequest: { number: 418, repository: { nameWithOwner: "workos/tars" } },
              },
            },
          });
          return;
        }
        if (query.includes("reviewThreads")) {
          sendJson(res, 200, { data: { repository: pullRequestRepositoryData() } });
          return;
        }
        sendJson(res, 404, { message: `Unhandled GraphQL: ${query}` });
      },
    });

    const bodyFile = join(dir, "reply.md");
    writeFileSync(bodyFile, "Addressed in latest commit.\n");

    // 1. Ownership preflight via HTTPS; --reply and --resolve stay strictly on `gh-work` CLI.
    const mutated = await runScript(
      prThreadsScript,
      ["--repo", "workos/tars", "--reply", "PRRT_1", "--body-file", bodyFile, "--resolve", "PRRT_1"],
      {
        tokens: [{ token: "tok_work_1" }],
        cliResponses: [
          {
            pages: [
              {
                status: 200,
                body: {
                  data: { addPullRequestReviewThreadReply: { comment: { id: "C1", url: "https://example.test/c1" } } },
                },
              },
            ],
          },
          {
            pages: [
              { status: 200, body: { data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } } },
            ],
          },
        ],
      },
    );
    assert.equal(mutated.code, 0, mutated.out + mutated.err);
    assert.equal(mutated.httpsRequests.length, 1, "ownership preflight uses HTTPS");
    assert.equal(mutated.cliCalls.length, 3, "1 auth token + 2 CLI mutations");
    assert(mutated.cliCalls[0]);
    assert.deepEqual(mutated.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
    assert.ok(
      mutated.cliCalls.slice(1).every((call) => call.argv[0] === "api" && basename(call.program) === "gh-work"),
    );

    // 2. Explicit https://github.com/... PR URL pins GH_HOST=github.com despite ambient GHE GH_HOST.
    const pinnedHost = await runScript(
      prThreadsScript,
      ["https://github.com/workos/tars/pull/418", "--resolve", "IC_1"],
      {
        tokens: [{ token: "tok_work_1" }],
        cliResponses: [
          {
            pages: [{ status: 200, body: { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } } }],
          },
        ],
        env: { GH_HOST: "ghe.example.com" },
      },
    );
    assert.equal(pinnedHost.code, 0, pinnedHost.out + pinnedHost.err);
    assert.equal(pinnedHost.httpsRequests.length, 1);
    assert.equal(pinnedHost.cliCalls.length, 2);
    assert(pinnedHost.cliCalls[0]);
    assert.deepEqual(pinnedHost.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);

    // 3. Mutation hitting 401 / exit 4 is never replayed.
    const mutated401 = await runScript(prThreadsScript, ["--repo", "workos/tars", "--resolve", "IC_1"], {
      tokens: [{ token: "tok_work_1" }],
      cliResponses: [
        {
          code: 4,
          stderr: "gh: Bad credentials (HTTP 401)\n",
          pages: [{ status: 401, body: { message: "Bad credentials" } }],
        },
      ],
    });
    assert.equal(mutated401.code, 7);
    assert.equal(
      mutated401.cliCalls.filter((call) => call.argv[0] === "api").length,
      1,
      "mutations must never be replayed on 401",
    );
    assert.equal(mutated401.httpsRequests.length, 1);

    // 4. --list uses direct HTTPS (1 `auth token`, 0 `gh api`).
    const listed = await runScript(prThreadsScript, ["418", "--repo", "fitchmultz/pi", "--list"], {
      tokens: [{ token: "tok_e2e_1" }],
    });
    assert.equal(listed.code, 0, listed.out + listed.err);
    assert.equal(listed.cliCalls.length, 1);
    assert(listed.cliCalls[0]);
    assert.deepEqual(listed.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
    assert.equal(listed.httpsRequests.length, 1);
  },
);
