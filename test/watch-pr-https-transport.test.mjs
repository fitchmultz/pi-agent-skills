// Direct `node:https` transport behavior: token resolution & env sanitization,
// headers, gzip, keep-alive reuse, signed redirect auth stripping, ETag 304
// caching, RFC 8288 Link pagination, and GraphQL cursor pagination / HTTP 200 errors.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { QueryError, readTogether } from "../skills/watch-pr/scripts/gh-client.mjs";
import { createGitHub } from "../skills/watch-pr/scripts/github.mjs";
import {
  HEAD,
  createHttpsHarness,
  graphqlBody,
  sendJson,
  startHttpsServer,
  useTestCert,
} from "./fixtures/watch-pr-https.mjs";

const getCert = useTestCert();

nodeTest(
  "direct node:https resolves token once with sanitized env, sends GitHub headers, decompresses gzip, and reuses keep-alive sockets",
  async (t) => {
    const { server, client, readLog } = await createHttpsHarness(t, getCert(), {
      prefix: "watch-pr-https-basic-",
      name: "gh-personal",
      tokens: [{ token: "tok_resolved_once" }],
      env: { ...process.env, GH_TOKEN: "ambient_must_not_be_used", GITHUB_TOKEN: "ambient_2" },
      handler(req, res) {
        if (req.url === "/graphql") {
          sendJson(res, 200, { data: { viewer: { login: "fitchmultz" } } }, {}, { gzip: true });
          return;
        }
        if (req.url.includes("/check-runs")) {
          sendJson(res, 200, { total_count: 1, check_runs: [{ id: 1 }] }, { ETag: '"cr-1"' }, { gzip: true });
          return;
        }
        sendJson(res, 200, { statuses: [] }, { ETag: '"st-1"' });
      },
    });

    const [checks, statuses, gql] = await readTogether([
      client.rest("repos/fitchmultz/pi/commits/abc/check-runs?per_page=100"),
      client.rest("repos/fitchmultz/pi/commits/abc/status?per_page=100"),
      client.graphql("query($n:Int!){ viewer { login } }", { n: 1 }),
    ]);
    assert.deepEqual(checks, [{ total_count: 1, check_runs: [{ id: 1 }] }]);
    assert.deepEqual(statuses, [{ statuses: [] }]);
    assert.deepEqual(gql, { data: { viewer: { login: "fitchmultz" } } });

    // Sequential requests reuse the keep-alive socket and never re-run `auth token`.
    await client.graphql("query{ viewer { login } }");
    await client.graphql("query{ viewer { login } }");

    const cliCalls = readLog();
    assert.equal(cliCalls.length, 1);
    assert(cliCalls[0]);
    assert.deepEqual(cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
    assert.equal(cliCalls[0].env.hasGhToken, false);
    assert.equal(cliCalls[0].env.hasGithubToken, false);

    assert.equal(server.requests.length, 5);
    assert.ok(
      server.getConnections() < server.requests.length,
      `expected keep-alive socket reuse (${server.getConnections()} connections for ${server.requests.length} requests)`,
    );
    for (const req of server.requests) {
      assert.equal(req.headers.authorization, "Bearer tok_resolved_once");
      assert.equal(req.headers.accept, "application/vnd.github+json");
      assert.equal(req.headers["x-github-api-version"], "2022-11-28");
      assert.ok((req.headers["user-agent"]?.length ?? 0) > 0);
    }
  },
);

nodeTest("text logs follow GitHub's signed redirect without forwarding the token", async (t) => {
  const cert = getCert();
  const plainText = "first line\n\u001b[31mfailed log line\u001b[0m\n";
  const storage = await startHttpsServer(cert, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(plainText);
  });
  t.after(() => storage.close());

  const {
    server: api,
    client,
    readLog,
  } = await createHttpsHarness(t, cert, {
    prefix: "watch-pr-text-redirect-",
    name: "gh-logs",
    tokens: [{ token: "test-token" }],
    keepAlive: false,
    handler(_req, res) {
      res.writeHead(302, { Location: `${storage.baseUrl}/log.txt?sig=signed` });
      res.end();
    },
  });

  const path = "repos/acme/app/actions/jobs/42/steps/2/logs";
  assert.equal(await client.text(path), plainText);
  assert(api.requests[0]);
  assert(storage.requests[0]);
  assert.equal(api.requests[0].url, `/${path}`);
  assert.equal(api.requests[0].headers.accept, "application/vnd.github+json");
  assert.equal(api.requests[0].headers.authorization, "Bearer test-token");
  assert.equal(storage.requests[0].url, "/log.txt?sig=signed");
  assert.equal(storage.requests[0].headers.authorization, undefined);
  assert.deepEqual(
    readLog().map(({ argv }) => argv),
    [["auth", "token", "--hostname", "github.com"]],
  );
});

nodeTest(
  "HTTPS REST handles ETag 304 rotation, clone isolation, full-capacity eviction, Link pagination, and off-origin guard",
  async (t) => {
    let etagPoll = 0;
    let bareArrayPoll = 0;
    /** @type {string} */
    let baseUrl = "";
    const { server, client } = await createHttpsHarness(t, getCert(), {
      prefix: "watch-pr-https-rest-",
      name: "gh-personal",
      tokens: [{ token: "tok_fidelity" }],
      handler(req, res) {
        if (req.url === "/repos/o/r/commits/abc/check-runs?per_page=100") {
          etagPoll++;
          if (etagPoll === 1) {
            sendJson(res, 200, { check_runs: [{ id: 1, status: "in_progress" }] }, { ETag: 'W/"e1"' });
          } else if (etagPoll === 2) {
            assert.equal(req.headers["if-none-match"], 'W/"e1"');
            res.writeHead(304, { ETag: '"e1-rotated"' });
            res.end();
          } else {
            assert.equal(req.headers["if-none-match"], '"e1-rotated"');
            sendJson(res, 200, { check_runs: [{ id: 1, status: "completed" }] }, { ETag: 'W/"e2"' });
          }
          return;
        }
        if (req.url === "/repos/o/r/issues/1/comments?per_page=2") {
          bareArrayPoll++;
          if (bareArrayPoll === 1) {
            sendJson(res, 200, [{ id: 1 }], { ETag: '"a1"' });
          } else if (bareArrayPoll === 2) {
            // Full-capacity bare array (2 === per_page=2): must evict ETag cache.
            sendJson(res, 200, [{ id: 1 }, { id: 2 }], { ETag: '"a2-full"' });
          } else {
            assert.equal(req.headers["if-none-match"], undefined);
            sendJson(res, 200, [{ id: 1 }, { id: 2 }], {
              Link: `<${baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=2>; rel="next", <${baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=3>; rel="last"`,
            });
          }
          return;
        }
        if (req.url === "/repos/o/r/issues/1/comments?per_page=2&page=2") {
          assert.equal(req.headers["if-none-match"], undefined);
          sendJson(res, 200, [{ id: 3 }, { id: 4 }], {
            Link: `<${baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=3>; rel="next"`,
          });
          return;
        }
        if (req.url === "/repos/o/r/issues/1/comments?per_page=2&page=3") {
          sendJson(res, 200, [{ id: 5 }]);
          return;
        }
        if (req.url === "/repos/o/r/evil-link") {
          sendJson(res, 200, [{ id: 1 }], { Link: '<https://evil.example.invalid/steal-token>; rel="next"' });
          return;
        }
        sendJson(res, 404, { message: "Not Found" });
      },
    });
    baseUrl = server.baseUrl;

    // 1. ETag 304 + rotated ETag + structuredClone mutation isolation.
    const p1 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
    assert.deepEqual(p1, [{ check_runs: [{ id: 1, status: "in_progress" }] }]);
    assert(p1[0]);
    p1[0].check_runs.push({ id: 999, status: "in_progress" });
    const p2 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
    assert.deepEqual(p2, [{ check_runs: [{ id: 1, status: "in_progress" }] }]);
    const p3 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
    assert.deepEqual(p3, [{ check_runs: [{ id: 1, status: "completed" }] }]);

    // 2. Full-capacity bare array eviction + 3-page Link pagination.
    assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [[{ id: 1 }]]);
    assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [[{ id: 1 }, { id: 2 }]]);
    assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [
      [{ id: 1 }, { id: 2 }],
      [{ id: 3 }, { id: 4 }],
      [{ id: 5 }],
    ]);

    // 3. Off-origin Link header rejected without leaking auth.
    await assert.rejects(
      () => client.rest("repos/o/r/evil-link"),
      (error) => error instanceof QueryError && !error.retryable && /off-origin pagination Link/.test(error.message),
    );
  },
);

nodeTest(
  "HTTPS GraphQL paginates reviewThreads past backward-only comments pageInfo and rejects HTTP 200 errors",
  async (t) => {
    /**
     * @param {{ id: string, commentId: string, author: string, path: string, line: number, body: string, nextCursor: string | null }} page
     */
    const threadPage = ({ id, commentId, author, path, line, body, nextCursor }) => ({
      data: {
        repository: {
          pullRequest: {
            url: "https://github.com/o/r/pull/1",
            state: "OPEN",
            isDraft: false,
            mergedAt: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            headRefOid: HEAD,
            baseRefName: "main",
            author: { __typename: "User", login: "alice" },
            mergeCommit: null,
            // comments.pageInfo has only hasPreviousPage — must NOT stop reviewThreads pagination.
            comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            reviewThreads: {
              pageInfo: { hasNextPage: nextCursor !== null, endCursor: nextCursor },
              nodes: [
                {
                  id,
                  isResolved: false,
                  isOutdated: false,
                  path,
                  line,
                  originalLine: line,
                  rootComment: { nodes: [{ id: commentId, author: { login: author }, body }] },
                  comments: { totalCount: 1, nodes: [{ id: commentId, author: { login: author }, body }] },
                },
              ],
            },
          },
        },
      },
    });

    const { client } = await createHttpsHarness(t, getCert(), {
      prefix: "watch-pr-https-gql-",
      name: "gh-personal",
      tokens: [{ token: "tok_gql" }],
      handler(req, res) {
        assert.equal(req.url, "/graphql");
        assert.equal(req.headers["if-none-match"], undefined, "GraphQL must never send If-None-Match");
        const { query, variables } = graphqlBody(req);
        if (query.includes("partialWithErrors")) {
          sendJson(res, 200, {
            data: { repository: { pullRequest: { headRefOid: HEAD } } },
            errors: [{ type: "INTERNAL", message: "backend hiccup despite data" }],
          });
          return;
        }
        if (query.includes("emptyErrors")) {
          sendJson(res, 200, { data: { ok: true }, errors: [] });
          return;
        }
        assert.ok(query.includes("reviewThreads"));
        if (variables["endCursor"] === undefined || variables["endCursor"] === null) {
          sendJson(
            res,
            200,
            threadPage({
              id: "PRRT_1",
              commentId: "PRRC_1",
              author: "bob",
              path: "a.ts",
              line: 1,
              body: "page 1",
              nextCursor: "CUR_PAGE_2",
            }),
          );
          return;
        }
        assert.equal(variables["endCursor"], "CUR_PAGE_2");
        sendJson(
          res,
          200,
          threadPage({
            id: "PRRT_2",
            commentId: "PRRC_2",
            author: "carol",
            path: "b.ts",
            line: 2,
            body: "page 2",
            nextCursor: null,
          }),
        );
      },
    });

    const github = createGitHub(client);
    const pr = await github.pullRequest({ owner: "o", repo: "r", number: 1 });
    assert.deepEqual(
      pr.threads.map((item) => item.id),
      ["PRRT_1", "PRRT_2"],
    );

    await assert.rejects(
      () => client.graphql("query partialWithErrors { viewer { login } }"),
      (error) => error instanceof QueryError && error.retryable && /backend hiccup despite data/.test(error.message),
    );
    assert.deepEqual(await client.graphql("query emptyErrors { viewer { login } }"), {
      data: { ok: true },
      errors: [],
    });
  },
);
