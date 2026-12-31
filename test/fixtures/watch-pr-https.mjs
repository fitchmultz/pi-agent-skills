// Shared loopback `node:https` test fixtures for `watch-pr` transport, error,
// fallback, and end-to-end CLI tests.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createGhClient } from "../../skills/watch-pr/scripts/gh-client.mjs";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

export const watchPrScript = fileURLToPath(new URL("../../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
export const watchRunScript = fileURLToPath(new URL("../../skills/watch-pr/scripts/watch-run.mjs", import.meta.url));
export const prThreadsScript = fileURLToPath(new URL("../../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
export const fastClock = new URL("./fast-clock.mjs", import.meta.url).href;
export const httpsRedirect = new URL("./https-api-redirect.mjs", import.meta.url).href;

export const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
export const RUN_ID = "42858443183";

/**
 * @import { IncomingHttpHeaders, ServerResponse } from "node:http"
 * @import { TestContext } from "node:test"
 * @import { CliRunResult, GhClient, QueryError, RateLimitInfo } from "../../skills/watch-pr/scripts/gh-client.mjs"
 * @typedef {{ key: string, cert: string, certPath: string, cleanup: () => void }} CertBundle
 * @typedef {{ url: string, headers: IncomingHttpHeaders, rawBody: string }} RecordedRequest
 * @typedef {{ token?: string, stdout?: string, code?: number, stderr?: string, waitFor?: string }} TokenEntry
 * @typedef {{ status: number, headers?: Record<string, string>, body?: unknown }} CliResponsePage
 * @typedef {{ path?: string, code?: number, stderr?: string, pages?: CliResponsePage[] }} CliResponse
 * @typedef {{ program: string, argv: string[], env: { hasGhToken: boolean, hasGithubToken: boolean, ghHost: string | null } }} LoggedCliCall
 * @typedef {{ baseUrl: string, requests: RecordedRequest[], getConnections: () => number, close: () => Promise<void> }} TestHttpsServer
 */

/**
 * Generates an ephemeral self-signed loopback TLS certificate in an isolated temp directory.
 * @returns {CertBundle}
 */
function createTestCert() {
  const temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-https-cert-"));
  const keyPath = join(temp.path, "key.pem");
  const certPath = join(temp.path, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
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
    cleanup: () => temp.remove(),
  };
}

/**
 * Registers file-scoped hooks that create one immutable loopback TLS certificate
 * per test file and remove its temporary directory after all tests finish.
 * @returns {() => CertBundle}
 */
export function useTestCert() {
  /** @type {CertBundle | undefined} */
  let bundle;
  before(() => {
    bundle = createTestCert();
  });
  after(() => {
    bundle?.cleanup();
    bundle = undefined;
  });
  return () => {
    assert(bundle !== undefined, "loopback TLS certificate fixture was not initialized");
    return bundle;
  };
}

/**
 * @param {RecordedRequest} request
 * @returns {{ query: string, variables: Record<string, unknown> }}
 */
export function graphqlBody(request) {
  const body = parseJson(request.rawBody);
  assert(isRecord(body) && typeof body["query"] === "string" && isRecord(body["variables"]));
  return { query: body["query"], variables: body["variables"] };
}

/**
 * @param {ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 * @param {{ gzip?: boolean }} [options]
 * @returns {void}
 */
export function sendJson(res, status, body, headers = {}, { gzip = false } = {}) {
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
 * @param {CertBundle} certBundle
 * @param {(request: RecordedRequest, response: ServerResponse) => void} handler
 * @returns {Promise<TestHttpsServer>}
 */
export async function startHttpsServer(certBundle, handler) {
  /** @type {RecordedRequest[]} */
  const requests = [];
  let connections = 0;
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    let rawBody = "";
    req.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      rawBody += chunk;
    });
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
 * @param {{ stateFile: string, logFile: string }} files
 * @returns {string}
 */
export function writeFakeGh(dir, name, { stateFile, logFile }) {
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

/**
 * @param {string} line
 * @returns {LoggedCliCall}
 */
function parseCall(line) {
  const call = parseJson(line);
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

/**
 * @param {string} logFile
 * @returns {LoggedCliCall[]}
 */
export function readCliLog(logFile) {
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(parseCall);
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ onStdout?: ((stdout: string) => void) | undefined, signal?: AbortSignal | undefined }} [options]
 * @returns {Promise<CliRunResult>}
 */
function runNode(args, env, { onStdout, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env, signal });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stdout += chunk;
      onStdout?.(stdout);
    });
    child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Creates an isolated per-test temp dir, fake `gh` CLI, loopback HTTPS server,
 * `https.Agent`, and `GhClient` with automatic `t.after(...)` teardown.
 *
 * @param {TestContext} t
 * @param {CertBundle} certBundle
 * @param {{
 *   prefix?: string | undefined,
 *   name?: string | undefined,
 *   tokens?: TokenEntry[] | undefined,
 *   cliResponses?: CliResponse[] | undefined,
 *   handler: (request: RecordedRequest, response: ServerResponse) => void,
 *   env?: NodeJS.ProcessEnv | undefined,
 *   keepAlive?: boolean | undefined,
 *   beforeRequest?: (() => void) | undefined,
 *   onRateLimit?: ((error: QueryError, limit: RateLimitInfo, startedAt: number) => void) | undefined,
 * }} options
 * @returns {Promise<{
 *   dir: string,
 *   stateFile: string,
 *   logFile: string,
 *   executable: string,
 *   server: TestHttpsServer,
 *   agent: https.Agent,
 *   client: GhClient,
 *   readLog: () => LoggedCliCall[],
 * }>}
 */
export async function createHttpsHarness(
  t,
  certBundle,
  {
    prefix = "watch-pr-https-",
    name = "gh-work",
    tokens = [{ token: "tok_test" }],
    cliResponses,
    handler,
    env,
    keepAlive = true,
    beforeRequest,
    onRateLimit,
  },
) {
  const temp = mkdtempDisposableSync(join(tmpdir(), prefix));
  const dir = temp.path;
  t.after(() => temp.remove());
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens, ...(cliResponses === undefined ? {} : { cliResponses }) }));
  writeFileSync(logFile, "");
  const executable = writeFakeGh(dir, name, { stateFile, logFile });
  const server = await startHttpsServer(certBundle, handler);
  t.after(() => server.close());
  const agent = new https.Agent({ keepAlive, ca: certBundle.cert });
  const client = createGhClient(executable, {
    env,
    apiBaseUrl: server.baseUrl,
    agent,
    beforeRequest,
    onRateLimit,
  });
  t.after(() => {
    client.close();
    agent.destroy();
  });
  return { dir, stateFile, logFile, executable, server, agent, client, readLog: () => readCliLog(logFile) };
}

/**
 * Creates an isolated per-test E2E runner for `watch-pr.mjs`, `watch-run.mjs`,
 * and `pr-threads.mjs` against a dedicated loopback HTTPS server.
 *
 * @param {TestContext} t
 * @param {CertBundle} certBundle
 * @param {{
 *   prefix?: string,
 *   config?: Record<string, { gh: string }>,
 *   executables?: readonly string[],
 *   handler: (request: RecordedRequest, response: ServerResponse) => void,
 * }} options
 * @returns {Promise<{
 *   dir: string,
 *   configFile: string,
 *   stateFile: string,
 *   logFile: string,
 *   server: TestHttpsServer,
 *   runScript: (
 *     scriptPath: string,
 *     args: string[],
 *     runOptions: {
 *       tokens: TokenEntry[],
 *       cliResponses?: CliResponse[] | undefined,
 *       env?: NodeJS.ProcessEnv | undefined,
 *       useFastClock?: boolean | undefined,
 *       imports?: readonly string[] | undefined,
 *       onStdout?: ((stdout: string) => void) | undefined,
 *       signal?: AbortSignal | undefined,
 *     },
 *   ) => Promise<{
 *     code: number | null,
 *     out: string,
 *     err: string,
 *     cliCalls: LoggedCliCall[],
 *     httpsRequests: RecordedRequest[],
 *   }>,
 * }>}
 */
export async function createScriptHarness(
  t,
  certBundle,
  {
    prefix = "watch-pr-e2e-",
    config = { "*": { gh: "gh-personal" }, workos: { gh: "gh-work" } },
    executables = ["gh", "gh-personal", "gh-work"],
    handler,
  },
) {
  const temp = mkdtempDisposableSync(join(tmpdir(), prefix));
  const dir = temp.path;
  t.after(() => temp.remove());
  const configFile = join(dir, "watch-pr.json");
  const stateFile = join(dir, "gh-state.json");
  const logFile = join(dir, "gh-log.ndjson");
  writeFileSync(configFile, JSON.stringify(config));
  for (const name of executables) {
    writeFakeGh(dir, name, { stateFile, logFile });
  }
  const server = await startHttpsServer(certBundle, handler);
  t.after(() => server.close());

  /**
   * @param {string} scriptPath
   * @param {string[]} args
   * @param {{
   *   tokens: TokenEntry[],
   *   cliResponses?: CliResponse[] | undefined,
   *   env?: NodeJS.ProcessEnv | undefined,
   *   useFastClock?: boolean | undefined,
   *   imports?: readonly string[] | undefined,
   *   onStdout?: ((stdout: string) => void) | undefined,
   *   signal?: AbortSignal | undefined,
   * }} runOptions
   */
  async function runScript(
    scriptPath,
    args,
    { tokens, cliResponses = [], env = {}, useFastClock = true, imports, onStdout, signal },
  ) {
    writeFileSync(stateFile, JSON.stringify({ tokens, cliResponses }));
    writeFileSync(logFile, "");
    const beforeReqs = server.requests.length;
    const preloads = imports ?? [...(useFastClock ? [fastClock] : []), httpsRedirect];
    const nodeArgs = [...preloads.flatMap((spec) => ["--import", spec]), scriptPath, ...args];
    const result = await runNode(
      nodeArgs,
      {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        WATCH_PR_CONFIG: configFile,
        WATCH_PR_GH: "",
        WATCH_PR_TEST_API_BASE: server.baseUrl,
        NODE_EXTRA_CA_CERTS: certBundle.certPath,
        GH_TOKEN: "ambient_ignored",
        GITHUB_TOKEN: "ambient_ignored_2",
        ...env,
      },
      { onStdout, signal },
    );
    return {
      code: result.code,
      out: result.stdout,
      err: result.stderr,
      cliCalls: readCliLog(logFile),
      httpsRequests: server.requests.slice(beforeReqs),
    };
  }

  return { dir, configFile, stateFile, logFile, server, runScript };
}

/**
 * Minimal repository + pullRequest GraphQL payload for `watch-pr.mjs` E2E tests.
 * @param {Record<string, unknown>} [pullRequestOverrides]
 * @returns {Record<string, unknown>}
 */
export function pullRequestRepositoryData(pullRequestOverrides = {}) {
  return {
    defaultBranchRef: { target: { oid: "base" } },
    pullRequest: {
      url: "https://github.com/fitchmultz/pi/pull/418",
      state: "OPEN",
      isDraft: false,
      mergedAt: null,
      mergeCommit: null,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      headRefOid: HEAD,
      headRefName: "feature",
      headRepository: { nameWithOwner: "fitchmultz/pi" },
      baseRefName: "main",
      baseRefOid: "base",
      baseRef: { target: { oid: "base" } },
      potentialMergeCommit: { oid: "merge", parents: { nodes: [{ oid: "base" }, { oid: HEAD }] } },
      changedFiles: 2,
      author: { __typename: "User", login: "fitchmultz" },
      mergeQueueEntry: null,
      comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      ...pullRequestOverrides,
    },
  };
}
