// PPS-207 single bounded 401 token-refresh recovery, overlapping refresh
// coordination, CLI fallback isolation, and literal `gh` routing.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { QueryError, createGhClient, readTogether } from "../skills/watch-pr/scripts/gh-client.mjs";
import {
  createHttpsHarness,
  readCliLog,
  sendJson,
  startHttpsServer,
  useTestCert,
  writeFakeGh,
} from "./fixtures/watch-pr-https.mjs";

const getCert = useTestCert();

nodeTest(
  "single 401 refreshes token once across readTogether, discards stale ETags, and fails on persistent 401",
  async (t) => {
    let validToken = "tok_v1";
    /** @type {string[]} */
    const seenIfNoneMatchUnderV2 = [];
    const { client, readLog } = await createHttpsHarness(t, getCert(), {
      prefix: "watch-pr-https-401-",
      name: "gh-work",
      tokens: [{ token: "tok_v1" }, { token: "tok_v2" }, { token: "tok_v3_still_bad" }],
      handler(req, res) {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${validToken}`) {
          sendJson(res, 401, { message: "Bad credentials" });
          return;
        }
        if (auth === "Bearer tok_v2" && req.headers["if-none-match"] !== undefined) {
          seenIfNoneMatchUnderV2.push(req.headers["if-none-match"]);
        }
        if (req.url === "/graphql") {
          sendJson(res, 200, { data: { ok: auth } });
          return;
        }
        sendJson(res, 200, { path: req.url, auth }, { ETag: `"etag-${auth}"` });
      },
    });

    // 1. Populate ETag cache under tok_v1.
    const seeded = await client.rest("repos/workos/tars/a", { paginate: false });
    assert.partialDeepStrictEqual(seeded, { auth: "Bearer tok_v1" });

    // 2. Rotate server to accept tok_v2 only. Three concurrent reads with stale tok_v1
    //    must share one `auth token` refresh, discard tok_v1's ETag cache, and succeed.
    validToken = "tok_v2";
    const [rA, rB, rGql] = await readTogether([
      client.rest("repos/workos/tars/a", { paginate: false }),
      client.rest("repos/workos/tars/b", { paginate: false }),
      client.graphql("query { ok }"),
    ]);
    assert.partialDeepStrictEqual(rA, { auth: "Bearer tok_v2" });
    assert.partialDeepStrictEqual(rB, { auth: "Bearer tok_v2" });
    assert.partialDeepStrictEqual(rGql, { data: { ok: "Bearer tok_v2" } });
    assert.deepEqual(seenIfNoneMatchUnderV2, [], "ETag cache must be discarded when token changes");
    assert.equal(readLog().length, 2, "startup plus one deduplicated refresh");

    // 3. Persistent 401 refreshes once, retries once with tok_v3_still_bad, then fails non-retryably.
    validToken = "tok_never_matches";
    await assert.rejects(
      () => client.rest("repos/workos/tars/a", { paginate: false }),
      (error) =>
        error instanceof QueryError &&
        !error.retryable &&
        error.status === 401 &&
        error.authError &&
        /HTTP 401/.test(error.message) &&
        /after refreshing token via/.test(error.message),
    );
    assert.equal(readLog().length, 3);
  },
);

nodeTest("reads arriving during the first 401 refresh can still retry on the next poll", async (t) => {
  const cert = getCert();
  const path = "repos/workos/tars/status";
  /** @type {PromiseWithResolvers<unknown>} */
  const lateRead = Promise.withResolvers();
  const { stateFile, server, client, readLog } = await createHttpsHarness(t, cert, {
    prefix: "watch-pr-https-overlapping-401-",
    name: "gh-work",
    tokens: [],
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert.certPath },
    handler(req, res) {
      if (req.url === "/refresh-started") {
        lateRead.resolve(client.rest(path, { paginate: false }));
        // Let the second read start while the CLI refresh command is still waiting.
        setImmediate(() => sendJson(res, 200, {}));
        return;
      }
      if (req.headers.authorization === "Bearer tok_fresh") {
        sendJson(res, 200, { ok: true });
      } else {
        sendJson(res, 401, { message: "Bad credentials" });
      }
    },
  });
  writeFileSync(
    stateFile,
    JSON.stringify({
      tokens: [
        { token: "tok_stale" },
        { token: "tok_stale", waitFor: `${server.baseUrl}/refresh-started` },
        { token: "tok_fresh" },
      ],
    }),
  );

  const poll = readTogether([client.rest(path, { paginate: false }), lateRead.promise]);
  await assert.rejects(poll, { name: "QueryError", status: 401, authError: true, retryable: true });
  assert.equal(readLog().length, 2, "startup and one shared refresh on the first poll");
  assert.deepEqual(await client.rest(path, { paginate: false }), { ok: true });
  assert.equal(readLog().length, 3, "one more refresh on the next poll");
});

nodeTest(
  "CLI fallback for non-github.com GH_HOST and failing/malformed auth token never substitutes ambient tokens",
  async (t) => {
    const cert = getCert();
    using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-https-fallback-"));
    const dir = temp.path;
    const server = await startHttpsServer(cert, (_req, res) => {
      sendJson(res, 200, { unexpected: "https-should-not-be-called" });
    });
    t.after(() => server.close());
    const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
    t.after(() => agent.destroy());

    const cases = [
      {
        name: "gh-custom",
        tokens: [{ code: 1, stderr: "unknown subcommand auth\n" }],
        expectedBody: { from: "cli-fallback" },
        reads: 2,
        env: { ...process.env, GH_TOKEN: "ghp_ambient_leak", GITHUB_TOKEN: "ghp_ambient_leak_2" },
        useServer: true,
        expectedFirstArgv: ["auth", "token", "--hostname", "github.com"],
        expectedCallKinds: ["auth", "api", "api"],
        expectedGhHost: null,
      },
      {
        name: "gh-weird",
        tokens: [{ stdout: "warning line\nnot a token\n" }],
        expectedBody: { from: "cli-malformed" },
        reads: 1,
        env: process.env,
        useServer: true,
        expectedFirstArgv: ["auth", "token", "--hostname", "github.com"],
        expectedCallKinds: ["auth", "api"],
        expectedGhHost: null,
      },
      {
        name: "gh-ghe",
        tokens: [{ token: "should_never_be_called" }],
        expectedBody: { from: "ghe-cli" },
        reads: 1,
        env: { ...process.env, GH_HOST: "github.enterprise.internal" },
        useServer: false,
        expectedFirstArgv: null,
        expectedCallKinds: ["api"],
        expectedGhHost: "github.enterprise.internal",
      },
    ];

    for (const item of cases) {
      const stateFile = join(dir, `${item.name}-state.json`);
      const logFile = join(dir, `${item.name}-log.ndjson`);
      writeFileSync(
        stateFile,
        JSON.stringify({
          tokens: item.tokens,
          cliResponses: [{ pages: [{ status: 200, body: item.expectedBody }] }],
        }),
      );
      writeFileSync(logFile, "");
      const executable = writeFakeGh(dir, item.name, { stateFile, logFile });
      const client = createGhClient(executable, {
        env: item.env,
        ...(item.useServer ? { apiBaseUrl: server.baseUrl, agent } : {}),
      });
      try {
        for (let i = 0; i < item.reads; i++) {
          assert.deepEqual(await client.rest("repos/o/r/status", { paginate: false }), item.expectedBody);
        }
      } finally {
        client.close();
      }
      const calls = readCliLog(logFile);
      assert.deepEqual(
        calls.map(({ argv }) => argv[0]),
        item.expectedCallKinds,
      );
      if (item.expectedFirstArgv !== null) {
        assert(calls[0]);
        assert.deepEqual(calls[0].argv, item.expectedFirstArgv);
      }
      assert.ok(calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
      if (item.expectedGhHost !== null) {
        assert(calls[0]);
        assert.equal(calls[0].env.ghHost, item.expectedGhHost);
      }
    }
    assert.equal(server.requests.length, 0, "must never substitute ambient tokens or use HTTPS on fallback");
  },
);

nodeTest("a literal gh executable keeps repository-scoped CLI reads", async (t) => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-literal-gh-"));
  const dir = temp.path;
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "calls.ndjson");
  writeFileSync(
    stateFile,
    JSON.stringify({
      tokens: [{ token: "should_not_be_used" }],
      cliResponses: [{ pages: [{ status: 200, body: { from: "literal-gh-cli" } }] }],
    }),
  );
  writeFileSync(logFile, "");
  const executable = writeFakeGh(dir, "gh", { stateFile, logFile });
  const path = "repos/acme/app/commits/abc/check-runs?per_page=100";
  const client = createGhClient(executable, {
    env: { ...process.env, GH_TOKEN: "ambient_ignored", GITHUB_TOKEN: "ambient_ignored_2" },
    apiBaseUrl: "https://127.0.0.1:1",
  });
  t.after(() => client.close());

  assert.deepEqual(await client.rest(path, { paginate: false }), { from: "literal-gh-cli" });
  assert.deepEqual(await client.graphql("query($n:Int!){ viewer { login } }", { n: 1 }), {
    from: "literal-gh-cli",
  });
  const cliCalls = readCliLog(logFile);
  assert.equal(basename(executable), "gh");
  assert.equal(cliCalls.length, 2);
  assert(cliCalls[0] && cliCalls[1]);
  assert.deepEqual(cliCalls[0].argv, ["api", path, "--include", "--jq", "."]);
  assert.equal(cliCalls[1].argv[0], "api");
  assert.equal(cliCalls[1].argv[1], "graphql");
  assert.ok(cliCalls[1].argv.includes("query=query($n:Int!){ viewer { login } }"));
  assert.ok(cliCalls[1].argv.includes("n=1"));
  assert.ok(cliCalls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
});
