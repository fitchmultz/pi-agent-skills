import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runWithHarness } from "../test-support/watch-pr-harness.mjs";
import {
  CI_SUITE,
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciRun,
  defined,
  merge,
  object,
  objects,
  open,
  parseObject,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

const { watchPullRequests } = await import("../skills/watch-pr/scripts/watch-pr-multi.mjs");

const REVIEW = "Review bot";
const TIMED_CHECK_REVIEW = { name: REVIEW, check: REVIEW, timeoutSeconds: 45 };
const TIMED_TEXT_REVIEW = {
  name: "Greptile",
  author: "greptile-apps[bot]",
  verdict: "Confidence Score: (\\d+/\\d+)",
  pass: "5/5",
  commit: "/commit/([0-9a-f]{40})",
  timeoutSeconds: 60,
};
const NEXT_HEAD = "c123456789abcdef0123456789abcdef01234567";
const MERGE_SHA = "d123456789abcdef0123456789abcdef01234567";
const READY = { pullRequest: open(), checkRuns: [check("CI", "success")] };
const MERGED_AT = "2026-12-30T16:08:00Z";
const MERGED = { pullRequest: open({ state: "MERGED", mergedAt: MERGED_AT, mergeCommit: { oid: MERGE_SHA } }) };

/** @param {string | null} commit @param {string} score @param {number} minute */
function greptileScore(commit, score, minute) {
  return greptileComment(`Confidence Score: ${score}${commit === null ? "" : `\n/commit/${commit}`}`, minute);
}

/** @param {string} body @param {number} minute */
function greptileComment(body, minute) {
  return {
    user: { login: "greptile-apps[bot]" },
    updated_at: `2026-12-30T12:${String(minute).padStart(2, "0")}:00Z`,
    body,
  };
}

/** @param {{ calls: readonly import("../test-support/watch-pr-verdict-fixtures.mjs").CliCall[] }} result */
function priorReads(result) {
  return result.calls.flatMap(({ argv }) => {
    const sha = /\/commits\/([^/]+)\/check-runs/.exec(argv[1] ?? "")?.[1];
    return sha !== undefined && sha !== HEAD ? [sha] : [];
  });
}

/** @param {{ calls: readonly import("../test-support/watch-pr-verdict-fixtures.mjs").CliCall[] }} result */
function prReads(result) {
  return result.calls.flatMap(({ argv, at }) => {
    const query = argv.find((value) => value.startsWith("query="));
    const number = argv.find((value) => value.startsWith("number="))?.slice("number=".length);
    return query?.includes("commits(last:10)") === true ? [{ number, at }] : [];
  });
}

await test("text reviewers prefer the latest current-head review to a newer old or unspecified commit", async () => {
  const state = { pullRequest: open(), checkRuns: [check(REVIEW, "success")] };
  const current = greptileScore(HEAD, "5/5", 2);
  const stale = greptileScore(OLD, "1/5", 3);
  const missing = greptileScore(null, "2/5", 4);
  const args = { repo: "acme/app", args: ["--once", "--json"] };
  const passed = await watch([{ ...state, comments: [current, stale, missing, greptileScore(HEAD, "3/5", 1)] }], args);
  assert.equal(passed.code, 0, passed.out);
  assert.match(String(defined(objects(parseObject(passed.out)["reviewers"])[0])["text"]), /5\/5 on abe04d4/);

  const rejection = greptileScore(HEAD, "3/5", 2);
  const rejected = await watch([{ ...state, comments: [greptileScore(OLD, "5/5", 3), rejection, missing] }], args);
  assert.equal(rejected.code, 8, rejected.out);

  const status = greptileComment("<!-- greptile-status -->\nReview in progress.", 3);
  const rereview = await watch([{ ...state, comments: [status, rejection, missing] }], args);
  assert.equal(rereview.code, 5, rereview.out);
  assert.match(String(parseObject(rereview.out)["reason"]), /review in progress/);

  const notice = "<!-- greptile-status -->\nIn the excluded authors list.";
  const olderNotice = await watch([{ ...state, comments: [greptileComment(notice, 1), rejection, missing] }], args);
  assert.equal(olderNotice.code, 8, olderNotice.out);
  const skipped = await watch([{ ...state, comments: [greptileComment(notice, 5), rejection, missing] }], args);
  assert.equal(skipped.code, 0, skipped.out);
  const blocked = await watch([{ ...state, comments: [current, stale], threads: [thread("a", 1, "Fix this")] }], args);
  assert.equal(blocked.code, 3, blocked.out);
});

await test("a newer Greptile in-progress marker takes precedence over an older exclusion notice", async () => {
  const result = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check(REVIEW, "success")],
        comments: [
          greptileComment("<!-- greptile-status -->\nReview in progress.", 2),
          greptileComment("<!-- greptile-status -->\nIn the excluded authors list.", 1),
        ],
      },
    ],
    { repo: "acme/app", args: ["--once", "--json"] },
  );
  assert.equal(result.code, 5, result.out);
  assert.match(String(parseObject(result.out)["reason"]), /Greptile: review in progress/);
});

await test("an older Greptile exclusion notice does not mask newer stale or unbound verdicts", async () => {
  const state = { pullRequest: open(), checkRuns: [check(REVIEW, "success")] };
  const args = { repo: "acme/app", args: ["--once", "--json"] };
  const notice = "<!-- greptile-status -->\nIn the excluded authors list.";

  const stale = await watch([{ ...state, comments: [greptileComment(notice, 1), greptileScore(OLD, "2/5", 3)] }], args);
  assert.equal(stale.code, 5, stale.out);
  assert.match(String(parseObject(stale.out)["reason"]), /Greptile: 2\/5 on 11a9aa0, not on this commit/);
  assert.equal(defined(objects(parseObject(stale.out)["reviewers"])[0])["state"], "pending");

  const unbound = await watch(
    [{ ...state, comments: [greptileComment(notice, 1), greptileScore(null, "2/5", 3)] }],
    args,
  );
  assert.equal(unbound.code, 9, unbound.out);
  assert.match(String(parseObject(unbound.out)["reason"]), /Greptile: 2\/5, but its text does not name a commit/);
  assert.equal(defined(objects(parseObject(unbound.out)["reviewers"])[0])["state"], "unknown");

  const currentStillWins = await watch(
    [
      {
        ...state,
        comments: [greptileScore(HEAD, "5/5", 1), greptileComment(notice, 2), greptileScore(OLD, "2/5", 3)],
      },
    ],
    args,
  );
  assert.equal(currentStillWins.code, 0, currentStillWins.out);
  assert.match(String(defined(objects(parseObject(currentStillWins.out)["reviewers"])[0])["text"]), /5\/5 on abe04d4/);

  const freeformIgnored = await watch(
    [{ ...state, comments: [greptileComment(notice, 1), greptileComment("Reviewed the pull request overview.", 3)] }],
    args,
  );
  assert.equal(freeformIgnored.code, 0, freeformIgnored.out);
  assert.equal(defined(objects(parseObject(freeformIgnored.out)["reviewers"])[0])["text"], "skipped (excluded author)");

  const excludedWithThread = await watch(
    [{ ...state, comments: [greptileComment(notice, 5)], threads: [thread("a", 1, "Fix this")] }],
    args,
  );
  assert.equal(excludedWithThread.code, 3, excludedWithThread.out);
});

await test("same-timestamp text reviewer ties do not false-pass when evidence conflicts", async () => {
  const state = { pullRequest: open(), checkRuns: [check(REVIEW, "success")] };
  const args = { repo: "acme/app", args: ["--once", "--json"] };
  const notice = greptileComment("<!-- greptile-status -->\nIn the excluded authors list.", 2);
  const progress = greptileComment("<!-- greptile-status -->\nReview in progress.", 2);
  const stale = greptileScore(OLD, "2/5", 2);
  const unbound = greptileScore(null, "2/5", 2);
  const passed = greptileScore(HEAD, "5/5", 2);
  const rejected = greptileScore(HEAD, "3/5", 2);

  for (const [first, second, code, pattern] of /** @type {const} */ ([
    [notice, stale, 5, /2\/5 on 11a9aa0, not on this commit/],
    [notice, unbound, 9, /2\/5, but its text does not name a commit/],
    [notice, progress, 5, /review in progress/],
    [notice, rejected, 8, /3\/5 on abe04d4/],
    [passed, rejected, 8, /3\/5 on abe04d4/],
    [passed, progress, 5, /review in progress/],
    [rejected, progress, 8, /3\/5 on abe04d4/],
  ])) {
    for (const comments of [
      [first, second],
      [second, first],
    ]) {
      const result = await watch([{ ...state, comments }], args);
      assert.equal(result.code, code, result.out);
      assert.match(String(parseObject(result.out)["reason"]), pattern);
    }
  }

  // Issue comments precede PR reviews on same-second ties in reviewTexts; exclusion must not mask a tied review.
  const tiedReview = await watch(
    [
      {
        ...state,
        comments: [notice],
        reviews: [
          {
            user: { login: "greptile-apps[bot]" },
            submitted_at: "2026-12-30T12:02:00Z",
            commit_id: HEAD,
            body: "Confidence Score: 2/5",
            html_url: "https://github.com/acme/app/pull/418#pullrequestreview-1",
          },
        ],
      },
    ],
    args,
  );
  assert.equal(tiedReview.code, 8, tiedReview.out);
  assert.match(String(parseObject(tiedReview.out)["reason"]), /2\/5 on abe04d4/);

  for (const comments of [
    [passed, stale],
    [stale, passed],
  ]) {
    const currentWins = await watch([{ ...state, comments }], args);
    assert.equal(currentWins.code, 0, currentWins.out);
    assert.match(String(defined(objects(parseObject(currentWins.out)["reviewers"])[0])["text"]), /5\/5 on abe04d4/);
  }
});

await test("a prior reviewer match uses the newest SHA, is read once, and caps the missing-review wait", async () => {
  const snapshot = {
    ...READY,
    commits: [NEXT_HEAD, OLD, HEAD],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")], [NEXT_HEAD]: [check(REVIEW, "failure")] },
  };
  for (const [configured, capped] of /** @type {const} */ ([
    [2400, 300],
    [45, 45],
  ])) {
    const result = await watch([snapshot], {
      config: { "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: configured }] } },
      args: ["--interval", "120", "--timeout", "1000"],
    });
    assert.equal(result.code, 9, result.out);
    assert.match(result.out, /success on 11a9aa0, not on abe04d4/);
    assert.match(
      result.out,
      new RegExp(`no review on abe04d4 after ${String(capped)} s \\(timeout ${String(capped)} s;`),
    );
    assert.deepEqual(priorReads(result), [OLD]);
    assert.equal(
      result.sleeps.reduce((sum, duration) => sum + duration, 0),
      capped * 1000,
    );
  }
  const once = await watch([snapshot], {
    config: { "*": { reviewers: [{ name: REVIEW, check: REVIEW }] } },
    args: ["--once", "--json"],
    subprocess: true,
  });
  assert.equal(once.code, 5, once.out);
  const fields = parseObject(once.out);
  const reviewer = defined(objects(fields["reviewers"])[0]);
  assert.equal(fields["staleCheckTimeoutSeconds"], 300);
  assert.equal(reviewer["staleHead"], OLD);
  assert.equal(reviewer["timeoutSeconds"], 300);
  assert.deepEqual(priorReads(once), [OLD]);
});

await test("a transient historical check read is retried on the next poll", async () => {
  const snapshot = {
    ...READY,
    commits: [OLD, HEAD],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
  };
  const transient = {
    ...snapshot,
    fail: { endpoint: `/commits/${OLD}/check-runs`, status: 500, stderr: "gh: Server error (HTTP 500)" },
  };
  const checked = { ...snapshot, checkRuns: [check(REVIEW, "success")] };
  const result = await watch([transient, snapshot, checked], { args: ["--check", REVIEW, "--timeout", "60"] });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /retry 1\/5/);
  assert.match(result.out, /Review bot: success on 11a9aa0, not on abe04d4/);
  assert.deepEqual(priorReads(result), [OLD, OLD]);
});

await test("historical checks select the newest rerun across all pages", async () => {
  const older = check(REVIEW, "failure");
  const latest = check(REVIEW, "success");
  const snapshot = {
    ...READY,
    commits: [OLD, HEAD],
    checkRunPagesBySha: {
      [OLD]: [
        [older, ...Array.from({ length: 99 }, (_, index) => check(`Other ${String(index)}`, "success"))],
        [latest],
      ],
    },
  };
  const paginated = await watch([snapshot], { args: ["--once", "--check", REVIEW], subprocess: true });
  assert.equal(paginated.code, 5, paginated.out);
  assert.match(paginated.out, /Review bot: success on 11a9aa0, not on abe04d4/);
  assert.doesNotMatch(paginated.out, /Review bot: failure on 11a9aa0/);
});

await test("prior reads are lazy, deduplicated, and tolerate deleted commits", async () => {
  const shas = [1, 2, 3, 4, 5, 6, 7].map((id) => id.toString().repeat(40));
  const latest = defined(shas.at(-1));
  const config = { "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 900 }] } };
  const snapshot = { ...READY, commits: [...shas, latest, HEAD] };
  const current = await watch([{ ...snapshot, checkRuns: [...READY.checkRuns, check(REVIEW, null)] }], { config });
  assert.equal(current.code, 5, current.out);
  assert.match(current.out, /running on abe04d4/);
  assert.deepEqual(priorReads(current), []);
  for (const status of [404, 422]) {
    const result = await watch(
      [
        {
          ...snapshot,
          fail: { endpoint: `/commits/${latest}/check-runs`, status, stderr: `gh: missing (HTTP ${status})` },
        },
      ],
      { config, args: ["--once", "--json"] },
    );
    assert.equal(result.code, 5, result.out);
    const reviewer = defined(objects(parseObject(result.out)["reviewers"])[0]);
    assert.equal(reviewer["text"], "not started on abe04d4");
    assert.equal(reviewer["timeoutSeconds"], 900);
    assert.ok(!("staleHead" in reviewer));
    assert.deepEqual(priorReads(result), shas.toReversed());
  }
});

/** @param {string | null} before @param {string | null} after @param {number} minute */
function forcePush(before, after, minute) {
  return {
    createdAt: `2026-12-30T12:${String(minute).padStart(2, "0")}:00Z`,
    beforeCommit: before === null ? null : { oid: before },
    afterCommit: after === null ? null : { oid: after },
  };
}

/** @param {number} n */
const historySha = (n) => n.toString(16).padStart(2, "0").repeat(20);

/** @param {number} forcePushCount */
function longHistory(forcePushCount) {
  const commits = Array.from({ length: 9 }, (_, index) => historySha(index + 1));
  const forcePushes = Array.from({ length: forcePushCount }, (_, index) =>
    forcePush(historySha(index * 2 + 10), historySha(index * 2 + 11), index + 1),
  );
  const restEtags = Object.fromEntries(
    Array.from({ length: commits.length + forcePushes.length * 2 }, (_, n) => [
      `repos/fitchmultz/pi/commits/${historySha(n + 1)}/check-runs?per_page=100`,
      '"empty"',
    ]),
  );
  return { ...READY, commits: [...commits, HEAD], forcePushes, restEtags };
}

for (const [forcePushes, coldShas, sustainedCalls] of /** @type {const} */ ([
  [0, 9, 174],
  [10, 29, 234],
])) {
  await test(`missing checks spend at most two warm reads per poll with ${coldShas} prior SHAs`, async () => {
    const snapshot = longHistory(forcePushes);
    const result = await watch([snapshot], { args: ["--check", REVIEW, "--timeout", "300"] });
    assert.equal(result.code, 5, result.out);
    const [coldCalls, ...warmCalls] = Array.from(Map.groupBy(result.calls, (call) => call.at).values());
    const cold = priorReads({ calls: defined(coldCalls) });
    const warm = warmCalls.map((calls) => priorReads({ calls }));
    assert.equal(result.calls.length, sustainedCalls, `${coldShas} distinct historical SHAs, five-minute watch`);
    assert.equal(new Set(cold).size, coldShas);
    assert.equal(coldCalls?.length, 6 + coldShas * 3);
    assert.equal(warm.length, 15);
    assert.equal(Math.max(...warm.map((shas) => shas.length)), 2);
    assert.equal(
      warmCalls.flat().filter(({ argv }) => argv.includes('If-None-Match: "empty"')).length,
      warm.flat().length,
    );
    const primary = historySha(9);
    assert.equal(warm.filter((shas) => shas[0] === primary).length, 15);
    const olderOrder = cold.slice(1);
    assert.deepEqual(
      warm.slice(3).flatMap((shas) => shas.slice(1, 2)),
      [...olderOrder, ...olderOrder].slice(0, 12),
    );
  });
}

await test("long history rotates through every older tip at the slow polling cadence", async () => {
  const result = await watch([longHistory(10)], {
    args: ["--check", REVIEW, "--interval", "60", "--timeout", "1800"],
  });
  assert.equal(result.code, 5, result.out);
  const byPoll = Array.from(Map.groupBy(result.calls, (call) => call.at).values(), (calls) => priorReads({ calls }));
  const [cold, ...warm] = byPoll;
  const olderOrder = defined(cold).slice(1);
  assert.equal(olderOrder.length, 28);
  assert.deepEqual(
    warm.map((shas) => shas.slice(1)),
    [...olderOrder, defined(olderOrder[0])].map((sha) => [sha]),
  );
});

await test("a cold snapshot prefers the recent commit over the older force-push tip after a regular push", async () => {
  const immediate = historySha(1);
  const result = await watch(
    [
      {
        ...READY,
        commits: [NEXT_HEAD, immediate, HEAD],
        forcePushes: [forcePush(OLD, NEXT_HEAD, 1)],
        checkRunsBySha: {
          [NEXT_HEAD]: [check(REVIEW, "failure")],
          [immediate]: [check(REVIEW, "success")],
        },
      },
    ],
    { args: ["--once", "--check", REVIEW], subprocess: true },
  );
  assert.equal(result.code, 5, result.out);
  assert.match(result.out, /success on 0101010, not on abe04d4/);
  assert.deepEqual(priorReads(result), [immediate]);
});

await test("a fast-forward after a force push keeps the newly displaced tip ahead of an observed older head", async () => {
  const previous = historySha(9);
  const checkRunsBySha = {
    [previous]: [check(REVIEW, "success")],
    [OLD]: [check(REVIEW, "failure")],
  };
  const forcePushes = [forcePush(OLD, NEXT_HEAD, 1)];
  const snapshots = [
    { pullRequest: open({ headRefOid: previous }), checkRuns: [check(REVIEW, "success"), check("CI", null)] },
    { pullRequest: open({ headRefOid: NEXT_HEAD }), checkRuns: [check("CI", null)], forcePushes, checkRunsBySha },
    { pullRequest: open(), checkRuns: [check("CI", null)], forcePushes, checkRunsBySha, commits: [NEXT_HEAD, HEAD] },
  ];
  const config = { "*": { reviewers: [{ name: REVIEW, check: REVIEW }] } };
  for (const checkArgs of [[], ["--check", REVIEW, "--check", "CI"]]) {
    const result = await watch(snapshots, { config, args: ["--timeout", "40", ...checkArgs] });
    assert.equal(result.code, 5, result.out);
    assert.match(result.out, /failure on 11a9aa0, not on c123456/);
    assert.match(result.out, /failure on 11a9aa0, not on abe04d4/);
    assert.doesNotMatch(result.out, /success on 0909090, not on abe04d4/);
  }
});

await test("a second force push preserves intervening observed checks ahead of the previous force-push tip", async () => {
  const first = historySha(1);
  const second = historySha(2);
  const pending = [check(REVIEW, null), check("CI", null)];
  const firstPush = forcePush(OLD, NEXT_HEAD, 1);
  const snapshots = [
    { pullRequest: open({ headRefOid: OLD }), checkRuns: pending },
    {
      pullRequest: open({ headRefOid: first }),
      checkRuns: pending,
      forcePushes: [firstPush],
      commits: [NEXT_HEAD, first],
    },
    {
      pullRequest: open({ headRefOid: second }),
      checkRuns: pending,
      forcePushes: [firstPush],
      commits: [NEXT_HEAD, first, second],
    },
    {
      ...READY,
      checkRuns: [check("CI", null)],
      forcePushes: [firstPush, forcePush(second, HEAD, 2)],
      checkRunsBySha: {
        [first]: [check(REVIEW, "failure")],
        [NEXT_HEAD]: [check(REVIEW, "success")],
      },
    },
  ];
  const config = { "*": { reviewers: [TIMED_CHECK_REVIEW] } };
  for (const checkArgs of [[], ["--check", REVIEW, "--check", "CI"]]) {
    const result = await watch(snapshots, { config, args: ["--timeout", "55", ...checkArgs] });
    assert.equal(result.code, 5, result.out);
    assert.match(result.out, /failure on 0101010, not on abe04d4/);
    const at = defined(prReads(result)[3]).at;
    assert.deepEqual(priorReads({ calls: result.calls.filter((call) => call.at === at) }), [second, first]);
  }
});

await test("cold and warm readers prefer the force-push tip when it falls off the recent commit window", async () => {
  const commits = Array.from({ length: 11 }, (_, index) => historySha(index + 1));
  const heads = [NEXT_HEAD, ...commits, HEAD];
  const snapshot = {
    ...READY,
    commits: heads.slice(-10),
    forcePushes: [forcePush(OLD, NEXT_HEAD, 1)],
    checkRunsBySha: {
      [OLD]: [check(REVIEW, "failure")],
      [NEXT_HEAD]: [check(REVIEW, "success")],
    },
  };
  const observed = { pullRequest: open({ headRefOid: OLD }), checkRuns: [check(REVIEW, null)] };
  const cold = await watch([snapshot], { args: ["--once", "--check", REVIEW] });
  const warm = await watch([observed, snapshot], { args: ["--timeout", "25", "--check", REVIEW] });
  const expectedReads = [...commits.slice(-9).reverse(), NEXT_HEAD];
  for (const [result, poll] of /** @type {const} */ ([
    [cold, 0],
    [warm, 1],
  ])) {
    assert.equal(result.code, 5, result.out);
    assert.match(result.out, /success on c123456, not on abe04d4/);
    const at = defined(prReads(result)[poll]).at;
    assert.deepEqual(priorReads({ calls: result.calls.filter((call) => call.at === at) }), expectedReads);
  }
});

await test("a late older result can supersede terminal stale evidence without re-reading the terminal tip", async () => {
  const [primary, sooner, later, terminal] = [1, 2, 3, 4].map(historySha);
  const fallback = defined(terminal);
  const late = defined(later);
  const snapshot = {
    ...READY,
    commits: [fallback, late, defined(sooner), defined(primary), HEAD],
    checkRunsBySha: { [fallback]: [check(REVIEW, "success")] },
  };
  const result = await watch(
    [
      snapshot,
      snapshot,
      { ...snapshot, checkRunsBySha: { ...snapshot.checkRunsBySha, [late]: [check(REVIEW, null)] } },
      { ...snapshot, checkRunsBySha: { ...snapshot.checkRunsBySha, [late]: [check(REVIEW, "success")] } },
      { ...snapshot, checkRunsBySha: { ...snapshot.checkRunsBySha, [late]: [check(REVIEW, "success")] } },
      { ...snapshot, checkRuns: [check(REVIEW, "success")] },
    ],
    { args: ["--check", REVIEW, "--interval", "60", "--timeout", "320"] },
  );
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /success on 0404040, not on abe04d4/);
  assert.match(result.out, /in_progress on 0303030, not on abe04d4/);
  assert.match(result.out, /success on 0303030, not on abe04d4/);
  const byPoll = Array.from(Map.groupBy(result.calls, (call) => call.at).values(), (calls) => priorReads({ calls }));
  assert.deepEqual(byPoll, [
    [primary, sooner, late, fallback],
    [primary, sooner],
    [primary, late],
    [primary, sooner],
    [primary, late],
    [],
  ]);
});

await test("a moved head invalidates a cached predecessor miss before the usual refresh interval", async () => {
  const result = await watch(
    [
      { ...READY, forcePushes: [forcePush(OLD, HEAD, 1)] },
      {
        ...READY,
        pullRequest: open({ headRefOid: NEXT_HEAD }),
        forcePushes: [forcePush(HEAD, OLD, 2), forcePush(OLD, NEXT_HEAD, 3)],
        checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
      },
      {
        ...READY,
        pullRequest: open({ headRefOid: NEXT_HEAD }),
        checkRuns: [check(REVIEW, "success")],
      },
    ],
    { args: ["--check", REVIEW, "--interval", "10", "--timeout", "30"] },
  );
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /success on 11a9aa0, not on c123456/);
});

await test("cold snapshots find a dropped tip with a verified workflow or status after several force pushes", async () => {
  const shas = Array.from({ length: 6 }, (_, id) => String(id + 1).repeat(40));
  const newer = defined(shas.at(-1));
  const events = shas.map((sha, id) => forcePush(sha, shas[id + 1] ?? HEAD, id + 2));
  const snapshot = {
    ...READY,
    commits: [NEXT_HEAD, HEAD],
    forcePushes: [defined(events.at(-1)), forcePush(OLD, defined(shas[0]), 1), ...events.slice(0, -1)],
    checkRunsBySha: {
      [newer]: [check(REVIEW, "failure", CI_SUITE)],
      [OLD]: [check(REVIEW, "success", CI_SUITE)],
    },
    runsBySha: {
      [newer]: [
        {
          ...ciRun("pull_request", "failure", [{ number: 419, base: { ref: "main" }, head: { sha: newer } }]),
          name: "CI",
        },
      ],
      [OLD]: [
        {
          ...ciRun("pull_request", "success", [{ number: 418, base: { ref: "main" }, head: { sha: OLD } }]),
          name: "CI",
        },
      ],
    },
    statusesBySha: { [OLD]: [{ context: "Review status", state: "pending" }] },
  };
  const name = `CI / ${REVIEW}`;
  const result = await watch([snapshot], {
    config: { "*": { reviewers: [{ name: REVIEW, check: name, timeoutSeconds: 45 }] } },
    args: ["--once", "--json", "--check", name, "--check", "Review status"],
    subprocess: true,
  });
  assert.equal(result.code, 5, result.out);
  const fields = parseObject(result.out);
  assert.equal(fields["state"], "OPEN");
  assert.match(String(fields["reason"]), /CI \/ Review bot: success on 11a9aa0, not on abe04d4/);
  assert.match(String(fields["reason"]), /Review status: pending on 11a9aa0, not on abe04d4/);
  assert.equal(fields["staleCheckTimeoutSeconds"], 300);
  assert.deepEqual(priorReads(result), [...shas.toReversed(), OLD]);
  const workflowOnly = await watch([snapshot], {
    config: { "*": { reviewers: [{ name: REVIEW, check: name, timeoutSeconds: 45 }] } },
    args: ["--once", "--json"],
  });
  assert.equal(workflowOnly.code, 5, workflowOnly.out);
  assert.equal(parseObject(workflowOnly.out)["staleCheckTimeoutSeconds"], 45);
});

await test("a late prior status is refreshed and a check on the current head takes precedence", async () => {
  const path = `repos/fitchmultz/pi/commits/${OLD}/status?per_page=100`;
  const snapshot = {
    ...READY,
    commits: [NEXT_HEAD, HEAD],
    forcePushes: [forcePush(OLD, HEAD, 1)],
    restEtags: { [path]: '"empty"' },
  };
  const result = await watch(
    [
      snapshot,
      snapshot,
      {
        ...snapshot,
        restEtags: { [path]: '"pending"' },
        statusesBySha: { [OLD]: [{ context: REVIEW, state: "pending" }] },
      },
      {
        ...snapshot,
        restEtags: { [path]: '"success"' },
        statusesBySha: { [OLD]: [{ context: REVIEW, state: "success" }] },
      },
      { ...snapshot, statuses: [{ context: REVIEW, state: "pending" }] },
      { ...snapshot, statuses: [{ context: REVIEW, state: "success" }] },
    ],
    { args: ["--check", REVIEW, "--timeout", "100"] },
  );
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Review bot: not started on abe04d4/);
  assert.match(result.out, /Review bot: pending on 11a9aa0, not on abe04d4/);
  assert.match(result.out, /Review bot: success on 11a9aa0, not on abe04d4/);
  assert.match(result.out, /Review bot: pending on abe04d4/);
  assert.deepEqual(priorReads(result), [OLD, NEXT_HEAD, OLD, OLD, OLD]);
  assert.deepEqual(
    result.calls
      .filter(({ argv }) => argv[1] === path)
      .map(({ argv }) => argv.find((arg) => arg.startsWith("If-None-Match: "))),
    [undefined, 'If-None-Match: "empty"', 'If-None-Match: "empty"', 'If-None-Match: "pending"'],
  );
});

await test("the selected stale-check deadline honors reviewer config without preempting other checks", async () => {
  const snapshot = {
    ...READY,
    forcePushes: [forcePush(OLD, HEAD, 1)],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
  };
  const config = { "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 45 }] } };
  const capped = await watch([snapshot], {
    args: ["--check", REVIEW, "--interval", "120", "--timeout", "1000"],
    config,
  });
  assert.equal(capped.code, 9, capped.out);
  assert.match(capped.out, /UNKNOWN:.*success on 11a9aa0, not on abe04d4/);
  assert.match(capped.out, /timed out after 45 s/);
  assert.deepEqual(capped.sleeps, [45_000]);

  const ordinaryTimeout = await watch([snapshot], {
    args: ["--check", REVIEW, "--interval", "120", "--timeout", "30"],
    config,
  });
  assert.equal(ordinaryTimeout.code, 5, ordinaryTimeout.out);
  assert.match(ordinaryTimeout.out, /BLOCKED: timed out after 30 s/);
  assert.deepEqual(ordinaryTimeout.sleeps, [30_000]);

  const pending = { ...snapshot, checkRuns: [check("CI", null)] };
  for (const checkArgs of [[], ["--check", REVIEW, "--check", "CI"]]) {
    const args = ["--once", "--json", ...checkArgs];
    const mixed = await watch([pending], { args, config });
    assert.equal(mixed.code, 5, mixed.out);
    assert.ok(!("staleCheckTimeoutSeconds" in parseObject(mixed.out)));

    const finished = { ...snapshot, checkRuns: [check("CI", "success"), check(REVIEW, "success")] };
    const result = await watch([pending, pending, finished], {
      args: ["--interval", "60", "--timeout", "200", ...checkArgs],
      config,
    });
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.sleeps, [60_000, 60_000]);
  }
});

await test("selected stale checks honor the longest matching reviewer cap, like normal readiness", async () => {
  const name = `CI / ${REVIEW}`;
  const snapshot = {
    ...READY,
    forcePushes: [forcePush(OLD, HEAD, 1)],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success", CI_SUITE)] },
    runsBySha: { [OLD]: [{ ...ciRun("push"), name: "CI" }] },
  };
  const config = {
    "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 45 }] },
    "fitchmultz/pi": { reviewers: [{ name, check: name, timeoutSeconds: 120 }] },
  };
  for (const checkArgs of [[], ["--check", name]]) {
    const result = await watch([snapshot], { config, args: ["--once", "--json", ...checkArgs] });
    assert.equal(result.code, 5, result.out);
    assert.equal(parseObject(result.out)["staleCheckTimeoutSeconds"], 120);
  }
});

await test("stale reviewer deadlines use all verified workflow identities, regardless of check ID", async () => {
  const fast = { name: "Fast", check: `Fast / ${REVIEW}`, timeoutSeconds: 45 };
  const slow = { name: "Slow", check: `Slow / ${REVIEW}`, timeoutSeconds: 120 };
  const fastRun = { ...ciRun("push"), name: fast.name };
  const slowRun = {
    ...ciRun("push"),
    name: slow.name,
    id: fastRun.id + 1,
    path: ".github/workflows/slow.yml",
    check_suite_id: fastRun.check_suite_id + 1,
  };
  const runs = [fastRun, slowRun];
  const fastCheck = check(REVIEW, "success", fastRun.check_suite_id);
  const slowCheck = check(REVIEW, "success", slowRun.check_suite_id);
  const config = { "*": { reviewers: [fast, slow] } };
  const settled = { ...READY, checkRuns: [fastCheck, slowCheck], runs };

  for (const [fastId, slowId] of /** @type {const} */ ([
    [20, 10],
    [10, 20],
  ])) {
    const stale = {
      ...READY,
      forcePushes: [forcePush(OLD, HEAD, 1)],
      checkRunsBySha: {
        [OLD]: [
          { ...fastCheck, id: fastId },
          { ...slowCheck, id: slowId },
        ],
      },
      runsBySha: { [OLD]: runs },
    };
    const broad = await watch([stale, stale, stale, settled], {
      config,
      args: ["--check", REVIEW, "--json", "--interval", "30", "--timeout", "180"],
    });
    assert.equal(broad.code, 0, broad.out);
    assert.deepEqual(broad.sleeps, [30_000, 30_000, 30_000]);
    assert.deepEqual(priorReads(broad), [OLD]);

    const required = {
      ...stale,
      branch: { protection: { required_status_checks: { contexts: [slow.check] } } },
    };
    const unverified = {
      ...stale,
      runsBySha: { [OLD]: [fastRun, { ...slowRun, event: "pull_request", pull_requests: [] }] },
      runDetails: { [slowRun.id]: { pull_requests: [] } },
    };
    for (const [snapshot, reviewers, selector, cap] of /** @type {const} */ ([
      [stale, [fast, slow], REVIEW, 120],
      [stale, [fast, slow], fast.check, 45],
      [stale, [fast], REVIEW, 300],
      [unverified, [fast], REVIEW, 45],
      [required, [{ name: REVIEW, check: REVIEW, timeoutSeconds: 120 }], null, 120],
    ])) {
      const once = await watch([snapshot], {
        config: { "*": { reviewers } },
        args: ["--once", "--json", ...(selector === null ? [] : ["--check", selector])],
      });
      assert.equal(once.code, 5, once.out);
      assert.equal(parseObject(once.out)["staleCheckTimeoutSeconds"], cap);
    }
  }
});

await test("any pending verified match refreshes a due stale selector regardless of check ID", async () => {
  const passedName = "Passed workflow";
  const pendingName = "Pending workflow";
  const lateName = "Late workflow";
  const reviewers = [passedName, pendingName, lateName].map((name, index) => ({
    name,
    check: `${name} / ${REVIEW}`,
    timeoutSeconds: index === 2 ? 120 : 45,
  }));
  const config = { "*": { reviewers } };
  const runs = reviewers.map(({ name }, index) =>
    Object.assign(ciRun("push"), {
      name,
      id: index + 1,
      path: `.github/workflows/reviewer-${index}.yml`,
      check_suite_id: CI_SUITE + index,
    }),
  );
  const passed = check(REVIEW, "success", CI_SUITE);
  const pending = check(REVIEW, null, CI_SUITE + 1);
  const late = check(REVIEW, "success", CI_SUITE + 2);
  const completed = { ...pending, status: "completed", conclusion: "success" };
  const onHead = { ...READY, checkRuns: [passed, completed, late], runs };
  const priorPath = `repos/fitchmultz/pi/commits/${OLD}/check-runs?per_page=100`;
  const observations = [];
  for (const [passedId, pendingId] of [
    [20, 10],
    [10, 20],
  ]) {
    const first = {
      ...READY,
      forcePushes: [forcePush(OLD, HEAD, 1)],
      checkRunsBySha: {
        [OLD]: [
          { ...passed, id: passedId },
          { ...pending, id: pendingId },
        ],
      },
      runsBySha: { [OLD]: runs.slice(0, 2) },
    };
    const afterRegistration = {
      ...first,
      checkRunsBySha: { [OLD]: [{ ...passed, id: passedId }, { ...completed, id: pendingId }, late] },
      runsBySha: { [OLD]: runs },
    };
    const snapshots = [first, afterRegistration, afterRegistration, afterRegistration, onHead];
    const args = ["--interval", "15", "--timeout", "150", "--json", "--check"];
    const qualified = await watch(snapshots, { config, args: [...args, `${passedName} / ${REVIEW}`] });
    assert.equal(qualified.code, 9, qualified.out);
    assert.match(String(parseObject(qualified.out)["reason"]), /timed out after 45 s/);
    assert.deepEqual(priorReads(qualified), [OLD]);

    const broad = await watch(snapshots, { config, args: [...args, REVIEW] });
    const polls = prReads(broad);
    const start = defined(polls[0]).at;
    observations.push({
      code: broad.code,
      at: (defined(polls.at(-1)).at - start) / 1000,
      prior: broad.calls.flatMap(({ argv, at }) => (argv[1] === priorPath ? [(at - start) / 1000] : [])),
    });
  }
  const ready = { code: 0, at: 60, prior: [0, 15] };
  assert.deepEqual(observations, [ready, ready]);
});

await test("a verified stale workflow check caps its unqualified required context but cannot cover another workflow", async () => {
  const name = `CI / ${REVIEW}`;
  const snapshot = {
    ...READY,
    forcePushes: [forcePush(OLD, HEAD, 1)],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success", CI_SUITE)] },
    runsBySha: { [OLD]: [{ ...ciRun("push"), name: "CI" }] },
  };
  const config = { "*": { reviewers: [{ name, check: name, timeoutSeconds: 45 }] } };
  const matching = { ...snapshot, branch: { protection: { required_status_checks: { contexts: [REVIEW] } } } };
  const unrelated = {
    ...snapshot,
    branch: { protection: { required_status_checks: { contexts: [`Other workflow / ${REVIEW}`] } } },
  };
  for (const checkArgs of [[], ["--check", name]]) {
    const once = await watch([matching], { config, args: ["--once", "--json", ...checkArgs] });
    assert.equal(once.code, 5, once.out);
    assert.equal(parseObject(once.out)["staleCheckTimeoutSeconds"], 45);

    const watched = await watch([matching], { config, args: ["--interval", "120", "--timeout", "90", ...checkArgs] });
    assert.equal(watched.code, 9, watched.out);
    assert.deepEqual(watched.sleeps, [45_000]);
  }
  const ordinary = await watch([unrelated], { config, args: ["--once", "--json"] });
  assert.equal(ordinary.code, 5, ordinary.out);
  assert.ok(!("staleCheckTimeoutSeconds" in parseObject(ordinary.out)));
  const stillWaiting = await watch([unrelated], { config, args: ["--interval", "60", "--timeout", "90"] });
  assert.equal(stillWaiting.code, 5, stillWaiting.out);
  assert.match(stillWaiting.out, /Other workflow \/ Review bot/);
});

await test("the earlier deadline wins when an in-flight check poll oversteps the stale cap and overall timeout", async () => {
  const snapshot = {
    ...READY,
    forcePushes: [forcePush(OLD, HEAD, 1)],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
  };
  const delayed = { ...snapshot, latency: { endpoint: `/commits/${HEAD}/check-runs`, milliseconds: 30_000 } };
  const config = { "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 45 }] } };
  for (const checkArgs of [[], ["--check", REVIEW]]) {
    for (const [interval, timeout, exitCode, sleep] of /** @type {const} */ ([
      ["120", "50", 9, 45_000],
      ["20", "50", 9, 20_000],
      ["20", "45", 5, 20_000],
      ["30", "40", 5, 30_000],
    ])) {
      const watched = await watch([snapshot, delayed], {
        config,
        args: ["--interval", interval, "--timeout", timeout, ...checkArgs],
      });
      assert.equal(watched.code, exitCode, watched.out);
      assert.match(watched.out, exitCode === 9 ? /success on 11a9aa0, not on abe04d4/ : /BLOCKED: timed out after/);
      assert.deepEqual(watched.sleeps, [sleep]);
    }
    const slowFacts = { ...snapshot, latency: { endpoint: "graphql", milliseconds: 30_000 } };
    const tiedGlobal = await watch([snapshot, slowFacts], {
      config,
      args: ["--interval", "20", "--timeout", "45", ...checkArgs],
    });
    assert.equal(tiedGlobal.code, 5, tiedGlobal.out);
    assert.match(tiedGlobal.out, /BLOCKED: timed out after 45 s/);
    assert.deepEqual(tiedGlobal.sleeps, [20_000]);
  }
});

await test("an expired reviewer cap wins over the first-look grace for unregistered checks", async () => {
  const config = { "*": { reviewers: [{ ...TIMED_TEXT_REVIEW, timeoutSeconds: 25 }] } };
  for (const [milliseconds, timeout, exitCode] of /** @type {const} */ ([
    [26_000, "40", 9],
    [41_000, "40", 9],
    [26_000, "25", 5],
    [26_000, "24", 5],
  ])) {
    const snapshot = {
      ...READY,
      checkRuns: [],
      latency: { endpoint: `/commits/${HEAD}/check-runs`, milliseconds },
    };
    const result = await watch([snapshot], { config, args: ["--interval", "20", "--timeout", timeout] });
    assert.equal(result.code, exitCode, result.out);
    assert.match(
      verdict(result)[0],
      exitCode === 9 ? /UNKNOWN:.*Greptile: no review.*timeout 25 s/ : /BLOCKED: timed out/,
    );
    assert.deepEqual(result.sleeps, []);
  }
});

await test("a returning head gets a fresh reviewer window after moving away", async () => {
  const firstPush = forcePush(OLD, HEAD, 1);
  const moved = forcePush(HEAD, NEXT_HEAD, 2);
  const returned = forcePush(NEXT_HEAD, HEAD, 3);
  const first = {
    ...READY,
    forcePushes: [firstPush],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
  };
  const next = { ...first, pullRequest: open({ headRefOid: NEXT_HEAD }), forcePushes: [firstPush, moved] };
  const back = { ...first, forcePushes: [firstPush, moved, returned] };
  const changedDuringRead = {
    ...first,
    checkRuns: [...first.checkRuns, check(REVIEW, "success")],
    confirmHead: NEXT_HEAD,
  };
  const config = { "*": { reviewers: [TIMED_CHECK_REVIEW] } };
  for (const [polls, intervals] of /** @type {const} */ ([
    [[first, next, next, back], 6],
    [[first, first, changedDuringRead, back], 5],
  ])) {
    for (const checkArgs of [[], ["--check", REVIEW]]) {
      const result = await watch([...polls], {
        config,
        args: ["--timeout", "120", "--interval", "15", "--sha", HEAD, ...checkArgs],
      });
      assert.equal(result.code, 9, result.out);
      assert.deepEqual(
        result.sleeps,
        Array.from({ length: intervals }, () => 15_000),
        result.out,
      );
      assert.match(verdict(result)[0], /UNKNOWN: .*45 s/);
    }
  }
});

await test("a snapshot carries the last timed reviewer cap when stale check evidence is among the only waits", async () => {
  const snapshot = {
    ...READY,
    forcePushes: [forcePush(OLD, HEAD, 1)],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
  };
  const reviewers = [TIMED_CHECK_REVIEW, TIMED_TEXT_REVIEW];
  const config = { "*": { reviewers } };
  const onceArgs = ["--once", "--json"];
  const once = await watch([snapshot], { config, args: onceArgs, subprocess: true });
  assert.equal(once.code, 5, once.out);
  assert.equal(parseObject(once.out)["staleCheckTimeoutSeconds"], 60);

  const watched = await watch([snapshot], { config, args: ["--interval", "20", "--timeout", "90"] });
  assert.equal(watched.code, 9, watched.out);
  assert.match(watched.out, /Review bot: no review on abe04d4 after 60 s/);
  assert.match(watched.out, /Greptile: no review on abe04d4 after 60 s/);
  assert.deepEqual(watched.sleeps, [20_000, 20_000, 20_000]);

  const delayed = { ...snapshot, latency: { endpoint: `/commits/${HEAD}/check-runs`, milliseconds: 30_000 } };
  const overrun = await watch([snapshot, delayed], { config, args: ["--interval", "50", "--timeout", "70"] });
  assert.equal(overrun.code, 9, overrun.out);
  assert.match(overrun.out, /Greptile: no review on abe04d4 after 80 s/);
  assert.deepEqual(overrun.sleeps, [50_000]);

  const ciPending = { ...snapshot, checkRuns: [check("CI", null)] };
  const missingWorkflow = { ...snapshot, workflows: PI_WORKFLOWS };
  const mergeabilityPending = { ...snapshot, pullRequest: open({ mergeable: "UNKNOWN" }) };
  const queuePending = {
    ...snapshot,
    pullRequest: open({ mergeQueueEntry: { id: "MQ_1", state: "AWAITING_CHECKS", headCommit: { oid: MERGE_SHA } } }),
  };
  for (const pending of [ciPending, missingWorkflow, mergeabilityPending, queuePending]) {
    const stillWaiting = await watch([pending], { config, args: onceArgs });
    assert.equal(stillWaiting.code, 5, stillWaiting.out);
    assert.ok(!("staleCheckTimeoutSeconds" in parseObject(stillWaiting.out)));
  }
  const unboundedReviewer = await watch([snapshot], {
    config: { "*": { reviewers: [...reviewers, { name: "Other bot", check: "Other bot" }] } },
    args: onceArgs,
  });
  assert.equal(unboundedReviewer.code, 5, unboundedReviewer.out);
  assert.ok(!("staleCheckTimeoutSeconds" in parseObject(unboundedReviewer.out)));
});

const RUNNING_REVIEW = { ...READY, checkRuns: [...READY.checkRuns, check(REVIEW, null)] };
for (const [gate, snapshot, reviewers, cap, reason] of /** @type {const} */ ([
  ["silent text", READY, [TIMED_TEXT_REVIEW], 60, /no review found/],
  ["unregistered check", READY, [TIMED_CHECK_REVIEW], 45, /not started on abe04d4/],
  ["running check", RUNNING_REVIEW, [TIMED_CHECK_REVIEW], 45, /running on abe04d4/],
  ["mixed timed", RUNNING_REVIEW, [TIMED_CHECK_REVIEW, TIMED_TEXT_REVIEW], 60, /no review found/],
])) {
  await test(`a snapshot carries the ${gate} reviewer cap without a prior result`, async () => {
    const config = { "*": { reviewers } };
    const once = await watch([snapshot], { config, args: ["--once", "--json"] });
    assert.equal(once.code, 5, once.out);
    const fields = parseObject(once.out);
    assert.match(String(fields["reason"]), reason);
    assert.equal(fields["staleCheckTimeoutSeconds"], cap);
    assert.ok(objects(fields["reviewers"]).every((reviewer) => !("staleHead" in reviewer)));

    const watched = await watch([snapshot], { config, args: ["--interval", "120", "--timeout", "90"] });
    assert.equal(watched.code, 9, watched.out);
    assert.deepEqual(watched.sleeps, [cap * 1000]);

    const delayed = { ...snapshot, latency: { endpoint: `/commits/${HEAD}/check-runs`, milliseconds: cap * 1000 } };
    for (const [deadline, exitCode] of /** @type {const} */ ([
      [cap + 5, 9],
      [cap, 5],
    ])) {
      const overrun = await watch([snapshot, delayed], {
        config,
        args: ["--interval", "20", "--timeout", String(deadline)],
      });
      assert.equal(overrun.code, exitCode, overrun.out);
      assert.deepEqual(overrun.sleeps, [20_000]);
    }
  });
}

await test("timed check reviewers leave draft and selected current-check waits uncapped", async () => {
  const config = { "*": { reviewers: [TIMED_CHECK_REVIEW] } };
  const onceArgs = ["--once", "--json"];
  const draft = { ...RUNNING_REVIEW, pullRequest: open({ isDraft: true }) };
  const running = await watch([draft], { config, args: onceArgs });
  assert.equal(running.code, 5, running.out);
  assert.ok(!("staleCheckTimeoutSeconds" in parseObject(running.out)));

  for (const snapshot of [READY, RUNNING_REVIEW]) {
    const selected = await watch([snapshot], { config, args: [...onceArgs, "--check", REVIEW] });
    assert.equal(selected.code, 5, selected.out);
    assert.ok(!("staleCheckTimeoutSeconds" in parseObject(selected.out)));
  }
});

await test("a force-pushed-away head is still checked when the requested check has not started on the new head", async () => {
  const name = `CI / ${REVIEW}`;
  const suite = { runs: [{ ...ciRun("push"), name: "CI" }] };
  const before = { ...suite, pullRequest: open({ headRefOid: OLD }), checkRuns: [check(REVIEW, null, CI_SUITE)] };
  const pushed = { ...READY, checkRunsBySha: { [OLD]: [check(REVIEW, "success", CI_SUITE)] } };
  const running = { ...pushed, ...suite, checkRuns: [check(REVIEW, null, CI_SUITE)] };
  const passed = { ...pushed, ...suite, checkRuns: [check(REVIEW, "success", CI_SUITE)] };
  const result = await watch([before, pushed, running, passed], { args: ["--check", name, "--timeout", "100"] });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /CI \/ Review bot: success on 11a9aa0, not on abe04d4/);
  assert.match(result.out, /CI \/ Review bot: pending on abe04d4/);
  assert.deepEqual(priorReads(result), [OLD, OLD]);
  assert.equal(prReads(result).length, 4);
});

await test("--check only considers the requested verified checks, ignores PR gates, and confirms the head", async () => {
  const snapshot = {
    pullRequest: open({ isDraft: true, mergeStateStatus: "BEHIND", reviewDecision: "REVIEW_REQUIRED" }),
    threads: [thread("a", 1, "Fix this")],
    issueComments: [{ body: "Blocking issue", author: { login: "reviewer" } }],
    checkRuns: [check("Gate", "success", CI_SUITE), check("Stacked (main)", "success"), check("Unrelated", "failure")],
    runs: [{ ...ciRun("push"), name: "CI" }],
  };
  const args = ["--once", "--json", "--check", " CI / Gate ", "--check", "Stacked", "--check", "CI / Gate"];
  const result = await watch([snapshot], { args });
  assert.equal(result.code, 0, result.out);
  const fields = parseObject(result.out);
  assert.equal(fields["kind"], "ready");
  assert.equal(fields["state"], "OPEN");
  assert.equal(fields["verdict"], "READY");
  assert.deepEqual(fields["selectedChecks"], ["CI / Gate", "Stacked"]);
  const ghArgs = result.calls.flatMap(({ argv }) => argv);
  assert.ok(!ghArgs.some((value) => /reviewThreads|potentialMergeCommit|\/reviews/.test(value)));
  assert.equal(ghArgs.filter((value) => value.startsWith("query=")).length, 2);

  const raced = await watch([{ ...snapshot, confirmHead: OLD }], { args });
  assert.equal(raced.code, 5, raced.out);
  assert.match(String(parseObject(raced.out)["reason"]), /head changed/);
  assert.equal(parseObject(raced.out)["confirmedHead"], OLD);
  const racedText = await watch([{ ...snapshot, confirmHead: OLD }], {
    args: ["--once", "--check", "CI / Gate"],
  });
  assert.equal(racedText.code, 5, racedText.out);
  assert.ok(racedText.out.includes(`commit: evaluated ${HEAD}; head moved to ${OLD}`));
});

await test("--check reports non-passing terminal dispositions and only ignores non-required superseded checks", async () => {
  for (const conclusion of ["failure", "timed_out", "action_required", "cancelled", "skipped"]) {
    const result = await watch([{ ...READY, checkRuns: [check("Gate", conclusion), check("Other", null)] }], {
      args: ["--once", "--check", "Gate"],
    });
    assert.equal(result.code, 4, result.out);
    assert.match(result.out, new RegExp(`Gate \\(${conclusion}\\) https://example.test/Gate`));
  }
  const snapshot = { ...READY, checkRuns: [check("Gate", "cancelled"), check("Gate (main)", "success")] };
  const options = { args: ["--once", "--check", "Gate"] };
  assert.equal((await watch([snapshot], options)).code, 0);
  const required = { protection: { required_status_checks: { contexts: ["Gate"] } } };
  assert.equal((await watch([{ ...snapshot, branch: required }], options)).code, 4);
});

await test("--check reports missing, pending and stale checks together and still settles merged/closed PRs", async () => {
  const result = await watch(
    [
      {
        ...READY,
        commits: [OLD, HEAD],
        checkRuns: [check("Pending", null)],
        checkRunsBySha: { [OLD]: [check("Stale", "success")] },
      },
    ],
    { args: ["--once", "--check", "Missing", "--check", "Pending", "--check", "Stale"] },
  );
  assert.equal(result.code, 5, result.out);
  assert.match(
    result.out,
    /Missing: not started on abe04d4; Pending: pending on abe04d4; Stale: success on 11a9aa0, not on abe04d4/,
  );

  const merged = await watch([MERGED], { args: ["--once", "--json", "--check", "Gate"] });
  assert.equal(merged.code, 0, merged.out);
  assert.equal(parseObject(merged.out)["kind"], "merged");
  assert.equal(parseObject(merged.out)["verdict"], "MERGED");
  const closed = await watch([{ pullRequest: open({ state: "CLOSED" }) }], {
    args: ["--once", "--json", "--check", "Gate"],
  });
  assert.equal(closed.code, 6, closed.out);
  assert.equal(parseObject(closed.out)["state"], "CLOSED");
});

await test("new PR flags reject invalid combinations without contacting GitHub", async () => {
  for (const args of [
    ["--check", " "],
    ["--check", "CI", "--required-checks-only"],
    ["--check", "CI", "--until", "MERGED"],
    ["--until", "closed"],
    ["419", "--sha", "HEAD"],
  ]) {
    const result = await watch([], { args });
    assert.equal(result.code, 64, result.out + result.err);
    assert.deepEqual(result.calls, []);
  }
});

await test("watch-pr help shows that several PRs can be watched without --once", async () => {
  const help = await watch([], { args: ["--help"] });
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /^Usage: watch-pr\.mjs <number\|url> \[<number\|url> \.\.\.\]/);
  assert.doesNotMatch(help.out, /^\s+watch-pr\.mjs --once/m);
});

await test("multi-PR --once applies the same requested SHA in text and JSON snapshots", async () => {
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

await test("--until merged waits at readiness, preserves snapshots, and returns the actual merge metadata", async () => {
  const once = await watch([READY], { config: null, args: ["--once", "--json", "--until", "MeRgEd"] });
  assert.equal(once.code, 5, once.out);
  assert.equal(parseObject(once.out)["until"], "merged");
  assert.match(String(parseObject(once.out)["reason"]), /ready, waiting for merge/);

  const result = await watch([READY, MERGED], { config: null, args: ["--until", "merged"] });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /ready, waiting for merge/);
  assert.equal(verdict(result)[0], "MERGED");
  assert.equal(prReads(result).length, 2);
  const receipt = await watch([MERGED], { config: null, args: ["--until", "merged", "--once", "--json"] });
  const fields = parseObject(receipt.out);
  assert.equal(fields["mergedAt"], MERGED_AT);
  assert.equal(fields["mergeCommit"], MERGE_SHA);

  const standard = await watch([READY], { config: null, args: ["--once", "--json"] });
  const explicit = await watch([READY], { config: null, args: ["--once", "--json", "--until", "READY"] });
  assert.deepEqual(parseObject(standard.out), parseObject(explicit.out));
  assert.deepEqual(Object.keys(parseObject(standard.out)).sort(), [
    "checks",
    "exitCode",
    "expected",
    "head",
    "kind",
    "merge",
    "pr",
    "requiredChecksOnly",
    "reviewers",
    "startHead",
    "state",
    "threads",
    "unaddressedComments",
    "verdict",
  ]);
});

await test("--until merged still stops at normal blockers, including blockers that appear after readiness", async () => {
  const conflicts = { ...READY, pullRequest: open({ mergeable: "CONFLICTING" }) };
  const stalled = await watch([READY, conflicts], { config: null, args: ["--until", "merged"] });
  assert.equal(stalled.code, 2, stalled.out);
  assert.equal(prReads(stalled).length, 2);
  const blockedStates = [
    { snapshot: { ...READY, threads: [thread("a", 1, "Fix this")] }, code: 3 },
    { snapshot: { ...READY, checkRuns: [check("CI", "failure")] }, code: 4 },
    { snapshot: { pullRequest: open({ state: "CLOSED" }) }, code: 6 },
    { snapshot: { ...READY, pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }, code: 6 },
  ];
  for (const { snapshot, code } of blockedStates) {
    const result = await watch([snapshot], { config: null, args: ["--until", "merged"] });
    assert.equal(result.code, code, result.out);
    assert.deepEqual(result.sleeps, []);
  }
  const unknown = await watch([{ ...READY, pullRequest: open({ mergeStateStatus: "BLOCKED" }) }], {
    config: null,
    args: ["--until", "merged", "--once", "--json"],
  });
  assert.equal(unknown.code, 9, unknown.out);
  assert.equal(object(parseObject(unknown.out)["merge"])["mergeState"], "BLOCKED");
});

await test("--until merged waits for readiness gates to settle before reporting draft, behind, or approval", async () => {
  for (const [pullRequest, reason] of /** @type {const} */ ([
    [open({ isDraft: true }), /pull request is a draft/],
    [open({ mergeStateStatus: "BEHIND" }), /head branch is behind/],
    [open({ reviewDecision: "REVIEW_REQUIRED" }), /requires an approving review/],
  ])) {
    const settled = { ...READY, pullRequest };
    const ci = { ...settled, checkRuns: [check("CI", null)] };
    const queue = {
      ...settled,
      pullRequest: {
        ...pullRequest,
        headRefOid: OLD,
        potentialMergeCommit: merge("merge", undefined, OLD),
        mergeQueueEntry: { id: "MQ_1", state: "AWAITING_CHECKS", headCommit: { oid: MERGE_SHA } },
      },
    };
    const unknown = { ...settled, pullRequest: { ...pullRequest, mergeable: "UNKNOWN" } };
    for (const [pending, waiting] of /** @type {const} */ ([
      [ci, /1 check pending/],
      [queue, /merge queue/],
      [unknown, /computing mergeability/],
    ])) {
      const result = await watch([pending, settled], { config: null, args: ["--until", "merged"] });
      assert.equal(result.code, 6, result.out);
      assert.match(result.out, waiting);
      assert.match(verdict(result)[0], reason);
      assert.deepEqual(result.sleeps, [15_000]);
    }
  }
});

await test("the multi-PR barrier keeps each settled result and waits for all remaining targets", async () => {
  const pending = { ...READY, checkRuns: [check("CI", null)] };
  const closed = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "CLOSED" }) };
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/420", state: "MERGED" }) };
  const result = await watch([pending, closed, merged, READY], { config: null, args: ["419", "420"] });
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

await test("a slow same-host CLI read does not consume another PR's real one-second deadline", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-barrier-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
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
  const single = await run(process.execPath, [script, "419", ...args], opts);
  assert.match(single.stdout, /^MERGED/m);
  await assert.rejects(run(process.execPath, [script, "418", "419", ...args], opts), {
    code: 5,
    stdout: /pull\/418 +BLOCKED: timed out after 1 s.*\nhttps:\/\/github\.com\/fitchmultz\/pi\/pull\/419 +MERGED/,
  });
});

await test("a same-host PR reaches its deadline while its sibling's poll remains in flight", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-groups-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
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
      { WATCH_PR_CONFIG: join(temp, "watch-pr.json"), GH_HOST: "GITHUB.COM" },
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

await test("the barrier honors a reviewer deadline without polling a different PR early", async () => {
  const config = { "fitchmultz/pi": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 12 }] } };
  const stillReviewing = { ...READY, checkRuns: [check("CI", "success"), check(REVIEW, null)] };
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

await test("multi-PR timeout preserves a settled result and shared rate limits defer sibling reads", async () => {
  const pending = { ...READY, checkRuns: [check("CI", null)] };
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }) };
  const timeout = await watch([MERGED, { ...pending, pullRequest: open({ url: merged.pullRequest.url }) }], {
    config: null,
    args: ["419", "--timeout", "5"],
  });
  assert.equal(timeout.code, 5, timeout.out);
  assert.match(timeout.out, /419  BLOCKED: timed out after 5 s/);
  assert.deepEqual(
    prReads(timeout).map(({ number }) => number),
    ["418", "419"],
  );
  assert.deepEqual(timeout.sleeps, [5000]);

  const limited = { pullRequest: READY.pullRequest, fail: secondaryLimit("40") };
  const other = open({ url: "https://github.com/acme/app/pull/420", state: "CLOSED" });
  const recovered = await watch(
    {
      "gh-personal": [limited, { ...pending, pullRequest: open({ url: merged.pullRequest.url }) }, MERGED, merged],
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
    query: "commits(last:10)",
    status: 403,
    headers: { "Retry-After": seconds },
    stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)",
    body: { message: "You have exceeded a secondary rate limit." },
  };
}

await test("a successful poll after cooldown resets the shared backoff even when the rate-limited PR times out", async () => {
  const other = open({ url: "https://github.com/acme/app/pull/419" });
  const pending = { pullRequest: other, checkRuns: [check("CI", null)] };
  const merged = { pullRequest: { ...other, state: "MERGED" } };
  const result = await watch(
    [
      { pullRequest: READY.pullRequest, fail: secondaryLimit("40") },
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
});

await test("an already in-flight success cannot reset a newer shared rate limit", async () => {
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }) };
  const result = await watch(
    [{ ...MERGED, fail: secondaryLimit("40") }, merged, { ...MERGED, fail: secondaryLimit("1") }, MERGED],
    { config: null, args: ["419", "--timeout", "125"] },
  );
  assert.equal(result.code, 0, result.err + result.out);
  assert.deepEqual(result.sleeps, [40_000, 80_000]);
  assert.deepEqual(
    prReads(result).map(({ number }) => number),
    ["418", "419", "418", "418"],
  );
});

await test("the next secondary backoff uses the longest secondary Retry-After regardless of response order", async () => {
  const merged = { pullRequest: open({ url: "https://github.com/fitchmultz/pi/pull/419", state: "MERGED" }) };
  const short = secondaryLimit("10");
  const long = secondaryLimit("40");
  const primary = {
    ...long,
    headers: {
      ...long.headers,
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(Date.now() / 1000)),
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
        { ...MERGED, fail: first },
        { ...merged, fail: second },
        { ...MERGED, fail: secondaryLimit("1") },
        merged,
        MERGED,
      ],
      { config: null, args: ["419", "--timeout", "125"] },
    );
    assert.equal(result.code, 0, result.err + result.out);
    assert.deepEqual(result.sleeps, [40_000, nextWait]);
  }
});
