// Tests for direct `node:https` GitHub reads (PPS-208) and single bounded `401`
// token-refresh recovery (PPS-207), using a real loopback `node:https` server
// with an ephemeral self-signed TLS certificate.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  QueryError,
  createGhClient,
  createRateLimitBackoff,
  rateLimitOf,
  readTogether,
  samlSsoOf,
} from "../skills/watch-pr/scripts/gh-client.mjs";
import { createGitHub } from "../skills/watch-pr/scripts/github.mjs";

const watchPrScript = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
const watchRunScript = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-run.mjs", import.meta.url));
const prThreadsScript = fileURLToPath(new URL("../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
const fastClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const httpsRedirect = new URL("./fixtures/https-api-redirect.mjs", import.meta.url).href;

const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
const RUN_ID = "42858443183";

/**
 * @import { IncomingHttpHeaders, ServerResponse } from "node:http"
 * @import { CliRunResult } from "../skills/watch-pr/scripts/gh-client.mjs"
 * @typedef {{url: string, headers: IncomingHttpHeaders, rawBody: string}} RecordedRequest
 * @typedef {{path?: string, code?: number, stderr?: string, pages?: {status: number, body: unknown}[]}} CliResponse
 */

/** @param {string} dir */
function createTestCert(dir) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  return {
    key: readFileSync(keyPath, "utf8"),
    cert: readFileSync(certPath, "utf8"),
    certPath,
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {RecordedRequest} request */
function graphqlBody(request) {
  /** @type {unknown} */
  const body = JSON.parse(request.rawBody);
  assert(isRecord(body) && typeof body["query"] === "string" && isRecord(body["variables"]));
  return { query: body["query"], variables: body["variables"] };
}

/**
 * @param {ReturnType<typeof createTestCert>} certBundle
 * @param {(request: RecordedRequest, response: ServerResponse) => void} handler
 */
async function startHttpsServer(certBundle, handler) {
  /** @type {RecordedRequest[]} */
  const requests = [];
  let connections = 0;
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    let rawBody = "";
    req.setEncoding("utf8").on(
      "data",
      /** @param {string} chunk */ (chunk) => {
        rawBody += chunk;
      },
    );
    req.on("end", () => {
      assert(req.url !== undefined);
      const record = { url: req.url, headers: { ...req.headers }, rawBody };
      requests.push(record);
      handler(record, res);
    });
  });
  server.on("connection", () => {
    connections++;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address !== null && typeof address !== "string");
  return {
    baseUrl: `https://127.0.0.1:${address.port}`,
    requests,
    getConnections: () => connections,
    close: () => {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    },
  };
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {{stateFile: string, logFile: string}} files
 */
function writeFakeGh(dir, name, { stateFile, logFile }) {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  program: process.argv[1],
  argv,
  env: {
    hasGhToken: "GH_TOKEN" in process.env,
    hasGithubToken: "GITHUB_TOKEN" in process.env,
    ghHost: process.env.GH_HOST ?? null,
  },
}) + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (argv[0] === "auth" && argv[1] === "token") {
  const next = state.tokens?.length > 1 ? state.tokens.shift() : state.tokens?.[0];
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  if (next?.waitFor) await (await fetch(next.waitFor)).text();
  if (!next || next.code) {
    if (next?.stderr) process.stderr.write(next.stderr);
    process.exit(next?.code ?? 1);
  }
  process.stdout.write(next.stdout ?? (next.token + "\\n"));
  process.exit(0);
}
const pathResponse = state.cliResponses?.find((item) => item.path === argv[1]);
const apiNext = pathResponse ?? (state.cliResponses?.length > 1 ? state.cliResponses.shift() : state.cliResponses?.[0]);
if (!pathResponse) writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
if (!apiNext) {
  process.stderr.write("unexpected CLI api call: " + JSON.stringify(argv) + "\\n");
  process.exit(1);
}
for (const page of apiNext.pages ?? []) {
  process.stdout.write("HTTP/2.0 " + page.status + " " + (page.status === 200 ? "OK" : "Error") + "\\r\\n");
  for (const [k, v] of Object.entries(page.headers ?? {})) {
    process.stdout.write(k + ": " + v + "\\r\\n");
  }
  process.stdout.write("\\r\\n");
  if (page.body !== undefined) process.stdout.write(JSON.stringify(page.body) + "\\n");
}
if (apiNext.stderr) process.stderr.write(apiNext.stderr);
process.exit(apiNext.code ?? 0);
`,
    { mode: 0o755 },
  );
  return path;
}

/** @param {string} line */
function parseCall(line) {
  /** @type {unknown} */
  const call = JSON.parse(line);
  assert(isRecord(call) && typeof call["program"] === "string");
  const { program, argv, env } = call;
  assert(Array.isArray(argv) && argv.every((arg) => typeof arg === "string"));
  assert(isRecord(env) && typeof env["hasGhToken"] === "boolean" && typeof env["hasGithubToken"] === "boolean");
  assert(env["ghHost"] === null || typeof env["ghHost"] === "string");
  return {
    program,
    argv,
    env: { hasGhToken: env["hasGhToken"], hasGithubToken: env["hasGithubToken"], ghHost: env["ghHost"] },
  };
}

/** @param {string} logFile */
function readLog(logFile) {
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(parseCall);
}

/**
 * @param {ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 * @param {{gzip?: boolean}} [options]
 */
function sendJson(res, status, body, headers = {}, { gzip = false } = {}) {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  const wire = gzip ? gzipSync(payload) : payload;
  /** @type {Record<string, string>} */
  const outHeaders = { "Content-Type": "application/json", ...headers };
  if (gzip) {
    outHeaders["Content-Encoding"] = "gzip";
  }
  res.writeHead(status, outHeaders);
  res.end(wire);
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ onStdout?: (stdout: string) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<CliRunResult>}
 */
function runNode(args, env, { onStdout, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env, signal });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on(
      "data",
      /** @param {string} chunk */ (chunk) => {
        stdout += chunk;
        onStdout?.(stdout);
      },
    );
    child.stderr.setEncoding("utf8").on(
      "data",
      /** @param {string} chunk */ (chunk) => {
        stderr += chunk;
      },
    );
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

await test("direct node:https resolves token once with sanitized env, sends GitHub headers, decompresses gzip, and reuses keep-alive sockets", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-basic-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_resolved_once" }] }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-personal", { stateFile, logFile });

  const server = await startHttpsServer(cert, (req, res) => {
    if (req.url === "/graphql") {
      sendJson(res, 200, { data: { viewer: { login: "fitchmultz" } } }, {}, { gzip: true });
      return;
    }
    if (req.url.includes("/check-runs")) {
      sendJson(res, 200, { total_count: 1, check_runs: [{ id: 1 }] }, { ETag: '"cr-1"' }, { gzip: true });
      return;
    }
    sendJson(res, 200, { statuses: [] }, { ETag: '"st-1"' });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, {
    env: { ...process.env, GH_TOKEN: "ambient_must_not_be_used", GITHUB_TOKEN: "ambient_2" },
    apiBaseUrl: server.baseUrl,
    agent,
  });
  t.after(() => {
    client.close();
    agent.destroy();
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

  const cliCalls = readLog(logFile);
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
});

await test("text logs follow GitHub's signed redirect without forwarding the token", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "github-text-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "cli.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "test-token" }] }));
  const executable = writeFakeGh(dir, "gh-logs", { stateFile, logFile });
  const plainText = "first line\n\u001b[31mfailed log line\u001b[0m\n";
  const storage = await startHttpsServer(cert, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(plainText);
  });
  t.after(() => storage.close());
  const api = await startHttpsServer(cert, (_req, res) => {
    res.writeHead(302, { Location: `${storage.baseUrl}/log.txt?sig=signed` });
    res.end();
  });
  t.after(() => api.close());
  const agent = new https.Agent({ ca: cert.cert });
  const client = createGhClient(executable, { apiBaseUrl: api.baseUrl, agent });
  t.after(() => {
    client.close();
    agent.destroy();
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
    readLog(logFile).map(({ argv }) => argv),
    [["auth", "token", "--hostname", "github.com"]],
  );
});

await test("HTTPS classifies the private-repo rulesets plan limit without swallowing SSO or rate limits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "github-rulesets-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "plan-token" }] }));
  const executable = writeFakeGh(dir, "gh-plan", { stateFile, logFile: join(dir, "cli.ndjson") });
  const message = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  const server = await startHttpsServer(cert, (req, res) => {
    if (!req.url.includes("/rules/branches/")) {
      sendJson(res, 200, { protection: { required_status_checks: { contexts: ["classic CI"] } } });
    } else if (req.url.includes("/sso?")) {
      sendJson(res, 403, { message }, { "X-GitHub-SSO": "required; url=https://github.example/sso" });
    } else if (req.url.includes("/limit?")) {
      sendJson(res, 403, { message }, { "Retry-After": "60" });
    } else {
      sendJson(res, 403, { message });
    }
  });
  t.after(() => server.close());
  const agent = new https.Agent({ ca: cert.cert });
  const client = createGhClient(executable, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => {
    client.close();
    agent.destroy();
  });
  await assert.rejects(client.rest("repos/acme/app/rules/branches/main?per_page=100"), {
    name: "QueryError",
    status: 403,
    retryable: false,
    message: /Upgrade to GitHub Pro/,
  });
  const github = createGitHub(client);
  const pr = { owner: "acme", repo: "app" };
  assert.deepEqual(await github.requiredChecks(pr, "main"), ["classic CI"]);
  await assert.rejects(
    github.requiredChecks(pr, "sso"),
    (error) => error instanceof QueryError && error.status === 403 && Boolean(error.sso),
  );
  await assert.rejects(
    github.requiredChecks(pr, "limit"),
    (error) => error instanceof QueryError && error.status === 403 && error.rateLimit?.kind === "secondary",
  );
});

await test("HTTPS REST ETag 304 caching, Link pagination, off-origin guard, GraphQL cursor pagination, and GraphQL 200 errors", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-fidelity-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_fidelity" }] }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-personal", { stateFile, logFile });

  let etagPoll = 0;
  let bareArrayPoll = 0;
  const server = await startHttpsServer(cert, (req, res) => {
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
        // Must NOT send If-None-Match after full-capacity eviction.
        assert.equal(req.headers["if-none-match"], undefined);
        sendJson(res, 200, [{ id: 1 }, { id: 2 }], {
          Link: `<${server.baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=2>; rel="next", <${server.baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=3>; rel="last"`,
        });
      }
      return;
    }
    if (req.url === "/repos/o/r/issues/1/comments?per_page=2&page=2") {
      assert.equal(req.headers["if-none-match"], undefined);
      sendJson(res, 200, [{ id: 3 }, { id: 4 }], {
        Link: `<${server.baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=3>; rel="next"`,
      });
      return;
    }
    if (req.url === "/repos/o/r/issues/1/comments?per_page=2&page=3") {
      sendJson(res, 200, [{ id: 5 }]);
      return;
    }
    if (req.url === "/repos/o/r/evil-link") {
      sendJson(res, 200, [{ id: 1 }], {
        Link: '<https://evil.example.invalid/steal-token>; rel="next"',
      });
      return;
    }
    if (req.url === "/graphql") {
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
      if (query.includes("reviewThreads")) {
        if (variables["endCursor"] === undefined || variables["endCursor"] === null) {
          sendJson(res, 200, {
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
                  // Note: comments.pageInfo has only hasPreviousPage — must NOT stop reviewThreads pagination!
                  comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: "CUR_PAGE_2" },
                    nodes: [
                      {
                        id: "PRRT_1",
                        isResolved: false,
                        isOutdated: false,
                        path: "a.ts",
                        line: 1,
                        originalLine: 1,
                        rootComment: { nodes: [{ id: "PRRC_1", author: { login: "bob" }, body: "page 1" }] },
                        comments: {
                          totalCount: 1,
                          nodes: [{ id: "PRRC_1", author: { login: "bob" }, body: "page 1" }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        } else {
          assert.equal(variables["endCursor"], "CUR_PAGE_2");
          sendJson(res, 200, {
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
                  comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "PRRT_2",
                        isResolved: false,
                        isOutdated: false,
                        path: "b.ts",
                        line: 2,
                        originalLine: 2,
                        rootComment: { nodes: [{ id: "PRRC_2", author: { login: "carol" }, body: "page 2" }] },
                        comments: {
                          totalCount: 1,
                          nodes: [{ id: "PRRC_2", author: { login: "carol" }, body: "page 2" }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return;
      }
    }
    sendJson(res, 404, { message: "Not Found" });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, { apiBaseUrl: server.baseUrl, agent });
  const github = createGitHub(client);
  t.after(() => {
    client.close();
    agent.destroy();
  });

  // 1. ETag 304 + rotated ETag + mutation isolation
  const p1 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
  assert.deepEqual(p1, [{ check_runs: [{ id: 1, status: "in_progress" }] }]);
  assert(p1[0]);
  p1[0].check_runs.push({ id: 999, status: "in_progress" });
  const p2 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
  assert.deepEqual(p2, [{ check_runs: [{ id: 1, status: "in_progress" }] }]);
  const p3 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
  assert.deepEqual(p3, [{ check_runs: [{ id: 1, status: "completed" }] }]);

  // 2. Full-capacity bare array eviction + 3-page Link pagination
  assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [[{ id: 1 }]]);
  assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [[{ id: 1 }, { id: 2 }]]);
  assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [
    [{ id: 1 }, { id: 2 }],
    [{ id: 3 }, { id: 4 }],
    [{ id: 5 }],
  ]);

  // 3. Off-origin Link header rejected without leaking auth
  await assert.rejects(
    () => client.rest("repos/o/r/evil-link"),
    (error) => error instanceof QueryError && !error.retryable && /off-origin pagination Link/.test(error.message),
  );

  // 4. GraphQL cursor pagination across reviewThreads (skipping comments.pageInfo.hasPreviousPage)
  const pr = await github.pullRequest({ owner: "o", repo: "r", number: 1 });
  assert.deepEqual(
    pr.threads.map((item) => item.id),
    ["PRRT_1", "PRRT_2"],
  );

  // 5. GraphQL HTTP 200 with non-empty errors is rejected even when data is present
  await assert.rejects(
    () => client.graphql("query partialWithErrors { viewer { login } }"),
    (error) => error instanceof QueryError && error.retryable && /backend hiccup despite data/.test(error.message),
  );
  // Empty errors: [] succeeds
  assert.deepEqual(await client.graphql("query emptyErrors { viewer { login } }"), { data: { ok: true }, errors: [] });
});

await test("HTTPS rate limits keep REST vs GraphQL quotas distinct and SAML 403 / X-GitHub-SSO is distinct from 401 and rate limits", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-errors-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_err" }] }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-work", { stateFile, logFile });

  const restReset = 1_800_000_100;
  const gqlReset = Math.floor(Date.now() / 1000) + 40;
  const retryDate = "Wed, 21 Oct 2037 07:28:00 GMT";
  const ssoUrl = "https://github.com/orgs/workos/sso?authorization_request=REQ123";

  const server = await startHttpsServer(cert, (req, res) => {
    if (req.url === "/repos/workos/app/rest-limit") {
      sendJson(
        res,
        403,
        { message: "API rate limit exceeded for user ID 1." },
        {
          "X-RateLimit-Resource": "core",
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(restReset),
        },
      );
      return;
    }
    if (req.url === "/repos/workos/app/retry-after-date") {
      sendJson(res, 429, { message: "Too Many Requests" }, { "Retry-After": retryDate });
      return;
    }
    if (req.url === "/repos/workos/app/abuse-403") {
      sendJson(
        res,
        403,
        {
          message:
            "You have triggered an abuse detection mechanism and have been temporarily blocked from content creation.",
        },
        { "Retry-After": "60" },
      );
      return;
    }
    if (req.url === "/repos/workos/app/unrecognized-403") {
      sendJson(res, 403, { message: "Resource not accessible by personal access token" });
      return;
    }
    if (req.url === "/repos/workos/app/saml") {
      sendJson(
        res,
        403,
        {
          message:
            "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.",
        },
        {
          "X-GitHub-SSO": `required; url=${ssoUrl}`,
          // Even if remaining were 0, SAML must NEVER be misclassified as a rate limit.
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(restReset),
        },
      );
      return;
    }
    if (req.url === "/graphql") {
      const { query } = graphqlBody(req);
      if (query.includes("gqlRateLimit")) {
        sendJson(
          res,
          200,
          {
            data: null,
            errors: [
              {
                type: "RATE_LIMIT",
                code: "graphql_rate_limit",
                message: "API rate limit already exceeded for user ID 1.",
              },
            ],
          },
          {
            "X-RateLimit-Resource": "graphql",
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(gqlReset),
          },
        );
        return;
      }
      if (query.includes("gqlSaml")) {
        sendJson(
          res,
          200,
          {
            data: { repository: null },
            errors: [{ type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement." }],
          },
          {
            "X-GitHub-SSO": `required; url=${ssoUrl}`,
          },
        );
        return;
      }
    }
    sendJson(res, 404, { message: "Not Found" });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => {
    client.close();
    agent.destroy();
  });

  // REST primary rate limit uses REST reset timestamp.
  await assert.rejects(
    () => client.rest("repos/workos/app/rest-limit", { paginate: false }),
    (error) =>
      error instanceof QueryError &&
      error.retryable &&
      error.rateLimit?.kind === "primary" &&
      error.rateLimit.notBefore === restReset * 1000,
  );

  // GraphQL primary rate limit uses its own separate GraphQL reset timestamp.
  await assert.rejects(
    () => client.graphql("query gqlRateLimit { viewer { login } }"),
    (error) =>
      error instanceof QueryError &&
      error.retryable &&
      error.rateLimit?.kind === "primary" &&
      error.rateLimit.notBefore === gqlReset * 1000,
  );

  // HTTP 429 with HTTP-date Retry-After parses the date cleanly.
  await assert.rejects(
    () => client.rest("repos/workos/app/retry-after-date", { paginate: false }),
    (error) =>
      error instanceof QueryError &&
      error.retryable &&
      error.rateLimit?.kind === "secondary" &&
      error.rateLimit.notBefore === Date.parse(retryDate),
  );

  // GitHub abuse-detection 403 with Retry-After is classified as secondary rate limit and retries with backoff.
  const beforeAbuse = Date.now();
  const backoff = createRateLimitBackoff({ interval: 30, now: () => beforeAbuse });
  await assert.rejects(
    () => client.rest("repos/workos/app/abuse-403", { paginate: false }),
    (error) => {
      assert(error instanceof QueryError && error.retryable && error.status === 403);
      assert(error.rateLimit?.kind === "secondary");
      assert(error.rateLimit.notBefore >= beforeAbuse + 59_000 && error.rateLimit.notBefore <= beforeAbuse + 65_000);
      const wait = backoff.onRateLimit(error.rateLimit);
      assert.equal(wait.action, "wait");
      assert.ok(wait.waitSeconds >= 59 && wait.waitSeconds <= 65);
      return true;
    },
  );

  // Any non-SAML 403 carrying Retry-After is also classified as a secondary rate limit.
  assert.deepEqual(
    rateLimitOf(
      { status: 403, headers: new Map([["retry-after", "45"]]), body: { message: "Forbidden" } },
      [],
      beforeAbuse,
    ),
    { kind: "secondary", notBefore: beforeAbuse + 45_000 },
  );

  // Unrecognized non-SAML 403 without Retry-After or rate-limit text stays retryable (CLI parity).
  await assert.rejects(
    () => client.rest("repos/workos/app/unrecognized-403", { paginate: false }),
    (error) =>
      error instanceof QueryError &&
      error.retryable &&
      error.status === 403 &&
      error.rateLimit === undefined &&
      error.sso === undefined &&
      !error.authError,
  );

  // SAML 403 on REST: non-retryable, distinct from 401 and rateLimit, carries SSO URL.
  await assert.rejects(
    () => client.rest("repos/workos/app/saml", { paginate: false }),
    (error) =>
      error instanceof QueryError &&
      !error.retryable &&
      !error.authError &&
      error.rateLimit === undefined &&
      error.status === 403 &&
      error.sso?.url === ssoUrl &&
      error.message.includes("SAML SSO") &&
      error.message.includes(ssoUrl),
  );

  // SAML on GraphQL HTTP 200: same distinct diagnostic.
  await assert.rejects(
    () => client.graphql("query gqlSaml { viewer { login } }"),
    (error) =>
      error instanceof QueryError &&
      !error.retryable &&
      !error.authError &&
      error.rateLimit === undefined &&
      error.sso?.url === ssoUrl &&
      error.message.includes("SAML SSO"),
  );

  // SAML never triggers a 401 token refresh (`auth token` was only called once at startup).
  assert.equal(readLog(logFile).length, 1);

  // Direct unit check on samlSsoOf / rateLimitOf helpers.
  const samlRes = {
    status: 403,
    headers: new Map([
      ["x-github-sso", `required; url=${ssoUrl}`],
      ["x-ratelimit-remaining", "0"],
      ["x-ratelimit-reset", String(restReset)],
    ]),
    body: { message: "Resource protected by organization SAML enforcement." },
  };
  assert.equal(samlSsoOf(samlRes)?.url, ssoUrl);
  assert.equal(rateLimitOf(samlRes), undefined);
});

await test("PPS-207: single 401 refreshes token once (deduplicated across readTogether), discards stale ETags, and fails on persistent 401", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-401-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(
    stateFile,
    JSON.stringify({
      tokens: [{ token: "tok_v1" }, { token: "tok_v2" }, { token: "tok_v3_still_bad" }],
    }),
  );
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-work", { stateFile, logFile });

  let validToken = "tok_v1";
  /** @type {string[]} */
  const seenIfNoneMatchUnderV2 = [];
  const server = await startHttpsServer(cert, (req, res) => {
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
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => {
    client.close();
    agent.destroy();
  });

  // 1. Populate ETag cache under tok_v1.
  const seeded = await client.rest("repos/workos/tars/a", { paginate: false });
  assert.partialDeepStrictEqual(seeded, { auth: "Bearer tok_v1" });

  // 2. Rotate server to accept tok_v2 only. Fire 3 concurrent reads with stale tok_v1:
  //    all 3 must share ONE `auth token` refresh, discard tok_v1's ETag cache, and succeed!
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
  // Startup + 1 deduplicated refresh = 2 total `auth token` calls.
  assert.equal(readLog(logFile).length, 2);

  // 3. Persistent 401: server rejects both tok_v2 and refreshed tok_v3_still_bad.
  //    Must refresh ONCE, retry ONCE with tok_v3_still_bad, then fail non-retryably!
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
  assert.equal(readLog(logFile).length, 3);
});

await test("reads arriving during the first 401 refresh can still retry on the next poll", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-overlapping-401-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-work", { stateFile, logFile });

  const path = "repos/workos/tars/status";
  const lateRead = Promise.withResolvers();
  const server = await startHttpsServer(cert, (req, res) => {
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
  });
  t.after(() => server.close());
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

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  t.after(() => agent.destroy());
  const client = createGhClient(fakeGh, {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert.certPath },
    apiBaseUrl: server.baseUrl,
    agent,
  });
  t.after(() => client.close());

  const poll = readTogether([client.rest(path, { paginate: false }), lateRead.promise]);
  await assert.rejects(poll, { name: "QueryError", status: 401, authError: true, retryable: true });
  assert.equal(readLog(logFile).length, 2, "startup and one shared refresh on the first poll");
  assert.deepEqual(await client.rest(path, { paginate: false }), { ok: true });
  assert.equal(readLog(logFile).length, 3, "one more refresh on the next poll");
});

await test("CLI fallback for non-github.com GH_HOST and failing/malformed auth token never substitutes ambient GH_TOKEN/GITHUB_TOKEN", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-fallback-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);

  const server = await startHttpsServer(cert, (_req, res) => {
    sendJson(res, 200, { unexpected: "https-should-not-be-called" });
  });
  t.after(() => server.close());

  // 1. Failing `auth token` falls back cleanly to CLI and NEVER uses ambient GH_TOKEN/GITHUB_TOKEN.
  const state1 = join(temp, "state1.json");
  const log1 = join(temp, "log1.ndjson");
  writeFileSync(
    state1,
    JSON.stringify({
      tokens: [{ code: 1, stderr: "unknown subcommand auth\n" }],
      cliResponses: [{ pages: [{ status: 200, body: { from: "cli-fallback" } }] }],
    }),
  );
  writeFileSync(log1, "");
  const fakeCustom = writeFakeGh(temp, "gh-custom", { stateFile: state1, logFile: log1 });

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  t.after(() => agent.destroy());

  const client1 = createGhClient(fakeCustom, {
    env: { ...process.env, GH_TOKEN: "ghp_ambient_leak", GITHUB_TOKEN: "ghp_ambient_leak_2" },
    apiBaseUrl: server.baseUrl,
    agent,
  });
  t.after(() => client1.close());
  assert.deepEqual(await client1.rest("repos/o/r/status", { paginate: false }), { from: "cli-fallback" });
  assert.deepEqual(await client1.rest("repos/o/r/status", { paginate: false }), { from: "cli-fallback" });
  assert.equal(server.requests.length, 0, "must never substitute ambient GH_TOKEN into HTTPS");
  const calls1 = readLog(log1);
  // 1 startup `auth token` probe + 2 CLI `api` calls (never re-probing `auth token`).
  assert.equal(calls1.length, 3);
  assert(calls1[0] && calls1[1] && calls1[2]);
  assert.deepEqual(calls1[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(calls1[1].argv[0], "api");
  assert.equal(calls1[2].argv[0], "api");
  assert.ok(calls1.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));

  // 2. Malformed/multi-line stdout from `auth token` also falls back cleanly to CLI.
  const state2 = join(temp, "state2.json");
  const log2 = join(temp, "log2.ndjson");
  writeFileSync(
    state2,
    JSON.stringify({
      tokens: [{ stdout: "warning line\nnot a token\n" }],
      cliResponses: [{ pages: [{ status: 200, body: { from: "cli-malformed" } }] }],
    }),
  );
  writeFileSync(log2, "");
  const fakeMalformed = writeFakeGh(temp, "gh-weird", { stateFile: state2, logFile: log2 });
  const client2 = createGhClient(fakeMalformed, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => client2.close());
  assert.deepEqual(await client2.rest("repos/o/r/status", { paginate: false }), { from: "cli-malformed" });
  assert.equal(server.requests.length, 0);

  // 3. Non-github.com GH_HOST skips `auth token --hostname github.com` entirely and uses CLI.
  const state3 = join(temp, "state3.json");
  const log3 = join(temp, "log3.ndjson");
  writeFileSync(
    state3,
    JSON.stringify({
      tokens: [{ token: "should_never_be_called" }],
      cliResponses: [{ pages: [{ status: 200, body: { from: "ghe-cli" } }] }],
    }),
  );
  writeFileSync(log3, "");
  const fakeGhe = writeFakeGh(temp, "gh-ghe", { stateFile: state3, logFile: log3 });
  const client3 = createGhClient(fakeGhe, {
    env: { ...process.env, GH_HOST: "github.enterprise.internal" },
  });
  t.after(() => client3.close());
  assert.deepEqual(await client3.rest("repos/o/r/status", { paginate: false }), { from: "ghe-cli" });
  const calls3 = readLog(log3);
  assert.equal(calls3.length, 1);
  assert(calls3[0]);
  assert.equal(calls3[0].argv[0], "api");
  assert.equal(calls3[0].env.ghHost, "github.enterprise.internal");
});

await test("normal and fallback CLI report HTTP 200 RATE_LIMIT before an enclosing read drains", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-cli-rate-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  const reset = Math.floor(Date.now() / 1000) + 40;
  writeFileSync(
    stateFile,
    JSON.stringify({
      tokens: [{ code: 1 }],
      cliResponses: [
        {
          pages: [
            {
              status: 200,
              headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) },
              body: { errors: [{ type: "RATE_LIMIT", message: "API rate limit already exceeded for user ID 1." }] },
            },
          ],
        },
      ],
    }),
  );
  for (const name of ["gh", "gh-wrapper"]) {
    writeFileSync(logFile, "");
    const executable = writeFakeGh(temp, name, { stateFile, logFile });
    /** @type {QueryError | undefined} */
    let observed;
    const client = createGhClient(executable, {
      env: { ...process.env, GH_HOST: "github.com" },
      onRateLimit(error) {
        observed = error;
      },
    });
    /** @type {PromiseWithResolvers<void>} */
    const sibling = Promise.withResolvers();
    const request = client.graphql("query { viewer { login } }");
    const drained = readTogether([request, sibling.promise]).catch((/** @type {unknown} */ error) => error);
    try {
      await assert.rejects(request, (error) => {
        assert(error instanceof QueryError);
        assert.equal(error, observed);
        assert.deepEqual(error.rateLimit, { kind: "primary", notBefore: reset * 1000 });
        return true;
      });
    } finally {
      sibling.resolve();
      assert.equal(await drained, observed);
      client.close();
    }
    assert.deepEqual(
      readLog(logFile).map(({ argv }) => argv[0]),
      name === "gh" ? ["api"] : ["auth", "api"],
    );
  }
});

await test("a literal gh executable keeps repository-scoped CLI reads", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-literal-gh-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(
    stateFile,
    JSON.stringify({
      tokens: [{ token: "should_not_be_used" }],
      cliResponses: [{ pages: [{ status: 200, body: { from: "literal-gh-cli" } }] }],
    }),
  );
  writeFileSync(logFile, "");
  const executable = writeFakeGh(temp, "gh", { stateFile, logFile });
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
  const cliCalls = readLog(logFile);
  assert.equal(basename(executable), "gh");
  assert.equal(cliCalls.length, 2);
  assert(cliCalls[0]);
  assert.deepEqual(cliCalls[0].argv, ["api", path, "--include", "--jq", "."]);
  assert(cliCalls[1]);
  assert.equal(cliCalls[1].argv[0], "api");
  assert.equal(cliCalls[1].argv[1], "graphql");
  assert.ok(cliCalls[1].argv.includes("query=query($n:Int!){ viewer { login } }"));
  assert.ok(cliCalls[1].argv.includes("n=1"));
  assert.ok(cliCalls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
});

await test("watch-pr --once reuses one HTTPS client across multiple PRs for a named wrapper", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-once-reuse-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  const configFile = join(temp, "watch-pr.json");
  writeFileSync(configFile, JSON.stringify({ "*": { gh: "gh-work" } }));
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_reuse" }] }));
  writeFileSync(logFile, "");
  writeFakeGh(temp, "gh-work", { stateFile, logFile });

  const server = await startHttpsServer(cert, (req, res) => {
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
        repository: {
          defaultBranchRef: { target: { oid: "base" } },
          pullRequest: {
            url: `https://github.com/acme/app/pull/${number}`,
            state: "MERGED",
            isDraft: false,
            mergedAt: "2026-01-01T00:00:00Z",
            mergeCommit: { oid: "c".repeat(40) },
            mergeable: "UNKNOWN",
            mergeStateStatus: "UNKNOWN",
            reviewDecision: null,
            headRefOid: HEAD,
            headRefName: "feature",
            headRepository: { nameWithOwner: "acme/app" },
            baseRefName: "main",
            baseRefOid: "base",
            baseRef: { target: { oid: "base" } },
            potentialMergeCommit: null,
            changedFiles: 2,
            author: { __typename: "User", login: "alice" },
            mergeQueueEntry: null,
            comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
  });
  t.after(() => server.close());

  const result = await runNode(
    ["--import", httpsRedirect, watchPrScript, "--once", "--json", "101", "102", "--repo", "acme/app"],
    {
      ...process.env,
      PATH: `${temp}:${process.env["PATH"] ?? ""}`,
      WATCH_PR_CONFIG: configFile,
      WATCH_PR_GH: "",
      WATCH_PR_TEST_API_BASE: server.baseUrl,
      NODE_EXTRA_CA_CERTS: cert.certPath,
      GH_TOKEN: "ambient_ignored",
      GITHUB_TOKEN: "ambient_ignored_2",
    },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  /** @type {unknown} */
  const verdicts = JSON.parse(result.stdout);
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
  const cliCalls = readLog(logFile);
  assert.equal(cliCalls.length, 1);
  assert(cliCalls[0]);
  assert.equal(basename(cliCalls[0].program), "gh-work");
  assert.deepEqual(cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(cliCalls[0].env.hasGhToken, false);
  assert.equal(cliCalls[0].env.hasGithubToken, false);
});

await test("Retry-After stops HTTPS pagination before a rate-limited poll finishes draining", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-throttle-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  const configFile = join(temp, "watch-pr.json");
  const observeResponses = join(temp, "observe-responses.mjs");
  writeFileSync(
    observeResponses,
    `import ${JSON.stringify(httpsRedirect)};
import https from "node:https";
const request = https.request;
https.request = (url, options, receive) => request(url, options, (response) => {
  receive(response);
  const marker = response.headers["x-fixture-response"];
  if (marker !== undefined) response.once("end", () => console.log(marker));
});
`,
  );
  writeFileSync(configFile, JSON.stringify({ "*": { gh: "gh-work" } }));
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_throttle" }] }));
  writeFileSync(logFile, "");
  writeFakeGh(temp, "gh-work", { stateFile, logFile });
  /** @type {PromiseWithResolvers<void>} */
  const limited = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const statusStarted = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const otherPageReceived = Promise.withResolvers();
  const server = await startHttpsServer(cert, (req, res) => {
    /** @param {unknown} error */
    const closeResponse = (error) => res.destroy(error instanceof Error ? error : new Error(String(error)));
    if (req.url.includes("/check-runs?")) {
      statusStarted.promise
        .then(() => {
          sendJson(
            res,
            403,
            { message: "You have exceeded a secondary rate limit." },
            {
              "Retry-After": "40",
              "X-Fixture-Response": "received limit",
            },
          );
        })
        .catch(closeResponse);
      return;
    }
    if (req.url.includes("/status?")) {
      statusStarted.resolve();
      otherPageReceived.promise
        .then(() => sendJson(res, 200, { statuses: [] }, { "X-Fixture-Response": "received status" }))
        .catch(closeResponse);
      return;
    }
    if (req.url !== "/graphql") {
      sendJson(res, 200, { workflow_runs: [], required_status_checks: { contexts: [] } });
      return;
    }
    const { variables } = graphqlBody(req);
    if (variables["number"] === 418) {
      sendJson(res, 200, {
        data: { repository: { pullRequest: { state: "OPEN", headRefOid: HEAD, baseRefName: "main" } } },
      });
      return;
    }
    assert.equal(variables["number"], 419);
    const hasNextPage = variables["endCursor"] === undefined;
    // Deliver page one after the limit arrives, while PR 418's status is still in flight.
    limited.promise
      .then(() => {
        sendJson(
          res,
          200,
          {
            data: {
              repository: {
                pullRequest: {
                  url: "https://github.com/acme/app/pull/419",
                  state: "MERGED",
                  headRefOid: HEAD,
                  reviewThreads: { pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null }, nodes: [] },
                },
              },
            },
          },
          hasNextPage ? { "X-Fixture-Response": "received other first page" } : {},
        );
      })
      .catch(closeResponse);
  });
  t.after(() => server.close());
  const result = await runNode(
    ["--import", observeResponses, watchPrScript, "418", "419", "--repo", "acme/app", "--timeout", "1"],
    {
      ...process.env,
      PATH: `${temp}:${process.env["PATH"] ?? ""}`,
      WATCH_PR_CONFIG: configFile,
      WATCH_PR_GH: "",
      WATCH_PR_TEST_API_BASE: server.baseUrl,
      NODE_EXTRA_CA_CERTS: cert.certPath,
      GH_HOST: "github.com",
      GH_TOKEN: "ambient_ignored",
      GITHUB_TOKEN: "ambient_ignored_2",
    },
    {
      signal: AbortSignal.timeout(5000),
      onStdout(stdout) {
        if (stdout.includes("received limit")) {
          limited.resolve();
        }
        if (stdout.includes("received other first page")) {
          otherPageReceived.resolve();
        }
      },
    },
  );
  const queries = server.requests.filter(({ url }) => url === "/graphql").map(graphqlBody);
  assert.deepEqual(
    queries.map(({ variables }) => [variables["number"], variables["endCursor"]]),
    [
      [418, undefined],
      [419, undefined],
    ],
  );
  assert.ok(server.requests.every(({ headers }) => headers.authorization === "Bearer tok_throttle"));
  assert.equal(result.code, 5, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /received status[\s\S]*pull\/419 +BLOCKED: timed out after 1 s; GitHub secondary rate limit/,
  );
  const cliCalls = readLog(logFile);
  assert.equal(cliCalls.length, 1);
  assert(cliCalls[0]);
  assert.deepEqual(cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(cliCalls[0].env.hasGhToken, false);
  assert.equal(cliCalls[0].env.hasGithubToken, false);
  assert.doesNotMatch(result.stdout + result.stderr, /tok_throttle|ambient_ignored/);
});

await test("the outbound throttle covers REST pagination, redirects, and token refresh", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-outbound-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_original" }, { token: "tok_refreshed" }] }));
  writeFileSync(logFile, "");
  const executable = writeFakeGh(temp, "gh-personal", { stateFile, logFile });

  let throttled = false;
  let throttleOn401 = true;
  const failure = new QueryError("shared throttle", {
    rateLimit: { kind: "secondary", notBefore: Date.now() + 40_000 },
  });
  const server = await startHttpsServer(cert, (req, res) => {
    switch (req.url) {
      case "/pages":
        throttled = true;
        sendJson(res, 200, [1], { Link: '</pages?page=2>; rel="next"' });
        break;
      case "/redirect":
        throttled = true;
        sendJson(res, 302, undefined, { Location: "/destination" });
        break;
      case "/auth":
        if (req.headers.authorization === "Bearer tok_original") {
          throttled = throttleOn401;
          sendJson(res, 401, { message: "Bad credentials" });
        } else {
          sendJson(res, 200, { ok: true });
        }
        break;
      default:
        sendJson(res, 200, []);
    }
  });
  t.after(() => server.close());
  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(executable, {
    agent,
    apiBaseUrl: server.baseUrl,
    beforeRequest() {
      if (throttled) {
        throw failure;
      }
    },
  });
  t.after(() => {
    client.close();
    agent.destroy();
  });
  for (const path of ["/pages", "/redirect", "/auth"]) {
    throttled = false;
    await assert.rejects(client.rest(path), (error) => error === failure);
  }
  assert.deepEqual(
    server.requests.map(({ url }) => url),
    ["/pages", "/redirect", "/auth"],
  );
  assert.equal(readLog(logFile).length, 1, "no token refresh started during the throttle");

  throttled = false;
  throttleOn401 = false;
  assert.deepEqual(await client.rest("/auth", { paginate: false }), { ok: true });
  assert.equal(server.requests.at(-1)?.headers.authorization, "Bearer tok_refreshed");
  assert.equal(readLog(logFile).length, 2);
});

await test("end-to-end watch-pr.mjs, watch-run.mjs, and pr-threads.mjs over real node:https (zero per-poll gh spawns, PPS-207 recovery, CLI mutations)", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-e2e-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);

  const configFile = join(temp, "watch-pr.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      "*": { gh: "gh-personal" },
      workos: { gh: "gh-work" },
    }),
  );

  let prPoll = 0;
  let runPoll = 0;
  let expectedToken = "tok_e2e_1";
  let samlOnPendingDeployments = false;
  /** @type {string | undefined} */
  let checkRunsError;
  const revisions = {
    defaultBranchRef: { target: { oid: "base" } },
    pullRequest: {
      headRefOid: HEAD,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      baseRefName: "main",
      baseRefOid: "base",
      baseRef: { target: { oid: "base" } },
      potentialMergeCommit: { oid: "merge", parents: { nodes: [{ oid: "base" }, { oid: HEAD }] } },
    },
  };

  const server = await startHttpsServer(cert, (req, res) => {
    if (req.headers.authorization === "Bearer tok_personal") {
      sendJson(res, 404, { message: "Not Found" });
      return;
    }
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      sendJson(res, 401, { message: "Bad credentials" });
      return;
    }
    if (req.url === "/graphql") {
      const { query, variables } = graphqlBody(req);
      if (query.includes("reviewThreads")) {
        prPoll++;
        sendJson(res, 200, {
          data: {
            repository: {
              ...revisions,
              pullRequest: {
                ...revisions.pullRequest,
                url: "https://github.com/fitchmultz/pi/pull/418",
                state: "OPEN",
                isDraft: false,
                mergedAt: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: null,
                author: { __typename: "User", login: "fitchmultz" },
                mergeCommit: null,
                comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        });
        return;
      }
      if (query.includes("headRefOid")) {
        sendJson(res, 200, { data: { repository: revisions } });
        return;
      }
      if (query.includes("object(expression")) {
        sendJson(res, 200, { data: { repository: { pull_request: null, pull_request_target: null } } });
        return;
      }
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
    }
    if (req.url === `/repos/fitchmultz/pi/compare/base...${HEAD}?per_page=1`) {
      sendJson(
        res,
        200,
        { base_commit: { sha: "base" }, behind_by: 0 },
        { Link: `<${server.baseUrl}/compare-page-2>; rel="next"` },
      );
      return;
    }
    if (req.url.includes(`/commits/${HEAD}/check-runs`)) {
      if (checkRunsError !== undefined) {
        sendJson(res, 422, { message: checkRunsError });
        checkRunsError = undefined;
        return;
      }
      if (prPoll === 1) {
        sendJson(
          res,
          200,
          {
            check_runs: [
              {
                id: 1,
                name: "test",
                status: "in_progress",
                conclusion: null,
                html_url: "https://example.test/1",
                check_suite: { id: 1 },
              },
            ],
          },
          { ETag: '"cr-pending"' },
        );
      } else {
        sendJson(
          res,
          200,
          {
            check_runs: [
              {
                id: 1,
                name: "test",
                status: "completed",
                conclusion: "success",
                html_url: "https://example.test/1",
                check_suite: { id: 1 },
              },
            ],
          },
          { ETag: '"cr-passed"' },
        );
      }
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
    handleRun(req, res);
  });
  t.after(() => server.close());

  /**
   * @param {RecordedRequest} req
   * @param {ServerResponse} res
   */
  function handleRun(req, res) {
    if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}`) {
      runPoll++;
      if (samlOnPendingDeployments) {
        sendJson(res, 200, {
          id: Number(RUN_ID),
          name: "Deploy",
          status: "waiting",
          conclusion: null,
          head_sha: HEAD,
          html_url: `https://github.com/workos/tars/actions/runs/${RUN_ID}`,
        });
        return;
      }
      sendJson(res, 200, {
        id: Number(RUN_ID),
        name: "CI",
        status: runPoll === 1 ? "in_progress" : "completed",
        conclusion: runPoll === 1 ? null : "success",
        head_sha: HEAD,
        html_url: `https://github.com/workos/tars/actions/runs/${RUN_ID}`,
      });
      return;
    }
    if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`) {
      if (samlOnPendingDeployments) {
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
    if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/pending_deployments` && samlOnPendingDeployments) {
      sendJson(
        res,
        403,
        { message: "Resource protected by organization SAML enforcement." },
        {
          "X-GitHub-SSO": "required; url=https://github.com/orgs/workos/sso?authorization_request=RUNSSO",
        },
      );
      return;
    }
    sendJson(res, 404, { message: `Unhandled ${req.url}` });
  }

  const stateFile = join(temp, "gh-state.json");
  const logFile = join(temp, "gh-log.ndjson");
  for (const name of ["gh", "gh-personal", "gh-work"]) {
    writeFakeGh(temp, name, { stateFile, logFile });
  }

  /**
   * @param {string} scriptPath
   * @param {string[]} args
   * @param {{tokens: ({token: string} | {code: number})[], cliResponses?: CliResponse[], env?: NodeJS.ProcessEnv}} options
   */
  const runScript = async (scriptPath, args, { tokens, cliResponses = [], env = {} }) => {
    writeFileSync(stateFile, JSON.stringify({ tokens, cliResponses }));
    writeFileSync(logFile, "");
    const beforeReqs = server.requests.length;
    const result = await runNode(["--import", fastClock, "--import", httpsRedirect, scriptPath, ...args], {
      ...process.env,
      PATH: `${temp}:${process.env["PATH"] ?? ""}`,
      WATCH_PR_CONFIG: configFile,
      WATCH_PR_TEST_API_BASE: server.baseUrl,
      NODE_EXTRA_CA_CERTS: cert.certPath,
      GH_TOKEN: "ambient_ignored",
      GITHUB_TOKEN: "ambient_ignored_2",
      ...env,
    });
    return {
      code: result.code,
      out: result.stdout,
      err: result.stderr,
      cliCalls: readLog(logFile),
      httpsRequests: server.requests.slice(beforeReqs),
    };
  };

  // 1. Multi-poll watch-pr.mjs over real node:https: 1 `auth token` call total, 0 `gh api` calls,
  //    status endpoint gets 304 on Poll 2 while GraphQL runs fresh on both polls.
  prPoll = 0;
  expectedToken = "tok_e2e_1";
  const prWatch = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ token: "tok_e2e_1" }],
  });
  assert.equal(prWatch.code, 0, prWatch.out + prWatch.err);
  assert.match(prWatch.out, /\nREADY\n/);
  assert.equal(prWatch.cliCalls.length, 1);
  assert(prWatch.cliCalls[0]);
  assert.equal(basename(prWatch.cliCalls[0].program), "gh-personal");
  assert.deepEqual(prWatch.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.ok(
    prWatch.httpsRequests.some((r) => r.url.includes("/status") && r.headers["if-none-match"] === '"status-empty"'),
    "second poll should revalidate unchanged REST endpoint via If-None-Match",
  );
  assert.equal(prWatch.httpsRequests.filter((r) => r.url.includes("/compare")).length, 1);

  // 2. Poll-cadence 401 recovery on watch-pr.mjs:
  //    Poll 1 fails with 401 while `auth token` still returns old token;
  //    Poll 2 re-resolves fresh token and reaches READY (exit 0)!
  prPoll = 1;
  expectedToken = "tok_rotated";
  const prRecovered = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [
      { token: "tok_stale" }, // startup
      { token: "tok_stale" }, // immediate refresh on Poll 1 401 (unchanged)
      { token: "tok_rotated" }, // Poll 2 pre-request refresh (rotated!)
    ],
  });
  assert.equal(prRecovered.code, 0, prRecovered.out + prRecovered.err);
  assert.match(prRecovered.out, /retry 1\/1:.*HTTP 401/);
  assert.match(prRecovered.out, /\nREADY\n/);
  assert.equal(prRecovered.cliCalls.length, 3);

  // 3. Persistent 401 with unchanged token aborts after 1 bounded retry (polling) and 0 retries (--once).
  expectedToken = "tok_never";
  const prPersistent = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ token: "tok_bad" }],
  });
  assert.equal(prPersistent.code, 7, prPersistent.out + prPersistent.err);
  assert.match(prPersistent.out, /BLOCKED: GitHub query failed:.*HTTP 401/);
  // Startup + Poll 1 refresh + Poll 2 pre-request refresh = 3 auth token calls (NOT 5 polls!).
  assert.equal(prPersistent.cliCalls.length, 3);

  const prOnce401 = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi", "--once"], {
    tokens: [{ token: "tok_bad" }],
  });
  assert.equal(prOnce401.code, 7, prOnce401.out + prOnce401.err);
  assert.match(prOnce401.out, /BLOCKED: GitHub query failed:.*HTTP 401/);
  assert.equal(prOnce401.cliCalls.length, 2); // startup + 1 refresh attempt, no sleep/retry

  // 4. Multi-poll watch-run.mjs over real node:https: 1 `auth token` call (gh-work), 0 `gh api` calls.
  runPoll = 0;
  expectedToken = "tok_work_1";
  const runWatch = await runScript(watchRunScript, [`https://github.com/workos/tars/actions/runs/${RUN_ID}`], {
    tokens: [{ token: "tok_work_1" }],
  });
  assert.equal(runWatch.code, 0, runWatch.out + runWatch.err);
  assert.match(runWatch.out, /\nPASSED\n/);
  assert.equal(runWatch.cliCalls.length, 1);
  assert(runWatch.cliCalls[0]);
  assert.equal(basename(runWatch.cliCalls[0].program), "gh-work");

  // 5. watch-run.mjs must NOT swallow SAML 403 on optional pending_deployments read.
  samlOnPendingDeployments = true;
  const runSaml = await runScript(watchRunScript, [`https://github.com/workos/tars/actions/runs/${RUN_ID}`, "--once"], {
    tokens: [{ token: "tok_work_1" }],
  });
  samlOnPendingDeployments = false;
  assert.equal(runSaml.code, 7, runSaml.out + runSaml.err);
  assert.match(runSaml.out, /SAML SSO authorization required/);
  assert.match(runSaml.out, /authorization_request=RUNSSO/);

  // 6. pr-threads.mjs: ownership preflight runs over HTTPS; --reply and --resolve mutations stay strictly on `gh` CLI
  //    and NEVER replay on 401; --list uses direct HTTPS!
  expectedToken = "tok_work_1";
  const bodyFile = join(temp, "reply.md");
  writeFileSync(bodyFile, "Addressed in latest commit.\n");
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
  assert.ok(mutated.cliCalls.slice(1).every((call) => call.argv[0] === "api" && basename(call.program) === "gh-work"));

  // Explicit https://github.com/... PR URL pins GH_HOST=github.com even when ambient GH_HOST points at GHE.
  const pinnedHost = await runScript(
    prThreadsScript,
    ["https://github.com/workos/tars/pull/418", "--resolve", "IC_1"],
    {
      tokens: [{ token: "tok_work_1" }],
      cliResponses: [
        { pages: [{ status: 200, body: { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } } }] },
      ],
      env: { GH_HOST: "ghe.example.com" },
    },
  );
  assert.equal(pinnedHost.code, 0, pinnedHost.out + pinnedHost.err);
  assert.equal(
    pinnedHost.httpsRequests.length,
    1,
    "explicit github.com URL stays on github.com HTTPS despite ambient GHE GH_HOST",
  );
  assert.equal(pinnedHost.cliCalls.length, 2);
  assert(pinnedHost.cliCalls[0]);
  assert.deepEqual(pinnedHost.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);

  // Mutation hitting 401 / exit 4 is NEVER replayed.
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

  // pr-threads.mjs --list uses direct HTTPS (1 `auth token`, 0 `gh api`).
  prPoll = 0;
  expectedToken = "tok_e2e_1";
  const listed = await runScript(prThreadsScript, ["418", "--repo", "fitchmultz/pi", "--list"], {
    tokens: [{ token: "tok_e2e_1" }],
  });
  assert.equal(listed.code, 0, listed.out + listed.err);
  assert.equal(listed.cliCalls.length, 1);
  assert(listed.cliCalls[0]);
  assert.deepEqual(listed.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(listed.httpsRequests.length, 1);

  // 7. CLI fallback exit-4 recovery on watch-pr.mjs: Poll 1 exits 4, Poll 2 recovers cleanly;
  //    persistent CLI exit 4 aborts after 1 bounded retry (polling) and immediately under --once.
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
  const cliRecovered = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ code: 1 }],
    cliResponses: [cliExit4, cliPrMerged],
  });
  assert.equal(cliRecovered.code, 0, cliRecovered.out + cliRecovered.err);
  assert.match(cliRecovered.out, /retry 1\/1:.*exited 4/);
  assert.match(cliRecovered.out, /\nMERGED\n/);
  assert.equal(cliRecovered.cliCalls.filter((c) => c.argv[0] === "api").length, 2);

  const cliPersistent = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ code: 1 }],
    cliResponses: [cliExit4],
  });
  assert.equal(cliPersistent.code, 7, cliPersistent.out + cliPersistent.err);
  assert.match(cliPersistent.out, /BLOCKED: GitHub query failed:.*exited 4/);
  assert.equal(cliPersistent.cliCalls.filter((c) => c.argv[0] === "api").length, 2);

  const cliOnceExit4 = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi", "--once"], {
    tokens: [{ code: 1 }],
    cliResponses: [cliExit4],
  });
  assert.equal(cliOnceExit4.code, 7, cliOnceExit4.out + cliOnceExit4.err);
  assert.equal(cliOnceExit4.cliCalls.filter((c) => c.argv[0] === "api").length, 1);

  await t.test("default gh keeps repository-aware workflow run routing", async () => {
    const watchedRun = await runScript(
      watchRunScript,
      [`https://github.com/workos/tars/actions/runs/${RUN_ID}`, "--once"],
      {
        env: { WATCH_PR_CONFIG: join(temp, "absent.json"), WATCH_PR_GH: "" },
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
      },
    );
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

  await t.test("a transient 422 fetching check runs retries the PR poll", async () => {
    prPoll = 0;
    expectedToken = "tok_e2e_1";
    checkRunsError = "No commit found for SHA";
    const watchedPr = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
      tokens: [{ token: expectedToken }],
    });
    assert.equal(watchedPr.code, 0, watchedPr.out + watchedPr.err);
    assert.match(watchedPr.out, /retry 1\/5:.*HTTP 422: No commit found for SHA/);
    assert.match(watchedPr.out, /\nREADY\n/);
    assert.equal(prPoll, 2);
  });
});
