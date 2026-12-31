import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { importWatchPr, runWithHarness } from "../test-support/watch-pr-harness.mjs";
import {
  HEAD,
  OLD,
  check,
  defined,
  objects,
  open,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

const { watchPullRequests } = await importWatchPr(() => import("../skills/watch-pr/scripts/watch-pr-multi.mjs"));

/** @param {{ calls: readonly import("../test-support/watch-pr-verdict-fixtures.mjs").CliCall[] }} result */
function prReads(result) {
  return result.calls.flatMap(({ argv, at }) => {
    const query = argv.find((value) => value.startsWith("query="));
    const number = argv.find((value) => value.startsWith("number="))?.slice("number=".length);
    return query?.includes("mergeCommit") === true ? [{ number, at }] : [];
  });
}

nodeTest("multi-PR --once applies the same requested SHA in text and JSON snapshots", async () => {
  const older = open({ headRefOid: OLD });
  const merged = open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" });
  const polls = [{ pullRequest: older }, { pullRequest: merged }];
  const args = ["419", "--once", "--sha", HEAD.slice(0, 7).toUpperCase()];
  const text = await watch(polls, { config: null, args });
  assert.equal(text.code, 5, text.err + text.out);
  assert.match(text.out, /pull\/418 +BLOCKED:.*\nhttps:\/\/github\.com\/fitchmultz\/pi\/pull\/419 +MERGED/);
  const json = await watch(polls, { config: null, args: [...args, "--json"] });
  assert.equal(json.code, 5, json.err + json.out);
  const [waiting, settled] = objects(JSON.parse(json.out));
  assert.equal(defined(waiting)["pr"], older.url);
  assert.equal(defined(waiting)["expectedHead"], HEAD.slice(0, 7));
  assert.equal(defined(waiting)["head"], OLD);
  assert.equal(defined(settled)["pr"], merged.url);
  assert.equal(defined(settled)["verdict"], "MERGED");
});

nodeTest("the multi-PR barrier keeps each settled result and waits for all remaining targets", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const pending = { ...ready, checkRuns: [check("CI", null)] };
  const closed = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "CLOSED" }) };
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/420", state: "MERGED" }) };
  const result = await watch([pending, closed, merged, ready], { config: null, args: ["419", "420"] });
  assert.equal(result.code, 6, result.out);
  assert.deepEqual(
    prReads(result).map(({ number }) => number),
    ["418", "419", "420", "418"],
  );
  assert.deepEqual(result.sleeps, [15_000]);
  assert.deepEqual(verdict(result), [
    "https://github.com/fitchmultz/pi/pull/418  READY (abe04d4)",
    "https://github.com/fitchmultz/pi/pull/419  BLOCKED: pull request is closed without a merge (abe04d4)",
    "https://github.com/fitchmultz/pi/pull/420  MERGED (abe04d4)",
    "2/3 pull requests passed (exit 6)",
  ]);
});

nodeTest("a slow same-host CLI read does not consume another PR's real one-second deadline", async () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "watch-pr-barrier-"));
  const temp = workspace.path;
  const cli = join(temp, "gh");
  writeFileSync(
    cli,
    `#!${process.execPath}
const { setTimeout } = require("node:timers/promises");
async function main() {
  if (process.argv[2] === "auth") {
    process.exitCode = 1;
    return;
  }
  if (process.argv.includes("number=418")) {
    await setTimeout(1150);
    console.error("gh: Bad Gateway (HTTP 502)");
    process.exitCode = 1;
    return;
  }
  if (!process.argv.includes("number=419")) throw new Error("unexpected query");
  const pullRequest = ${JSON.stringify(open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }))};
  console.log("HTTP/2.0 200 OK\\n\\n" + JSON.stringify({ data: { repository: { pullRequest } } }));
}
void main();
`,
    { mode: 0o755 },
  );
  const config = join(temp, "watch-pr.json");
  writeFileSync(config, JSON.stringify({ "*": { gh: cli } }));
  const script = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
  const run = promisify(execFile);
  const opts = { env: { ...process.env, WATCH_PR_CONFIG: config, GH_HOST: "GITHUB.COM" }, timeout: 5000 };
  const args = ["--repo", "fitchmultz/pi", "--timeout", "1"];
  await assert.rejects(run(process.execPath, [script, "418", "419", ...args], opts), {
    code: 5,
    stdout: /pull\/418 +BLOCKED: timed out after 1 s.*\nhttps:\/\/github\.com\/fitchmultz\/pi\/pull\/419 +MERGED/,
  });
});

nodeTest("a same-host PR reaches its deadline while its sibling's poll remains in flight", async () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "watch-pr-groups-"));
  /** @type {string[]} */
  const events = [];
  /** @type {PromiseWithResolvers<void>} */
  const independentTimeout = Promise.withResolvers();
  /** @type {import("../skills/watch-pr/scripts/watch-pr-multi.mjs").SharedWatchClient[]} */
  const clients = [];
  const prs = [
    { owner: "acme", repo: "app", number: 1 },
    { owner: "acme", repo: "app", number: 2, host: "github.com" },
    { owner: "acme", repo: "app", number: 3, host: "github.example.test" },
  ];
  const options = {
    prs,
    timeout: null,
    interval: undefined,
    sha: undefined,
    requiredChecksOnly: false,
    selectedChecks: [],
    until: /** @type {const} */ ("ready"),
    once: false,
    json: false,
  };
  const result = await runWithHarness(() =>
    watchPullRequests(
      options,
      { WATCH_PR_CONFIG: join(workspace.path, "watch-pr.json"), GH_HOST: "GITHUB.COM" },
      ({ owner, repo, host, number }, _options, { shared }) => {
        clients.push(shared);
        const pr = `https://${host ?? "github.com"}/${owner}/${repo}/pull/${String(number)}`;
        return {
          shared,
          deadline: number === 2 ? 1 : Infinity,
          async poll() {
            events.push(`poll ${String(number)}`);
            if (number === 1) {
              // The real-time fallback ensures a broken serial barrier fails without hanging.
              const controller = new AbortController();
              try {
                await Promise.race([independentTimeout.promise, delay(100, undefined, { signal: controller.signal })]);
              } finally {
                controller.abort();
              }
              events.push("finish 1");
            }
            return number === 2
              ? { done: false, wake: 30 }
              : { done: true, result: { fields: { pr, exitCode: 0, verdict: "READY" }, text: "" } };
          },
          onTimeout() {
            events.push(`timeout ${String(number)}`);
            independentTimeout.resolve();
            return { fields: { pr, exitCode: 5, verdict: "BLOCKED: timed out" }, text: "" };
          },
        };
      },
    ),
  );
  assert.equal(clients[0], clients[1]);
  assert.notEqual(clients[0], clients[2]);
  assert.deepEqual(events, ["poll 1", "poll 2", "poll 3", "timeout 2", "finish 1"]);
  assert.equal(result.code, 5);
  assert.deepEqual(result.sleeps, [1000]);
  assert.match(result.stdout, /pull\/1 +READY\n.*pull\/2 +BLOCKED: timed out\n.*pull\/3 +READY/);
});

nodeTest("the barrier honors a reviewer deadline without polling a different PR early", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const review = "Review bot";
  const config = { "fitchmultz/pi": { reviewers: [{ name: review, check: review, timeoutSeconds: 12 }] } };
  const stillReviewing = { ...ready, checkRuns: [...ready.checkRuns, check(review, null)] };
  const other = open({ url: "https://github.com/acme/app/pull/419" });
  const result = await watch(
    [
      stillReviewing,
      { pullRequest: other, checkRuns: stillReviewing.checkRuns },
      stillReviewing,
      { pullRequest: { ...other, state: "MERGED" } },
    ],
    {
      config,
      args: [defined(other.url)],
    },
  );
  assert.equal(result.code, 9, result.out);
  assert.deepEqual(
    prReads(result).map(({ number }) => number),
    ["418", "419", "418", "419"],
  );
  assert.deepEqual(result.sleeps, [12_000, 3000]);
});

nodeTest("multi-PR timeout preserves a settled result and shared rate limits defer sibling reads", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const pending = { ...ready, checkRuns: [check("CI", null)] };
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }) };
  const timeout = await watch(
    [{ pullRequest: open({ state: "MERGED" }) }, { ...pending, pullRequest: open({ url: merged.pullRequest.url }) }],
    {
      config: null,
      args: ["419", "--timeout", "5"],
    },
  );
  assert.equal(timeout.code, 5, timeout.out);
  assert.match(timeout.out, /419  BLOCKED: timed out after 5 s/);
  assert.deepEqual(
    prReads(timeout).map(({ number }) => number),
    ["418", "419"],
  );
  assert.deepEqual(timeout.sleeps, [5000]);

  const limited = { pullRequest: ready.pullRequest, fail: secondaryLimit("40") };
  const other = open({ url: "https://github.com/acme/app/pull/420", state: "CLOSED" });
  const recovered = await watch(
    {
      "gh-personal": [
        limited,
        { ...pending, pullRequest: open({ url: merged.pullRequest.url }) },
        { pullRequest: open({ state: "MERGED" }) },
        merged,
      ],
      "gh-work": [{ pullRequest: other }],
    },
    {
      config: { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } },
      args: ["419", defined(other.url), "--timeout", "100"],
    },
  );
  assert.equal(recovered.code, 6, recovered.out);
  const calls = prReads(recovered);
  assert.deepEqual(
    calls.map(({ number }) => number),
    ["418", "419", "420", "418", "419"],
  );
  assert.equal(defined(calls[1]).at, defined(calls[0]).at);
  assert.equal(defined(calls[2]).at, defined(calls[0]).at);
  assert.equal(defined(calls[3]).at - defined(calls[0]).at, 40_000);
  assert.equal(defined(calls[4]).at - defined(calls[0]).at, 40_000);
  assert.equal(
    recovered.calls.filter(({ program, at }) => program === "gh-personal" && at < defined(calls[3]).at).length,
    2,
    "only the two initial reads were sent before Retry-After expired",
  );
  assert.deepEqual(recovered.sleeps, [40_000]);
});

/** @param {string} seconds */
function secondaryLimit(seconds) {
  return {
    query: "mergeCommit",
    status: 403,
    headers: { "Retry-After": seconds },
    stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)",
    body: { message: "You have exceeded a secondary rate limit." },
  };
}

nodeTest(
  "a successful poll after cooldown resets the shared backoff even when the rate-limited PR times out",
  async () => {
    const other = open({ url: "https://github.com/acme/app/pull/419" });
    const pending = { pullRequest: other, checkRuns: [check("CI", null)] };
    const merged = { pullRequest: { ...other, state: "MERGED" } };
    const result = await watch(
      [
        { pullRequest: open(), fail: secondaryLimit("40") },
        pending,
        pending,
        { ...merged, fail: secondaryLimit("1") },
        merged,
      ],
      {
        config: { "*": { timeoutSeconds: 60 }, "fitchmultz/pi": { timeoutSeconds: 5 } },
        args: [defined(other.url)],
      },
    );
    assert.equal(result.code, 5, result.out);
    assert.match(result.out, /1\/2 pull requests passed/);
    assert.deepEqual(result.sleeps, [5000, 35_000, 15_000, 1000]);
  },
);

nodeTest("an already in-flight success cannot reset a newer shared rate limit", async () => {
  const firstMerged = { pullRequest: open({ state: "MERGED" }) };
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }) };
  const result = await watch(
    [
      { ...firstMerged, fail: secondaryLimit("40") },
      merged,
      { ...firstMerged, fail: secondaryLimit("1") },
      firstMerged,
    ],
    { config: null, args: ["419", "--timeout", "125"] },
  );
  assert.equal(result.code, 0, result.err + result.out);
  assert.deepEqual(result.sleeps, [40_000, 80_000]);
  assert.deepEqual(
    prReads(result).map(({ number }) => number),
    ["418", "419", "418", "418"],
  );
});

nodeTest("the next secondary backoff uses the longest secondary Retry-After regardless of response order", async () => {
  const firstMerged = { pullRequest: open({ state: "MERGED" }) };
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }) };
  const short = secondaryLimit("10");
  const long = secondaryLimit("40");
  const primary = {
    ...long,
    headers: {
      ...long.headers,
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1",
    },
    stderr: "gh: API rate limit exceeded. (HTTP 403)",
    body: { message: "API rate limit exceeded." },
  };
  for (const [first, second, nextWait] of /** @type {const} */ ([
    [short, long, 80_000],
    [long, short, 80_000],
    [primary, short, 20_000],
    [short, primary, 20_000],
  ])) {
    const result = await watch(
      [
        { ...firstMerged, fail: first },
        { ...merged, fail: second },
        { ...firstMerged, fail: secondaryLimit("1") },
        merged,
        firstMerged,
      ],
      { config: null, args: ["419", "--timeout", "125"] },
    );
    assert.equal(result.code, 0, result.err + result.out);
    assert.deepEqual(result.sleeps, [40_000, nextWait]);
  }
});
