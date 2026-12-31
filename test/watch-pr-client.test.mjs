import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QueryError, createGhClient, sanitizedEnv } from "../skills/watch-pr/scripts/gh-client.mjs";
import { createGitHub } from "../skills/watch-pr/scripts/github.mjs";
import { normalizeIssueComment } from "../skills/watch-pr/scripts/threads.mjs";
import { isRecord, parseJson } from "../test-support/source-files.mjs";

/**
 * @typedef {import("../skills/watch-pr/scripts/gh-client.mjs").GhClient} GhClient
 */

/**
 * @param {unknown} value
 * @returns {value is unknown[]}
 */
function isUnknownArray(value) {
  return Array.isArray(value);
}

/**
 * @param {string} line
 * @returns {string[]}
 */
function parseJsonStringArray(line) {
  const parsed = parseJson(line);
  if (!isUnknownArray(parsed)) {
    assert.fail(`expected JSON array, got ${typeof parsed}`);
  }
  /** @type {string[]} */
  const items = [];
  for (const item of parsed) {
    if (typeof item !== "string") {
      assert.fail(`expected string array entry, got ${typeof item}`);
    }
    items.push(item);
  }
  return items;
}

/**
 * @param {readonly string[]} argv
 * @returns {string | null}
 */
function headerArg(argv) {
  const idx = argv.indexOf("-H");
  return idx === -1 ? null : (argv[idx + 1] ?? null);
}

/**
 * Creates a fake `gh` CLI that exits 1 on `auth token` (forcing the CLI fallback path)
 * and replays queued HTTP responses while recording invoked arguments.
 * @param {readonly Record<string, unknown>[]} responses
 */
function createQueuedCliClient(responses) {
  const temp = mkdtempDisposableSync(join(tmpdir(), "gh-client-etag-"));
  const queueFile = join(temp.path, "responses.json");
  const logFile = join(temp.path, "calls.ndjson");
  const fakeGh = join(temp.path, "gh-fake");
  writeFileSync(queueFile, JSON.stringify(responses));
  writeFileSync(logFile, "");
  writeFileSync(
    fakeGh,
    `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (argv[0] === "auth" && argv[1] === "token") process.exit(1);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + "\\n");
const queue = JSON.parse(readFileSync(${JSON.stringify(queueFile)}, "utf8"));
const next = queue.shift();
writeFileSync(${JSON.stringify(queueFile)}, JSON.stringify(queue));
if (!next) throw new Error("No queued fake-gh response for " + JSON.stringify(argv));
for (const page of next.pages ?? []) {
  process.stdout.write("HTTP/2.0 " + page.status + " " + (page.status === 200 ? "OK" : page.status === 304 ? "Not Modified" : "Error") + "\\r\\n");
  for (const [k, v] of Object.entries(page.headers ?? {})) {
    process.stdout.write(k + ": " + v + "\\r\\n");
  }
  process.stdout.write("\\r\\n");
  if (page.body !== undefined) process.stdout.write(JSON.stringify(page.body) + "\\n");
}
if (next.stderr) process.stderr.write(next.stderr);
process.exit(next.code ?? 0);
`,
    { mode: 0o755 },
  );
  const client = createGhClient(fakeGh);
  const readHeaders = () =>
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => headerArg(parseJsonStringArray(line)));
  return {
    client,
    readHeaders,
    [Symbol.dispose]() {
      client.close();
      temp.remove();
    },
  };
}

await test("sanitizedEnv strips GH_TOKEN and GITHUB_TOKEN while preserving enterprise tokens and setting NO_COLOR", () => {
  const clean = sanitizedEnv({
    PATH: "/usr/bin",
    GH_TOKEN: "a",
    GITHUB_TOKEN: "b",
    GH_ENTERPRISE_TOKEN: "c",
    GITHUB_ENTERPRISE_TOKEN: "d",
    KEEP: "yes",
  });
  assert.equal("GH_TOKEN" in clean, false);
  assert.equal("GITHUB_TOKEN" in clean, false);
  assert.equal(clean["GH_ENTERPRISE_TOKEN"], "c");
  assert.equal(clean["GITHUB_ENTERPRISE_TOKEN"], "d");
  assert.equal(clean["NO_COLOR"], "1");
  assert.equal(clean["KEEP"], "yes");
});

await test("gh-client terminates a hung CLI and marks only reads retryable", async (t) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "timed-gh-"));
  const executable = join(dir.path, "gh");
  const calls = join(dir.path, "calls.tsv");
  writeFileSync(executable, '#!/bin/sh\nprintf \'%s\\t%s\\n\' "$1" "$2" >> "$WATCH_PR_TEST_CALLS"\nexec sleep 5\n', {
    mode: 0o755,
  });
  const client = createGhClient(executable, {
    cliTimeoutMs: 400,
    env: { ...process.env, GH_HOST: "github.example", WATCH_PR_TEST_CALLS: calls },
  });
  t.after(() => client.close());

  await assert.rejects(client.rest("repos/acme/app"), { message: /timed out after 400 ms/, retryable: true });
  await assert.rejects(client.graphql("mutation { resolveReviewThread }"), {
    message: /timed out after 400 ms/,
    retryable: false,
  });
  await assert.rejects(client.json(["api", "graphql", "--input", "-"], { input: "{}", allowAuthRetry: false }), {
    message: /timed out after 400 ms/,
    retryable: false,
  });
  assert.deepEqual(
    readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t")),
    [
      ["api", "repos/acme/app"],
      ["api", "graphql"],
      ["api", "graphql"],
    ],
  );
});

await test("gh-client does not retry a mutation with an empty CLI response", async (t) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "empty-gh-"));
  const executable = join(dir.path, "gh");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const client = createGhClient(executable, { env: { ...process.env, GH_HOST: "github.example" } });
  t.after(() => client.close());

  await assert.rejects(client.graphql("mutation { resolveReviewThread }"), {
    message: /did not return JSON/,
    retryable: false,
  });
});

await test("Depot subprocesses enforce the request timeout", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "timed-depot-"));
  writeFileSync(join(dir.path, "depot"), "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
  const depot = new URL("../skills/watch-pr/scripts/depot.mjs", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    import { depotJson, DepotError } from ${JSON.stringify(depot)};
    await assert.rejects(depotJson("example", ["hang"], { timeoutMs: 400 }),
      (error) => error instanceof DepotError && /timed out after 400 ms/.test(error.message));
  `,
    ],
    { env: { ...process.env, PATH: `${dir.path}:${process.env["PATH"] ?? ""}` }, encoding: "utf8", timeout: 5000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

await test("gh-client CLI fallback revalidates single-page REST ETags, rotates on 304, and isolates caller mutations", async () => {
  const runsPath = "repos/workos/alto/commits/abc/check-runs?per_page=100";
  using queued = createQueuedCliClient([
    {
      pages: [
        {
          status: 200,
          headers: { Etag: 'W/"v1"' },
          body: { total_count: 1, check_runs: [{ id: 1, status: "in_progress" }] },
        },
      ],
    },
    {
      code: 1,
      stderr: "unexpected end of JSON input\n",
      pages: [{ status: 304, headers: { Etag: '"v1-canonical"' } }],
    },
    { code: 0, stderr: "unexpected end of JSON input\n", pages: [{ status: 304, headers: {} }] },
    {
      pages: [
        {
          status: 200,
          headers: { Etag: 'W/"v2"' },
          body: { total_count: 1, check_runs: [{ id: 1, status: "completed" }] },
        },
      ],
    },
    { code: 1, stderr: "unexpected end of JSON input\n", pages: [{ status: 304, headers: { Etag: 'W/"v2"' } }] },
  ]);

  const first = await queued.client.rest(runsPath);
  assert.deepEqual(first, [{ total_count: 1, check_runs: [{ id: 1, status: "in_progress" }] }]);
  if (!isUnknownArray(first) || !isRecord(first[0]) || !isUnknownArray(first[0]["check_runs"])) {
    assert.fail("expected paginated check_runs array");
  }
  first[0]["check_runs"].push({ id: 999, status: "mutated" });

  assert.deepEqual(await queued.client.rest(runsPath), [
    { total_count: 1, check_runs: [{ id: 1, status: "in_progress" }] },
  ]);
  assert.deepEqual(await queued.client.rest(runsPath), [
    { total_count: 1, check_runs: [{ id: 1, status: "in_progress" }] },
  ]);
  assert.deepEqual(await queued.client.rest(runsPath), [
    { total_count: 1, check_runs: [{ id: 1, status: "completed" }] },
  ]);
  assert.deepEqual(await queued.client.rest(runsPath), [
    { total_count: 1, check_runs: [{ id: 1, status: "completed" }] },
  ]);
  assert.deepEqual(queued.readHeaders(), [
    null,
    'If-None-Match: W/"v1"',
    'If-None-Match: "v1-canonical"',
    'If-None-Match: "v1-canonical"',
    'If-None-Match: W/"v2"',
  ]);
});

await test("gh-client CLI fallback preserves a single-object ETag across a 403 primary rate limit", async () => {
  const runPath = "repos/workos/tars/actions/runs/42";
  using queued = createQueuedCliClient([
    { pages: [{ status: 200, headers: { Etag: 'W/"run-1"' }, body: { id: 42, status: "in_progress" } }] },
    {
      code: 1,
      stderr: "gh: API rate limit exceeded\n",
      pages: [
        {
          status: 403,
          headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1800000000" },
          body: { message: "API rate limit exceeded" },
        },
      ],
    },
    { code: 1, stderr: "unexpected end of JSON input\n", pages: [{ status: 304, headers: { Etag: 'W/"run-1"' } }] },
  ]);

  assert.deepEqual(await queued.client.rest(runPath, { paginate: false }), { id: 42, status: "in_progress" });
  await assert.rejects(
    () => queued.client.rest(runPath, { paginate: false }),
    (error) => error instanceof QueryError && error.rateLimit?.kind === "primary",
  );
  assert.deepEqual(await queued.client.rest(runPath, { paginate: false }), { id: 42, status: "in_progress" });
  assert.deepEqual(queued.readHeaders(), [null, 'If-None-Match: W/"run-1"', 'If-None-Match: W/"run-1"']);
});

await test("gh-client CLI fallback skips ETag caching for full-capacity bare arrays and multi-page REST responses", async () => {
  const commentsPath = "repos/workos/alto/issues/1/comments?per_page=2";
  using queued = createQueuedCliClient([
    { pages: [{ status: 200, headers: { Etag: '"c1"' }, body: [{ id: 1 }] }] },
    { pages: [{ status: 200, headers: { Etag: '"c2-full"' }, body: [{ id: 1 }, { id: 2 }] }] },
    {
      pages: [
        {
          status: 200,
          headers: { Etag: '"c2-full"', Link: '<https://api.github.com/next>; rel="next"' },
          body: [{ id: 1 }, { id: 2 }],
        },
        { status: 200, headers: { Etag: '"c3"' }, body: [{ id: 3 }] },
      ],
    },
    { pages: [{ status: 200, headers: { Etag: '"c1-again"' }, body: [{ id: 1 }] }] },
  ]);

  assert.deepEqual(await queued.client.rest(commentsPath), [[{ id: 1 }]]);
  assert.deepEqual(await queued.client.rest(commentsPath), [[{ id: 1 }, { id: 2 }]]);
  assert.deepEqual(await queued.client.rest(commentsPath), [[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  assert.deepEqual(await queued.client.rest(commentsPath), [[{ id: 1 }]]);
  assert.deepEqual(queued.readHeaders(), [null, 'If-None-Match: "c1"', null, null]);
});

await test("reviewTexts reuses GraphQL issue comments without fetching the REST issues comments endpoint", async () => {
  /** @type {string[]} */
  const requests = [];
  const review = {
    user: { login: "reviewer[bot]" },
    body: "review body",
    submitted_at: "2026-01-02T00:00:00Z",
    commit_id: "abc123",
    html_url: "https://example.test/review/1",
  };
  /** @type {GhClient} */
  const client = {
    executable: "gh-fake",
    async run() {
      throw new Error("unexpected run call");
    },
    async json() {
      throw new Error("unexpected json call");
    },
    async rest(path) {
      requests.push(path);
      if (path === "repos/acme/app/pulls/7/reviews?per_page=100") {
        return [[review]];
      }
      throw new Error(`unexpected REST read: ${path}`);
    },
    async text() {
      throw new Error("unexpected text call");
    },
    async graphql() {
      throw new Error("unexpected graphql call");
    },
    close() {},
  };
  const github = createGitHub(client);
  const pr = { owner: "acme", repo: "app", number: 7 };
  const facts = {
    issueComments: [
      normalizeIssueComment(
        {
          id: "IC_1",
          fullDatabaseId: "101",
          author: { __typename: "User", login: "alice" },
          body: "first",
          url: "https://github.com/acme/app/pull/7#issuecomment-101",
          createdAt: "2026-01-01T00:00:00Z",
          lastEditedAt: "2026-01-01T01:00:00Z",
          isMinimized: false,
        },
        "abc123",
      ),
      normalizeIssueComment(
        {
          id: "IC_2",
          fullDatabaseId: "102",
          author: { __typename: "Bot", login: "bot[bot]" },
          body: "second",
          url: "https://github.com/acme/app/pull/7#issuecomment-102",
          createdAt: "2026-01-03T00:00:00Z",
          lastEditedAt: null,
          isMinimized: false,
        },
        "abc123",
      ),
    ],
  };

  const texts = await github.reviewTexts(pr, facts);
  assert.deepEqual(requests, ["repos/acme/app/pulls/7/reviews?per_page=100"]);
  assert.deepEqual(texts, [
    {
      author: "bot",
      body: "second",
      at: "2026-01-03T00:00:00Z",
      commit: null,
      link: "https://github.com/acme/app/pull/7#issuecomment-102",
    },
    {
      author: "reviewer",
      body: "review body",
      at: "2026-01-02T00:00:00Z",
      commit: "abc123",
      link: "https://example.test/review/1",
    },
    {
      author: "alice",
      body: "first",
      at: "2026-01-01T01:00:00Z",
      commit: null,
      link: "https://github.com/acme/app/pull/7#issuecomment-101",
    },
  ]);
});
