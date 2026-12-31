import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { parseJson } from "../test-support/source-files.mjs";
import {
  HEAD,
  OLD,
  check,
  defined,
  object,
  objects,
  open,
  parseObject,
  reviewersPassed,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { Headers, Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

/**
 * @param {Poll} state
 * @param {number} reset
 */
function primaryLimitOnLaterPage(state, reset) {
  const message = "API rate limit exceeded for user ID 1234.";
  return {
    ...state,
    fail: {
      endpoint: "/check-runs?",
      firstPage: { check_runs: state.checkRuns },
      firstHeaders: { "X-Ratelimit-Remaining": "1" },
      status: 403,
      body: { message },
      stderr: `gh: ${message} (HTTP 403)`,
      headers: { "X-Ratelimit-Resource": "core", "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": reset },
    },
  };
}

nodeTest("query failure JSON marks a missing GitHub CLI but not a retryable 502", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "watch-pr-missing-gh-"));
  const secondUrl = "https://github.com/acme/app/pull/197";
  const config = { "*": { gh: join(directory.path, "missing-gh") }, "acme/app": { gh: "gh-work" } };
  const polls = {
    "gh-work": [{ fail: { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } } }],
  };
  for (const mode of [[], ["--once"]]) {
    const args = [...mode, "--json"];
    const single = await watch(polls, { args, config });
    const multi = await watch(polls, { args: [...args, secondUrl], config });
    assert.equal(single.code, 7, single.err);
    assert.equal(multi.code, 7, multi.err);
    const [missing, transient] = objects(parseJson(multi.out));
    assert.ok(missing && transient);
    const standalone = parseObject(single.out);
    for (const fields of [standalone, missing]) {
      assert.equal(fields["kind"], "blocked");
      assert.equal(fields["exitCode"], 7);
      assert.equal(fields["pr"], open().url);
      assert.equal(fields["retryable"], false);
      assert.equal(fields["queryRetry"], undefined);
      assert.equal("head" in fields, false);
      assert.match(String(fields["verdict"]), /^BLOCKED: GitHub query failed: cannot run GitHub CLI/);
    }
    assert.equal(transient["exitCode"], 7);
    assert.equal(transient["pr"], secondUrl);
    assert.equal("retryable" in transient, false);
    assert.deepEqual(transient["queryRetry"], mode.length === 0 ? undefined : { kind: "query", attemptLimit: 5 });
    assert.match(String(transient["verdict"]), /502: Bad Gateway/);
    assert.equal(multi.calls.length, mode.length === 0 ? 5 : 1);
  }
});

nodeTest("query failure snapshots carry only queue membership observed before enrichment failed", async () => {
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", position: 2, headCommit: { oid: "3".repeat(40) } };
  const options = { config: null, args: ["--once", "--json", "--sha", HEAD] };
  const error = { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } };
  for (const fail of [
    { ...error, query: "comments(first:100," },
    { ...error, endpoint: `/commits/${HEAD}/check-runs` },
  ]) {
    const result = await watch(
      [{ pullRequest: open({ mergeQueueEntry: entry }), issueCommentsHasPreviousPage: true, fail }],
      options,
    );
    assert.equal(result.code, 7, result.out + result.err);
    const fields = parseObject(result.out);
    assert.equal(fields["kind"], "blocked");
    assert.equal(fields["exitCode"], 7);
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["state"], "OPEN");
    assert.deepEqual(fields["merge"], {
      mergeQueue: {
        id: entry.id,
        state: entry.state,
        position: entry.position,
        estimatedTimeToMerge: null,
        headCommit: entry.headCommit.oid,
        rollupState: null,
      },
    });
    assert.equal(fields["retryable"], undefined);
  }

  const unqueued = await watch(
    [{ pullRequest: open(), fail: { ...error, endpoint: `/commits/${HEAD}/check-runs` } }],
    options,
  );
  assert.equal(unqueued.code, 7, unqueued.out + unqueued.err);
  const unqueuedFields = parseObject(unqueued.out);
  assert.equal(unqueuedFields["head"], undefined);
  assert.equal(unqueuedFields["state"], undefined);
  assert.equal(unqueuedFields["merge"], undefined);

  const nonRetryable = {
    status: 200,
    stderr: "gh: Forbidden",
    body: { errors: [{ type: "FORBIDDEN", message: "Forbidden" }] },
  };
  const queued = { pullRequest: open({ mergeQueueEntry: entry }), checkRuns: [check("CI", "success")] };
  const forbidden = { issueCommentsHasPreviousPage: true, fail: { ...nonRetryable, query: "comments(first:100," } };
  for (const mode of [["--once"], [], ["--until", "merged"]]) {
    const terminal = { ...options, args: ["--json", "--sha", HEAD, ...mode] };
    const denied = await watch([{ ...queued, ...forbidden }], terminal);
    assert.equal(denied.code, 7, denied.out + denied.err);
    const fields = parseObject(denied.out);
    assert.equal(fields["kind"], "blocked");
    assert.equal(fields["exitCode"], 7);
    assert.equal(fields["retryable"], false);
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["state"], "OPEN");
    assert.equal(object(object(fields["merge"])["mergeQueue"])["id"], entry.id);
  }

  const afterQueue = await watch([queued, { ...forbidden, pullRequest: open({ headRefOid: OLD }) }], {
    ...options,
    args: ["--json", "--sha", HEAD, "--until", "merged"],
  });
  assert.equal(afterQueue.code, 7, afterQueue.out + afterQueue.err);
  assert.equal(afterQueue.sleeps.length, 1);
  const afterQueueFields = parseObject(afterQueue.out);
  assert.equal(afterQueueFields["retryable"], false);
  assert.equal(afterQueueFields["head"], undefined);
  assert.equal(afterQueueFields["state"], undefined);
  assert.equal(afterQueueFields["merge"], undefined);

  const oldTarget = await watch(
    [
      {
        pullRequest: open({ headRefOid: OLD, mergeQueueEntry: entry }),
        issueCommentsHasPreviousPage: true,
        fail: { ...error, query: "comments(first:100," },
      },
    ],
    options,
  );
  assert.equal(oldTarget.code, 7, oldTarget.out + oldTarget.err);
  assert.equal(parseObject(oldTarget.out)["merge"], undefined);

  const selected = await watch(
    [
      {
        pullRequest: open({ mergeQueueEntry: entry }),
        issueCommentsHasPreviousPage: true,
        fail: { ...error, query: "comments(first:100," },
        checkRuns: [check("CI", "success")],
      },
    ],
    { ...options, args: [...options.args, "--check", "CI"] },
  );
  assert.equal(selected.code, 0, selected.out + selected.err);
  assert.equal(parseObject(selected.out)["merge"], undefined);
});

nodeTest("a reset inside the watch timeout resumes before the next ordinary poll", async () => {
  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const reset = Math.floor(Date.now() / 1000) + 2;
  const result = await watch([primaryLimitOnLaterPage(done, reset), done], { args: ["--timeout", "4"] });
  assert.equal(result.code, 0, result.out);
  assert.match(verdict(result)[0], /^READY/);
  const reads = result.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?"));
  assert.equal(reads.length, 2);
  assert.ok(
    defined(reads[0]).at < reset * 1000 && defined(reads[1]).at >= reset * 1000,
    "the retry waited for the reset",
  );
});

nodeTest("a REST primary rate limit on a later page waits without spending query retries", async () => {
  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  /** @param {number} reset */
  const limited = (reset) => primaryLimitOnLaterPage(done, reset);
  const reset = Math.floor(Date.now() / 1000) + 60;
  const timed = await watch([limited(reset)], { args: ["--timeout", "0.6", "--interval", "0.05"] });
  assert.equal(timed.code, 5);
  assert.match(verdict(timed)[0], /^BLOCKED: timed out after 0.6 s; GitHub primary rate limit/);
  assert.ok(timed.out.includes(new Date(reset * 1000).toISOString()));
  assert.equal(timed.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 1);

  const once = await watch([limited(reset)]);
  assert.equal(once.code, 7);
  assert.match(once.lines[0], /^BLOCKED: GitHub query failed: GitHub primary rate limit/);
  assert.equal(once.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 1);
  const json = await watch([limited(reset)], { args: ["--once", "--json"] });
  assert.equal(json.code, 7);
  assert.equal("retryable" in parseObject(json.out), false);
  assert.deepEqual(parseObject(json.out)["queryRetry"], { kind: "primary", notBeforeMs: reset * 1000 });

  const expired = limited(Math.floor(Date.now() / 1000) - 1);
  const stale = await watch([expired, done], { args: ["--timeout", "0.6"] });
  assert.equal(stale.code, 5);
  assert.equal(stale.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 1);

  const recovered = await watch([...Array.from({ length: 5 }, () => expired), done], {
    args: ["--timeout", "0", "--interval", "0.05"],
  });
  assert.equal(recovered.code, 0);
  assert.match(verdict(recovered)[0], /^READY/);
  assert.doesNotMatch(recovered.out, /retry \d\/5/);
  assert.equal(recovered.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 6);
});

nodeTest("GraphQL rate reports use their own reset or Retry-After, not a failed CI verdict", async () => {
  const deadline = Math.floor(Date.now() / 1000) + 90;
  /** @type {readonly [string, string, Headers][]} */
  const limits = [
    ["primary", "API rate limit exceeded", { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": deadline }],
    [
      "secondary",
      "You have exceeded a secondary rate limit.",
      {
        "Retry-After": "30",
        "X-Ratelimit-Remaining": "43",
        "X-Ratelimit-Reset": deadline,
      },
    ],
  ];
  for (const [kind, message, headers] of limits) {
    const result = await watch([], {
      args: ["--timeout", "0.3", "--interval", "0.05"],
      fail: { status: 200, headers, stderr: `gh: ${message}`, body: { errors: [{ type: "RATE_LIMITED", message }] } },
    });
    assert.equal(result.code, 5);
    assert.match(verdict(result)[0], new RegExp(`^BLOCKED: timed out after 0.3 s; GitHub ${kind} rate limit`));
    assert.equal(result.calls.length, 1);
    if (kind === "secondary") {
      assert.ok(!result.out.includes(new Date(deadline * 1000).toISOString()));
    }
  }

  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const message = "You have exceeded a secondary rate limit.";
  const restricted = {
    fail: {
      endpoint: "graphql",
      status: 200,
      headers: { "Retry-After": "1" },
      stderr: `gh: ${message}`,
      body: { errors: [{ type: "RATE_LIMITED", message }] },
    },
  };
  const lower = Date.now();
  const once = await watch([restricted], { args: ["--once", "--json"] });
  assert.equal(once.code, 7);
  const retry = object(parseObject(once.out)["queryRetry"]);
  assert.equal(retry["kind"], "secondary");
  assert.equal(retry["attemptLimit"], 5);
  const notBefore = retry["notBeforeMs"];
  assert.ok(typeof notBefore === "number" && notBefore >= lower + 1000);
  const resumed = await watch([restricted, done], { args: ["--timeout", "4"] });
  assert.equal(resumed.code, 0, resumed.out);
  const reads = resumed.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
  assert.equal(reads.length, 2);
  assert.ok(defined(reads[1]).at - defined(reads[0]).at >= 1000, "the retry waited for Retry-After");

  const forbidden = await watch([], {
    args: ["--interval", "0.05"],
    fail: {
      status: 403,
      headers: { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": deadline },
      stderr: "gh: Resource not accessible by personal access token (HTTP 403)",
      body: { message: "Resource not accessible by personal access token" },
    },
  });
  assert.equal(forbidden.code, 7);
  assert.match(verdict(forbidden)[0], /Resource not accessible by personal access token/);
  assert.doesNotMatch(forbidden.out, /GitHub (primary|secondary) rate limit/);
});

nodeTest("GraphQL error details, GH_HOST failures, and READY-confirmation backoff resets", async () => {
  /** @type {readonly [string, string, RegExp, RegExp | undefined][]} */
  const detailCases = [
    [
      "",
      "Could not resolve to a node with the global id of 'PRRT_missing'",
      /Could not resolve to a node with the global id of 'PRRT_missing'/,
      undefined,
    ],
    [
      "gh: HTTP 200 with GraphQL errors",
      "Could not resolve to a node with the global id of 'PRRT_mixed'",
      /gh: HTTP 200 with GraphQL errors \(Could not resolve to a node with the global id of 'PRRT_mixed'\)/,
      undefined,
    ],
    [
      "gh: Could not resolve to a node with the global id of 'PRRT_same'",
      "Could not resolve to a node with the global id of 'PRRT_same'",
      /Could not resolve to a node with the global id of 'PRRT_same'/,
      /\(Could not resolve/,
    ],
  ];
  for (const [stderr, message, expected, forbiddenPattern] of detailCases) {
    const result = await watch([{ pullRequest: open() }], {
      args: ["--interval", "0.05"],
      fail: {
        stderr,
        status: 200,
        body: { data: { repository: null }, errors: [{ type: "NOT_FOUND", message }] },
      },
    });
    assert.equal(result.code, 7, result.out);
    assert.match(verdict(result)[0], expected);
    if (forbiddenPattern !== undefined) {
      assert.doesNotMatch(verdict(result)[0], forbiddenPattern);
    }
  }

  const hostFailed = await watch([{ pullRequest: open() }], {
    args: ["--once"],
    env: { GH_HOST: "github.example.com" },
    fail: { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } },
  });
  assert.equal(hostFailed.code, 7, hostFailed.out);
  assert.ok(verdict(hostFailed).includes("pr: https://github.example.com/fitchmultz/pi/pull/418"), hostFailed.out);

  const ready = { pullRequest: open(), checkRuns: reviewersPassed() };
  const moving = { ...ready, confirmHead: OLD };
  const failed = { fail: { stderr: "gh: HTTP 502: Bad Gateway" } };
  const resetBackoff = await watch([failed, moving, failed, ready], {
    args: ["--interval", "0.05", "--timeout", "120"],
  });
  assert.equal(resetBackoff.code, 0, resetBackoff.out);
  assert.deepEqual(
    resetBackoff.lines.filter((line) => /retry \d\/5/.test(line)).map((line) => line.replace(/^\S+ /, "")),
    [
      "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
      "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    ],
  );
});
