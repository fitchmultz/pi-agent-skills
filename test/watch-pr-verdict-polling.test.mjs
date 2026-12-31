import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  CURSOR,
  DURABLE,
  HEAD,
  OLD,
  check,
  ciJobs,
  defined,
  object,
  objects,
  open,
  parseObject,
  reviewersPassed,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { CliCall, Headers, Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

nodeTest("--once reports each PR through its own GitHub CLI and returns the highest blocking code", async () => {
  const first = { pullRequest: open(), checkRuns: [...reviewersPassed(), ...ciJobs("failure")] };
  const secondUrl = "https://github.com/acme/app/pull/197";
  const second = { pullRequest: open({ url: secondUrl, state: "MERGED", mergedAt: "2026-12-03T18:00:00Z" }) };
  const thirdUrl = "https://github.com/acme/app/pull/198";
  const third = { pullRequest: open({ url: thirdUrl, state: "CLOSED" }) };
  const targets = ["--once", secondUrl, thirdUrl];
  const polls = { "gh-personal": [first], "gh-work": [second, third] };
  const text = await watch(polls, { args: targets, subprocess: true });
  assert.equal(text.code, 6);
  assert.deepEqual(text.gh.toSorted(), ["gh-personal", "gh-work"]);
  assert.equal(text.lines.length, 3);
  assert.match(text.lines[0], /\/pull\/418 +BLOCKED: 1 check failed/);
  assert.match(defined(text.lines[1]), /\/pull\/197 +MERGED/);
  const json = await watch(polls, { args: [...targets, "--json"] });
  assert.equal(json.code, text.code, json.err);
  const [failed, merged, closed] = objects(JSON.parse(json.out));
  assert.ok(failed && merged && closed);
  assert.equal(failed["head"], HEAD);
  assert.equal(defined(objects(object(failed["checks"])["failed"])[0])["name"], "macos-restart-background");
  assert.equal(defined(objects(failed["reviewers"])[0])["name"], DURABLE);
  assert.equal(object(failed["merge"])["mergeState"], "CLEAN");
  assert.equal(merged["mergedAt"], second.pullRequest.mergedAt);
  assert.equal(closed["exitCode"], 6);
  const single = await watch([first], { args: ["--once", "--json"] });
  assert.equal(parseObject(single.out)["verdict"], (await watch([first])).lines[0]);
  const bothMerged = await watch(
    { "gh-personal": [{ pullRequest: open({ state: "MERGED" }) }], "gh-work": [second] },
    { args: ["--once", secondUrl] },
  );
  assert.equal(bothMerged.code, 0, bothMerged.err);
  assert.equal((await watch([], { args: [secondUrl, "--sha", HEAD] })).code, 64);
  const adaptive = await watch(polls, { args: [secondUrl, thirdUrl, "--json"] });
  assert.equal(adaptive.code, json.code, adaptive.err);
  assert.equal(adaptive.out, json.out);
});

nodeTest("query failure JSON marks a missing GitHub CLI but not a retryable 502", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "watch-pr-missing-gh-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const secondUrl = "https://github.com/acme/app/pull/197";
  const config = { "*": { gh: join(directory, "missing-gh") }, "acme/app": { gh: "gh-work" } };
  const polls = {
    "gh-work": [{ fail: { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } } }],
  };
  for (const mode of [[], ["--once"]]) {
    const args = [...mode, "--json"];
    const single = await watch(polls, { args, config });
    const multi = await watch(polls, { args: [...args, secondUrl], config });
    assert.equal(single.code, 7, single.err);
    assert.equal(multi.code, 7, multi.err);
    const [missing, transient] = objects(JSON.parse(multi.out));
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

nodeTest("CLI query failure snapshots carry only queue membership observed before enrichment failed", async () => {
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", position: 2, headCommit: { oid: "3".repeat(40) } };
  const options = { config: null, subprocess: true, args: ["--once", "--json", "--sha", HEAD] };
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

nodeTest("watch-pr takes the repo timeout by default and lets --timeout override it, including zero", async () => {
  const pending = { pullRequest: open(), checkRuns: [check("CI", null)] };
  const complete = { ...pending, checkRuns: [check("CI", "success")] };
  const config = {
    "*": { timeoutSeconds: 75 },
    fitchmultz: { timeoutSeconds: 60 },
    "fitchmultz/pi": { timeoutSeconds: 40 },
  };
  const scoped = await watch([pending], { config, args: ["--interval", "60"] });
  assert.equal(scoped.code, 5, scoped.out);
  assert.match(verdict(scoped)[0], /timed out after 40 s/);
  const explicit = await watch([pending], { config, args: ["--timeout", "20"] });
  assert.equal(explicit.code, 5, explicit.out);
  assert.match(verdict(explicit)[0], /timed out after 20 s/);
  const unlimited = await watch([pending, complete], { config, args: ["--timeout", "0"] });
  assert.equal(unlimited.code, 0, unlimited.out);
  assert.deepEqual(unlimited.sleeps, [15_000]);
});

for (const untilMerged of [false, true]) {
  const target = untilMerged ? "MERGED" : "READY";
  nodeTest(`a sole unexplained merge block after CI passes can settle ${target}`, async () => {
    const checkRuns = [...reviewersPassed(), check("build", "success")];
    const blocked = { pullRequest: open({ mergeStateStatus: "BLOCKED" }), checkRuns };
    const pending = { ...blocked, checkRuns: [...reviewersPassed(), check("build", null)] };
    const clean = { pullRequest: open(), checkRuns };
    const merged = { pullRequest: open({ state: "MERGED" }) };
    const result = await watch([pending, blocked, clean, merged], {
      args: ["--sha", HEAD, "--json", ...(untilMerged ? ["--until", "merged"] : [])],
      subprocess: untilMerged,
    });
    assert.equal(result.code, 0, result.out);
    const payload = parseObject(result.out);
    assert.equal(payload["verdict"], target);
    assert.equal(payload["head"], HEAD);
    assert.deepEqual(result.sleeps, untilMerged ? [15_000, 15_000, 15_000] : [15_000, 15_000]);
  });
}

nodeTest("a repeated unexplained merge block stays UNKNOWN and snapshots never recheck it", async () => {
  const checkRuns = reviewersPassed();
  const blocked = { pullRequest: open({ mergeStateStatus: "BLOCKED" }), checkRuns };
  const clean = { pullRequest: open(), checkRuns };
  const stable = await watch([blocked, blocked, clean], { args: ["--json"] });
  assert.equal(stable.code, 9, stable.out);
  assert.equal(parseObject(stable.out)["verdict"], "UNKNOWN: GitHub blocks the merge and the watcher found no cause");
  assert.deepEqual(stable.sleeps, [15_000]);

  for (const args of [["--once"], ["--timeout", "1"]]) {
    const result = await watch([blocked, clean], { args: [...args, "--json"] });
    assert.equal(result.code, 9, result.out);
    assert.equal(result.out, stable.out);
    assert.deepEqual(result.sleeps, []);
  }
  const checkOnly = await watch([blocked], { args: ["--check", DURABLE] });
  assert.equal(checkOnly.code, 0, checkOnly.out);
  assert.deepEqual(checkOnly.sleeps, []);
});

nodeTest("the merge state recheck follows a newer head and sees new failures", async () => {
  const checkRuns = reviewersPassed();
  const before = { pullRequest: open({ headRefOid: OLD, mergeStateStatus: "BLOCKED" }), checkRuns };
  const after = { pullRequest: open({ mergeStateStatus: "BLOCKED" }), checkRuns };
  const failure = { ...after, checkRuns: [...checkRuns, check("build", "failure")] };
  const result = await watch([before, after, failure], { args: ["--sha", OLD, "--json"] });
  assert.equal(result.code, 4, result.out);
  const payload = parseObject(result.out);
  assert.equal(payload["verdict"], "BLOCKED: 1 check failed");
  assert.equal(payload["head"], HEAD);
  assert.deepEqual(result.sleeps, [15_000, 15_000]);
});

nodeTest("an explained merge block or another unknown is not rechecked", async () => {
  const blocked = open({ mergeStateStatus: "BLOCKED" });
  const failed = await watch([{ pullRequest: blocked, checkRuns: [...reviewersPassed(), check("build", "failure")] }], {
    args: [],
  });
  assert.equal(failed.code, 4, failed.out);
  assert.deepEqual(failed.sleeps, []);

  const absent = await watch([{ pullRequest: blocked }], { args: [], config: null });
  assert.equal(absent.code, 9, absent.out);
  assert.match(verdict(absent)[0], /^UNKNOWN: no checks on this commit/);
  assert.deepEqual(absent.sleeps, [15_000], "only the ordinary wait for checks to register");
  const once = { args: ["--once", "--json"], config: null };
  const snapshot = await watch([{ pullRequest: blocked }], once);
  assert.equal(snapshot.code, 9);
  assert.equal(parseObject(snapshot.out)["needsInitialCheckRecheck"], true);
  const knownFailure = await watch([{ pullRequest: blocked, checkRuns: [check("CI", "failure")] }], once);
  assert.equal(knownFailure.code, 4);
  assert.equal(parseObject(knownFailure.out)["needsInitialCheckRecheck"], undefined);
  const approval = await watch([{ pullRequest: open({ reviewDecision: "REVIEW_REQUIRED" }) }], once);
  assert.equal(approval.code, 6);
  assert.equal(parseObject(approval.out)["needsInitialCheckRecheck"], true);
});

nodeTest("the GitHub CLI comes from the owner's configuration, and WATCH_PR_GH overrides it", async () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  assert.deepEqual((await watch([state])).gh, ["gh-personal"]);
  assert.deepEqual((await watch([state], { repo: "acme/app" })).gh, ["gh-work"]);
  assert.deepEqual((await watch([state], { repo: "acme/app", env: { WATCH_PR_GH: "gh-other" } })).gh, ["gh-other"]);
  assert.deepEqual((await watch([state], { config: null })).gh, ["gh"]);
  const reads = (await watch([state])).calls;
  assert.ok(
    reads.length > 0 &&
      reads.every(({ argv }) => argv[0] === "api" && !argv.some((arg) => /^(-X|--method|--input)$/.test(arg))),
    "every GitHub call is a read",
  );
});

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
  /** @type {[string, string, Headers][]} */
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

nodeTest("the verdict names the commit it is about when the head moves", async () => {
  const before = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, null), check(CURSOR, "success")],
  };
  const after = { pullRequest: open(), checkRuns: reviewersPassed() };
  const moved = await watch([before, after], { args: ["--interval", "0.05"] });
  assert.equal(moved.code, 0);
  assert.deepEqual(verdict(moved).slice(0, 3), [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head moved during this watch; it started on 11a9aa0)`,
  ]);

  // A push that lands while the watcher reads is found before READY is printed.
  const racing = await watch([{ ...before, checkRuns: reviewersPassed(), confirmHead: HEAD }, after], {
    args: ["--interval", "0.05"],
  });
  assert.equal(racing.code, 0);
  assert.equal(verdict(racing)[2], `commit: ${HEAD} (head moved during this watch; it started on 11a9aa0)`);
});

// A failed job's completion notice carries the last 20 lines and 2048 bytes of its output.
nodeTest("the verdict block fits a background_command completion notice", async () => {
  const long = "Résumé: this finding is long. ".repeat(40);
  const result = await watch([
    {
      pullRequest: open(),
      threads: Array.from({ length: 30 }, (_, index) =>
        thread(`packages/coding-agent/src/file-${index}.ts`, index + 1, `<b>P1</b> ${long}`),
      ),
      checkRuns: [
        ...reviewersPassed(),
        ...Array.from({ length: 40 }, (_, index) => check(`test (${index})`, "failure")),
      ],
    },
  ]);
  assert.equal(result.code, 3);
  assert.ok(result.lines.length <= 20, `${result.lines.length} lines`);
  assert.ok(Buffer.byteLength(result.out) <= 2048, `${Buffer.byteLength(result.out)} bytes`);
  assert.equal(result.lines[0], "BLOCKED: 30 unresolved review threads");
  assert.equal(result.lines.at(-1), "merge: MERGEABLE; GitHub merge state CLEAN; review decision none");
  assert.ok(result.lines.includes("checks on abe04d4: 2 passed, 40 failed, 0 pending, 0 skipped"));
  assert.ok(result.lines.includes("  failed: test (0) (failure) https://example.test/test%20(0)"));
  const firstThread = result.lines.find((line) =>
    line.startsWith("  packages/coding-agent/src/file-0.ts:1 @cursor [p1]: "),
  );
  assert.equal(defined(firstThread).split("@cursor [p1]: ")[1], `P1 ${long}`.slice(0, 199) + "\u2026");
  /** @param {string} prefix */
  const shown = (prefix) => result.lines.filter((line) => line.startsWith(prefix)).length;
  assert.ok(result.lines.includes(`  ... ${40 - shown("  failed: ")} more failed checks`));
  assert.ok(result.lines.includes(`  ... ${30 - shown("  packages/")} more threads`));
});

// A watcher started right after a push can read GitHub before the pull request
// reports the new head, and would judge the previous commit's checks.
nodeTest("--sha distinguishes matching short IDs while a push is still propagating", async () => {
  const previous = `${HEAD.slice(0, -1)}0`;
  const stale = { pullRequest: open({ headRefOid: previous }) };
  const landed = { pullRequest: open(), checkRuns: reviewersPassed() };
  const reason = `the head to reach ${HEAD}: now ${previous}`;
  const waited = await watch([stale, landed], { args: ["--sha", HEAD] });
  assert.equal(waited.code, 0);
  assert.equal(waited.lines[0].replace(/^\S+ /, ""), `waiting for ${reason}`);
  const glance = await watch([stale], { args: ["--sha", HEAD, "--once"] });
  assert.equal(glance.code, 5);
  assert.equal(glance.lines[0], `BLOCKED: not ready; waiting for: ${reason}`);
});

nodeTest("--sha waits for the pushed commit before evaluating anything", async () => {
  const stale = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, "failure"), check(CURSOR, "success")],
  };
  const landed = { pullRequest: open(), checkRuns: reviewersPassed() };

  // The previous head's failed check is never judged; the verdict is about the requested commit.
  const waited = await watch([stale, landed], { args: ["--sha", HEAD.slice(0, 7), "--interval", "0.05"] });
  assert.equal(waited.code, 0);
  assert.deepEqual(
    waited.lines.slice(0, 1).map((line) => line.replace(/^\S+ /, "")),
    [`waiting for the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`],
  );
  assert.deepEqual(verdict(waited).slice(0, 3), [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head did not move during this watch)`,
  ]);

  // A head that does not reach the commit is waited for under the watch's own timeout.
  const stuck = await watch([stale], { args: ["--sha", HEAD, "--interval", "0.05", "--timeout", "0.3"] });
  assert.equal(stuck.code, 5);
  assert.equal(
    verdict(stuck)[0],
    `BLOCKED: timed out after 0.3 s; waiting for: the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
  );

  // --once takes one look: the head simply has not reached the commit yet.
  const glance = await watch([stale], { args: ["--sha", HEAD, "--once"] });
  assert.equal(glance.code, 5);
  assert.equal(
    glance.lines[0],
    `BLOCKED: not ready; waiting for: the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
  );

  // A successful wait between failed reads resets the retry budget, so the failures are not "in a row".
  const fail502 = { fail: { stderr: "gh: HTTP 502: Bad Gateway" } };
  const recovered = await watch([fail502, fail502, fail502, fail502, stale, fail502, landed], {
    args: ["--sha", HEAD.slice(0, 7), "--interval", "0.05"],
  });
  assert.equal(recovered.code, 0);
  assert.deepEqual(recovered.lines.map((line) => line.replace(/^\S+ /, "")).slice(0, 6), [
    "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 2/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 3/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 4/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    `waiting for the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
    "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
  ]);

  assert.equal((await watch([{ pullRequest: open() }], { args: ["--sha", "zzzzzzz"] })).code, 64);
});

nodeTest(
  "watch-pr stops at the deadline before another poll and reports GraphQL details on the right host",
  async () => {
    const pending = { pullRequest: open(), checkRuns: [...reviewersPassed(), check("CI", null)] };
    const ready = { pullRequest: open(), checkRuns: [...reviewersPassed(), check("CI", "success")] };
    const timed = await watch([pending, ready], { args: ["--timeout", "10"] });
    assert.equal(timed.code, 5, timed.out);
    assert.equal(verdict(timed)[0], "BLOCKED: timed out after 10 s; waiting for: 1 check pending");
    assert.equal(timed.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads"))).length, 1);

    const missing = await watch([{ pullRequest: open() }], {
      args: ["--interval", "0.05"],
      fail: {
        stderr: "",
        status: 200,
        body: {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'PRRT_missing'" }],
        },
      },
    });
    assert.equal(missing.code, 7, missing.out);
    assert.match(verdict(missing)[0], /Could not resolve to a node with the global id of 'PRRT_missing'/);

    const mixed = await watch([{ pullRequest: open() }], {
      args: ["--interval", "0.05"],
      fail: {
        stderr: "gh: HTTP 200 with GraphQL errors",
        status: 200,
        body: {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'PRRT_mixed'" }],
        },
      },
    });
    assert.equal(mixed.code, 7, mixed.out);
    assert.match(
      verdict(mixed)[0],
      /gh: HTTP 200 with GraphQL errors \(Could not resolve to a node with the global id of 'PRRT_mixed'\)/,
    );
    const overlapping = await watch([{ pullRequest: open() }], {
      args: ["--interval", "0.05"],
      fail: {
        stderr: "gh: Could not resolve to a node with the global id of 'PRRT_same'",
        status: 200,
        body: {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'PRRT_same'" }],
        },
      },
    });
    assert.equal(overlapping.code, 7, overlapping.out);
    assert.doesNotMatch(verdict(overlapping)[0], /\(Could not resolve/);

    const hostFailed = await watch([{ pullRequest: open() }], {
      args: ["--once"],
      env: { GH_HOST: "github.example.com" },
      fail: { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } },
    });
    assert.equal(hostFailed.code, 7, hostFailed.out);
    assert.ok(verdict(hostFailed).includes("pr: https://github.example.com/fitchmultz/pi/pull/418"), hostFailed.out);

    const help = await watch([], { args: ["--help"] });
    assert.equal(help.code, 0, help.err);
    assert.match(help.out, /-h, --help/);
  },
);

nodeTest("an immediate head-move retry after READY confirmation resets the query failure backoff", async () => {
  const ready = { pullRequest: open(), checkRuns: reviewersPassed() };
  const moving = { ...ready, confirmHead: OLD };
  const failed = { fail: { stderr: "gh: HTTP 502: Bad Gateway" } };
  const result = await watch([failed, moving, failed, ready], {
    args: ["--interval", "0.05", "--timeout", "120"],
  });
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(
    result.lines.filter((line) => /retry \d\/5/.test(line)).map((line) => line.replace(/^\S+ /, "")),
    [
      "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
      "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    ],
  );
});

nodeTest("GH_TOKEN and GITHUB_TOKEN are stripped before invoking the configured GitHub CLI", async () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  const result = await watch([state], {
    repo: "acme/app",
    config: { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } },
    env: { GH_TOKEN: "ghp_should_be_stripped", GITHUB_TOKEN: "ghp_also_stripped" },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.ok(result.calls.length > 0);
  for (const { env } of result.calls) {
    assert.equal(env.hasGhToken, false);
    assert.equal(env.hasGithubToken, false);
  }
});

nodeTest("watch-pr starts at 15s by default and clamps explicit intervals to at least 10s", async () => {
  const pending = { pullRequest: open(), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] };
  const ready = { pullRequest: open(), checkRuns: reviewersPassed() };

  const clamped = await watch([pending, ready], { args: ["--interval", "5"] });
  assert.equal(clamped.code, 0, clamped.out + clamped.err);
  assert.equal(clamped.err, "");
  assert.deepEqual(clamped.sleeps, [10_000]);

  const defaultInterval = await watch([pending, ready], { args: [] });
  assert.equal(defaultInterval.code, 0, defaultInterval.out + defaultInterval.err);
  assert.deepEqual(defaultInterval.sleeps, [15_000]);

  const custom = await watch([pending, ready], { args: ["--interval", "45"] });
  assert.equal(custom.code, 0, custom.out + custom.err);
  assert.deepEqual(custom.sleeps, [45_000]);
});

nodeTest("--sha follows a newly observed commit when head moves from pre-push A to amended/new commit C", async () => {
  const REQUESTED_SHA = "13cdff5888888888888888888888888888888888";
  const AMENDED_HEAD = "288112b999999999999999999999999999999999";
  const prePush = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, "failure"), check(CURSOR, "success")],
  };
  const amendedBlocked = {
    pullRequest: open({ headRefOid: AMENDED_HEAD }),
    checkRuns: reviewersPassed(),
    threads: [thread("src/worker.ts", 55, "**blocks · high** Unchecked null on amended head.")],
  };

  // Poll 1 sees stale pre-push OLD; poll 2 sees AMENDED_HEAD (!== REQUESTED_SHA).
  // Must log the move and evaluate AMENDED_HEAD immediately instead of spinning to --timeout.
  const blockedOnAmended = await watch([prePush, amendedBlocked], {
    args: ["--sha", REQUESTED_SHA.slice(0, 7), "--interval", "60", "--timeout", "3600"],
  });
  assert.equal(blockedOnAmended.code, 3, blockedOnAmended.out);
  assert.equal(blockedOnAmended.sleeps.length, 1);
  assert.deepEqual(
    blockedOnAmended.lines.slice(0, 2).map((line) => line.replace(/^\S+ /, "")),
    [
      `waiting for the head to reach ${REQUESTED_SHA.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
      `head moved from ${OLD.slice(0, 7)} to ${AMENDED_HEAD.slice(0, 7)} while waiting for ${REQUESTED_SHA.slice(0, 7)}; following ${AMENDED_HEAD.slice(0, 7)}`,
    ],
  );
  assert.equal(verdict(blockedOnAmended)[0], "BLOCKED: 1 unresolved review thread");
  assert.equal(
    verdict(blockedOnAmended)[2],
    `commit: ${AMENDED_HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // Same supersede path when C is green -> READY on C without hanging.
  const amendedReady = {
    pullRequest: open({ headRefOid: AMENDED_HEAD }),
    checkRuns: reviewersPassed(),
  };
  const readyOnAmended = await watch([prePush, amendedReady], {
    args: ["--sha", REQUESTED_SHA, "--interval", "60", "--timeout", "3600"],
  });
  assert.equal(readyOnAmended.code, 0, readyOnAmended.out);
  assert.equal(verdict(readyOnAmended)[0], "READY");
  assert.equal(
    verdict(readyOnAmended)[2],
    `commit: ${AMENDED_HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // --once remains deterministic and honest whenever current head !== --sha.
  const onceOnAmended = await watch([amendedReady], { args: ["--sha", REQUESTED_SHA, "--once"] });
  assert.equal(onceOnAmended.code, 5);
  assert.equal(
    onceOnAmended.lines[0],
    `BLOCKED: not ready; waiting for: the head to reach ${REQUESTED_SHA.slice(0, 7)}: now ${AMENDED_HEAD.slice(0, 7)}`,
  );
});

nodeTest("--sha HEAD resolves once from the invoking git worktree and preserves remote-only usage", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-sha-head-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const git = (cwd, args) => {
    const res = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${devNull}`, ...args], {
      cwd,
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };

  const repoDir = join(temp, "repo");
  const nonGitDir = join(temp, "no-git");
  mkdirSync(nonGitDir);
  git(temp, ["init", repoDir]);
  git(repoDir, ["commit", "--allow-empty", "--no-gpg-sign", "--no-verify", "-m", "init"]);
  const localHead = git(repoDir, ["rev-parse", "HEAD"]);

  const stale = { pullRequest: open({ headRefOid: OLD }) };
  const landed = { pullRequest: open({ headRefOid: localHead }), checkRuns: reviewersPassed() };
  const watched = await watch([stale, landed], { args: ["--sha", "HEAD"], subprocess: true, cwd: repoDir });
  assert.equal(watched.code, 0, watched.out + watched.err);
  assert.equal(verdict(watched)[0], "READY");
  assert.equal(verdict(watched)[2], `commit: ${localHead} (head did not move during this watch)`);

  const onceJson = await watch([stale], {
    args: ["--sha", "HEAD", "--once", "--json"],
    subprocess: true,
    cwd: repoDir,
  });
  assert.equal(onceJson.code, 5, onceJson.out + onceJson.err);
  assert.equal(parseObject(onceJson.out)["expectedHead"], localHead);

  const outside = await watch([landed], { args: ["--sha", "HEAD", "--once"], subprocess: true, cwd: nonGitDir });
  assert.equal(outside.code, 64, outside.out + outside.err);
  assert.match(outside.err, /cannot resolve --sha HEAD/);

  assert.equal((await watch([landed], { args: ["--sha", "head", "--once"], subprocess: true, cwd: repoDir })).code, 64);
  assert.equal(
    (await watch([landed], { args: ["--sha", localHead.slice(0, 7), "--once"], subprocess: true, cwd: nonGitDir }))
      .code,
    0,
  );
  assert.equal((await watch([landed], { args: ["--once"], subprocess: true, cwd: nonGitDir })).code, 0);
});

nodeTest(
  "legacy full --sha sharing short prefix with unchanged head fails fast on poll 2 when absent on GitHub",
  async () => {
    const synthetic = `${HEAD.slice(0, 10)}${"0".repeat(30)}`;
    const actual = { pullRequest: open(), checkRuns: reviewersPassed() };
    /** @param {{calls: CliCall[]}} res */
    const objectCalls = (res) =>
      res.calls.filter((c) => c.argv[1] === "graphql" && c.argv.some((a) => a.includes("object(oid:$oid)")));

    // Absent commit on poll 2 -> immediate exit 5 with actionable IDs (never waits 3600s).
    const absent = await watch([actual, actual], { args: ["--sha", synthetic, "--timeout", "3600"] });
    assert.equal(absent.code, 5, absent.out);
    assert.equal(absent.sleeps.length, 1);
    assert.equal(objectCalls(absent).length, 1);
    assert.equal(
      verdict(absent)[0],
      `BLOCKED: --sha ${synthetic} does not exist on GitHub; PR head is ${HEAD} (pass --sha HEAD or a git-provided commit ID)`,
    );

    // --once preserves normal waiting verdict with zero object(oid) queries.
    const onceRes = await watch([actual], { args: ["--sha", synthetic, "--once"] });
    assert.equal(onceRes.code, 5, onceRes.out);
    assert.equal(objectCalls(onceRes).length, 0);
    assert.equal(onceRes.lines[0], `BLOCKED: not ready; waiting for: the head to reach ${synthetic}: now ${HEAD}`);

    // Real collision where commit exists on GitHub keeps waiting and checks existence at most once.
    const collision = {
      pullRequest: open({ headRefOid: `${HEAD.slice(0, -1)}0` }),
      commitObjects: { [HEAD]: { oid: HEAD } },
    };
    const realCollision = await watch([collision, collision, collision, actual], {
      args: ["--sha", HEAD, "--timeout", "3600"],
    });
    assert.equal(realCollision.code, 0, realCollision.out);
    assert.equal(objectCalls(realCollision).length, 1);

    // Unrelated mismatch and superseded head make zero object(oid) queries.
    const unrelated = await watch([{ pullRequest: open({ headRefOid: OLD }) }], {
      args: ["--sha", HEAD, "--interval", "0.05", "--timeout", "0.3"],
    });
    assert.equal(unrelated.code, 5);
    assert.equal(objectCalls(unrelated).length, 0);
    const superseded = await watch(
      [
        actual,
        { pullRequest: open({ headRefOid: "288112b999999999999999999999999999999999" }), checkRuns: reviewersPassed() },
      ],
      {
        args: ["--sha", synthetic, "--timeout", "3600"],
      },
    );
    assert.equal(superseded.code, 0, superseded.out);
    assert.equal(objectCalls(superseded).length, 0);

    // Error handling preserved: transient 502 retries; non-retryable GraphQL error exits 7.
    const retried = await watch(
      [actual, { ...actual, fail: { query: "object(oid:$oid)", status: 502, stderr: "gh: HTTP 502" } }, actual],
      {
        args: ["--sha", synthetic, "--timeout", "3600"],
      },
    );
    assert.equal(retried.code, 5, retried.out);
    assert.equal(objectCalls(retried).length, 2);
    const forbidden = await watch(
      [
        actual,
        {
          ...actual,
          fail: {
            query: "object(oid:$oid)",
            status: 200,
            body: { errors: [{ type: "FORBIDDEN", message: "Forbidden" }] },
            stderr: "gh: Forbidden",
          },
        },
      ],
      { args: ["--sha", synthetic, "--timeout", "3600"] },
    );
    assert.equal(forbidden.code, 7, forbidden.out);
  },
);
