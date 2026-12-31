import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_SUITE,
  HEAD,
  OLD,
  check,
  ciRun,
  defined,
  objects,
  open,
  parseObject,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { NEXT_HEAD, REVIEW, TIMED_CHECK_REVIEW, forcePush, priorReads } from "./fixtures/watch-pr-review-history.mjs";

/** @param {number} n */
const historySha = (n) => n.toString(16).padStart(2, "0").repeat(20);

nodeTest("the newest historical match is reported and terminal evidence is read once", async () => {
  const snapshot = {
    pullRequest: open(),
    checkRuns: [check("CI", "success")],
    commits: [NEXT_HEAD, OLD, HEAD],
    checkRunsBySha: { [OLD]: [check(REVIEW, "success")], [NEXT_HEAD]: [check(REVIEW, "failure")] },
  };
  const result = await watch([snapshot], {
    config: { "*": { reviewers: [{ ...TIMED_CHECK_REVIEW, timeoutSeconds: 2400 }] } },
    args: ["--interval", "120", "--timeout", "1000"],
  });
  assert.equal(result.code, 9, result.out);
  assert.match(result.out, /success on 11a9aa0, not on abe04d4/);
  assert.match(result.out, /no review on abe04d4 after 300 s \(timeout 300 s;/);
  assert.deepEqual(priorReads(result), [OLD]);

  const once = await watch([snapshot], {
    config: { "*": { reviewers: [{ name: REVIEW, check: REVIEW }] } },
    args: ["--once", "--json"],
  });
  assert.equal(once.code, 5, once.out);
  const fields = parseObject(once.out);
  const reviewer = defined(objects(fields["reviewers"])[0]);
  assert.equal(fields["staleCheckTimeoutSeconds"], 300);
  assert.equal(reviewer["staleHead"], OLD);
});

nodeTest("a transient historical check read is retried on the next poll", async () => {
  const snapshot = {
    pullRequest: open(),
    checkRuns: [check("CI", "success")],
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

nodeTest("historical checks select the newest rerun across all pages", async () => {
  const older = check(REVIEW, "failure", 1);
  const latest = check(REVIEW, "success", 2);
  const snapshot = {
    pullRequest: open(),
    checkRuns: [check("CI", "success")],
    commits: [OLD, HEAD],
    checkRunPagesBySha: {
      [OLD]: [
        [older, ...Array.from({ length: 99 }, (_, index) => check(`Other ${String(index)}`, "success"))],
        [latest],
      ],
    },
  };
  const paginated = await watch([snapshot], { args: ["--once", "--check", REVIEW] });
  assert.equal(paginated.code, 5, paginated.out);
  assert.match(paginated.out, /Review bot: success on 11a9aa0, not on abe04d4/);
  assert.doesNotMatch(paginated.out, /Review bot: failure on 11a9aa0/);
});

nodeTest("prior reads are lazy, deduplicated, and tolerate deleted commits", async () => {
  const shas = [1, 2, 3, 4, 5, 6, 7].map((id) => id.toString().repeat(40));
  const latest = defined(shas.at(-1));
  const config = { "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 900 }] } };
  const snapshot = { pullRequest: open(), checkRuns: [check("CI", "success")], commits: [...shas, latest, HEAD] };
  const current = await watch([{ ...snapshot, checkRuns: [...snapshot.checkRuns, check(REVIEW, null)] }], { config });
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

nodeTest("a cold snapshot prefers the recent commit over the older force-push tip after a regular push", async () => {
  const immediate = historySha(1);
  const result = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check("CI", "success")],
        commits: [NEXT_HEAD, immediate, HEAD],
        forcePushes: [forcePush(OLD, NEXT_HEAD, 1)],
        checkRunsBySha: {
          [NEXT_HEAD]: [check(REVIEW, "failure")],
          [immediate]: [check(REVIEW, "success")],
        },
      },
    ],
    { args: ["--once", "--check", REVIEW] },
  );
  assert.equal(result.code, 5, result.out);
  assert.match(result.out, /success on 0101010, not on abe04d4/);
  assert.deepEqual(priorReads(result), [immediate]);
});

nodeTest(
  "a fast-forward after a force push keeps the newly displaced tip ahead of an observed older head",
  async () => {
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
  },
);

nodeTest("a second force push preserves intervening observed checks ahead of the previous force-push tip", async () => {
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
      pullRequest: open(),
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
  }
});

nodeTest("cold and warm readers prefer the force-push tip when it falls off the recent commit window", async () => {
  const commits = Array.from({ length: 11 }, (_, index) => historySha(index + 1));
  const heads = [NEXT_HEAD, ...commits, HEAD];
  const snapshot = {
    pullRequest: open(),
    checkRuns: [check("CI", "success")],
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
  for (const result of [cold, warm]) {
    assert.equal(result.code, 5, result.out);
    assert.match(result.out, /success on c123456, not on abe04d4/);
  }
});

nodeTest("a late older result can supersede terminal stale evidence without re-reading the terminal tip", async () => {
  const [primary, sooner, later, terminal] = [1, 2, 3, 4].map(historySha);
  const fallback = defined(terminal);
  const late = defined(later);
  const snapshot = {
    pullRequest: open(),
    checkRuns: [check("CI", "success")],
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
  const [cold, ...warm] = byPoll;
  assert.ok(defined(cold).includes(fallback));
  assert.ok(warm.some((shas) => shas.includes(late)));
  assert.ok(warm.every((shas) => !shas.includes(fallback)));
  assert.deepEqual(warm.at(-1), []);
});

nodeTest("a moved head invalidates a cached predecessor miss before the usual refresh interval", async () => {
  const result = await watch(
    [
      { pullRequest: open(), checkRuns: [check("CI", "success")], forcePushes: [forcePush(OLD, HEAD, 1)] },
      {
        pullRequest: open({ headRefOid: NEXT_HEAD }),
        checkRuns: [check("CI", "success")],
        forcePushes: [forcePush(HEAD, OLD, 2), forcePush(OLD, NEXT_HEAD, 3)],
        checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
      },
      {
        pullRequest: open({ headRefOid: NEXT_HEAD }),
        checkRuns: [check(REVIEW, "success")],
      },
    ],
    { args: ["--check", REVIEW, "--interval", "10", "--timeout", "30"] },
  );
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /success on 11a9aa0, not on c123456/);
});

nodeTest(
  "cold snapshots find a dropped tip with a verified workflow or status after several force pushes",
  async () => {
    const shas = Array.from({ length: 6 }, (_, id) => String(id + 1).repeat(40));
    const newer = defined(shas.at(-1));
    const events = shas.map((sha, id) => forcePush(sha, shas[id + 1] ?? HEAD, id + 2));
    const snapshot = {
      pullRequest: open(),
      checkRuns: [check("CI", "success")],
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
    });
    assert.equal(result.code, 5, result.out);
    const fields = parseObject(result.out);
    assert.equal(fields["state"], "OPEN");
    assert.match(String(fields["reason"]), /CI \/ Review bot: success on 11a9aa0, not on abe04d4/);
    assert.match(String(fields["reason"]), /Review status: pending on 11a9aa0, not on abe04d4/);
    assert.equal(fields["staleCheckTimeoutSeconds"], 300);
    assert.deepEqual(priorReads(result), [...shas.toReversed(), OLD]);
  },
);

nodeTest("a late prior status is refreshed and a check on the current head takes precedence", async () => {
  const path = `repos/fitchmultz/pi/commits/${OLD}/status?per_page=100`;
  const snapshot = {
    pullRequest: open(),
    checkRuns: [check("CI", "success")],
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
  assert.deepEqual(
    result.calls
      .filter(({ argv }) => argv[1] === path)
      .map(({ argv }) => argv.find((arg) => arg.startsWith("If-None-Match: "))),
    [undefined, 'If-None-Match: "empty"', 'If-None-Match: "empty"', 'If-None-Match: "pending"'],
  );
});

nodeTest("a long force-push history revalidates older tips without refetching them all each poll", async () => {
  const commits = Array.from({ length: 9 }, (_, index) => historySha(index + 1));
  const forcePushes = Array.from({ length: 10 }, (_, index) =>
    forcePush(historySha(index * 2 + 10), historySha(index * 2 + 11), index + 1),
  );
  const history = Array.from({ length: 29 }, (_, index) => historySha(index + 1));
  const etag = '"empty"';
  const restEtags = Object.fromEntries(
    history.map((sha) => [`repos/fitchmultz/pi/commits/${sha}/check-runs?per_page=100`, etag]),
  );
  const result = await watch([{ pullRequest: open(), commits: [...commits, HEAD], forcePushes, restEtags }], {
    args: ["--check", REVIEW, "--interval", "60", "--timeout", "1800"],
  });
  assert.equal(result.code, 5, result.out);
  const [cold, ...warm] = Map.groupBy(result.calls, (call) => call.at).values();
  assert.deepEqual(new Set(priorReads({ calls: defined(cold) })), new Set(history));
  assert.ok(warm.every((calls) => priorReads({ calls }).length <= 2));
  assert.deepEqual(new Set(priorReads({ calls: warm.flat() })), new Set(history));
  assert.ok(warm.flat().some(({ argv }) => argv.includes(`If-None-Match: ${etag}`)));
});
