import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_SUITE,
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciRun,
  open,
  parseObject,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { NEXT_HEAD, REVIEW, TIMED_CHECK_REVIEW, forcePush, priorReads } from "./fixtures/watch-pr-review-history.mjs";

const TIMED_TEXT_REVIEW = {
  name: "Greptile",
  author: "greptile-apps[bot]",
  verdict: "Confidence Score: (\\d+/\\d+)",
  pass: "5/5",
  commit: "/commit/([0-9a-f]{40})",
  timeoutSeconds: 60,
};

nodeTest("the selected stale-check deadline honors reviewer config without preempting other checks", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const snapshot = {
    ...ready,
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

  const pending = { ...snapshot, checkRuns: [check("CI", null)] };
  for (const checkArgs of [[], ["--check", REVIEW, "--check", "CI"]]) {
    const finished = { ...snapshot, checkRuns: [check("CI", "success"), check(REVIEW, "success")] };
    const result = await watch([pending, pending, finished], {
      args: ["--interval", "60", "--timeout", "200", ...checkArgs],
      config,
    });
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.sleeps, [60_000, 60_000]);
  }
});

nodeTest("selected stale checks honor the longest matching reviewer cap, like normal readiness", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const name = `CI / ${REVIEW}`;
  const snapshot = {
    ...ready,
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

nodeTest("stale reviewer deadlines use all verified workflow identities, regardless of check ID", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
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

  for (const [fastId, slowId] of /** @type {const} */ ([
    [20, 10],
    [10, 20],
  ])) {
    const stale = {
      ...ready,
      forcePushes: [forcePush(OLD, HEAD, 1)],
      checkRunsBySha: {
        [OLD]: [
          { ...fastCheck, id: fastId },
          { ...slowCheck, id: slowId },
        ],
      },
      runsBySha: { [OLD]: runs },
    };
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

nodeTest("any pending verified match refreshes a due stale selector regardless of check ID", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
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
  const onHead = { ...ready, checkRuns: [passed, completed, late], runs };
  const priorPath = `repos/fitchmultz/pi/commits/${OLD}/check-runs?per_page=100`;
  for (const [passedId, pendingId] of [
    [20, 10],
    [10, 20],
  ]) {
    const first = {
      ...ready,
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
    assert.equal(broad.code, 0, broad.out);
    assert.equal(
      broad.sleeps.reduce((sum, duration) => sum + duration, 0),
      60_000,
    );
    assert.equal(broad.calls.filter(({ argv }) => argv[1] === priorPath).length, 2);
  }
});

nodeTest(
  "a verified stale workflow check caps its unqualified required context but cannot cover another workflow",
  async () => {
    const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
    const name = `CI / ${REVIEW}`;
    const snapshot = {
      ...ready,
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
  },
);

nodeTest(
  "the earlier deadline wins when an in-flight check poll oversteps the stale cap and overall timeout",
  async () => {
    const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
    const snapshot = {
      ...ready,
      forcePushes: [forcePush(OLD, HEAD, 1)],
      checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
    };
    const delayed = { ...snapshot, latency: { endpoint: `/commits/${HEAD}/check-runs`, milliseconds: 30_000 } };
    const config = { "*": { reviewers: [{ name: REVIEW, check: REVIEW, timeoutSeconds: 45 }] } };
    for (const checkArgs of [[], ["--check", REVIEW]]) {
      for (const [interval, timeout, exitCode, sleep] of /** @type {const} */ ([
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
    }
  },
);

nodeTest("an expired reviewer cap wins over the first-look grace for unregistered checks", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const config = { "*": { reviewers: [{ ...TIMED_TEXT_REVIEW, timeoutSeconds: 25 }] } };
  for (const [milliseconds, timeout, exitCode] of /** @type {const} */ ([
    [26_000, "40", 9],
    [41_000, "40", 9],
    [26_000, "25", 5],
  ])) {
    const snapshot = {
      ...ready,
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

nodeTest("a returning head gets a fresh reviewer window after moving away", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const firstPush = forcePush(OLD, HEAD, 1);
  const moved = forcePush(HEAD, NEXT_HEAD, 2);
  const returned = forcePush(NEXT_HEAD, HEAD, 3);
  const first = {
    ...ready,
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

nodeTest(
  "a snapshot carries the last timed reviewer cap when stale check evidence is among the only waits",
  async () => {
    const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
    const snapshot = {
      ...ready,
      forcePushes: [forcePush(OLD, HEAD, 1)],
      checkRunsBySha: { [OLD]: [check(REVIEW, "success")] },
    };
    const reviewers = [TIMED_CHECK_REVIEW, TIMED_TEXT_REVIEW];
    const config = { "*": { reviewers } };
    const onceArgs = ["--once", "--json"];
    const once = await watch([snapshot], { config, args: onceArgs });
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
      pullRequest: open({ mergeQueueEntry: { id: "MQ_1", state: "AWAITING_CHECKS", headCommit: { oid: NEXT_HEAD } } }),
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
  },
);

for (const [gate, running, reviewers, cap, reason] of /** @type {const} */ ([
  ["silent text", false, [TIMED_TEXT_REVIEW], 60, /no review found/],
  ["unregistered check", false, [TIMED_CHECK_REVIEW], 45, /not started on abe04d4/],
  ["running check", true, [TIMED_CHECK_REVIEW], 45, /running on abe04d4/],
  ["mixed timed", true, [TIMED_CHECK_REVIEW, TIMED_TEXT_REVIEW], 60, /no review found/],
])) {
  nodeTest(`a snapshot carries the ${gate} reviewer cap without a prior result`, async () => {
    const snapshot = {
      pullRequest: open(),
      checkRuns: [check("CI", "success"), ...(running ? [check(REVIEW, null)] : [])],
    };
    const config = { "*": { reviewers } };
    const once = await watch([snapshot], { config, args: ["--once", "--json"] });
    assert.equal(once.code, 5, once.out);
    const fields = parseObject(once.out);
    assert.match(String(fields["reason"]), reason);
    assert.equal(fields["staleCheckTimeoutSeconds"], cap);
    const watched = await watch([snapshot], { config, args: ["--interval", "120", "--timeout", "90"] });
    assert.equal(watched.code, 9, watched.out);
    assert.deepEqual(watched.sleeps, [cap * 1000]);
  });
}

nodeTest("timed check reviewers leave draft and selected current-check waits uncapped", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const config = { "*": { reviewers: [TIMED_CHECK_REVIEW] } };
  const onceArgs = ["--once", "--json"];
  const runningReview = { ...ready, checkRuns: [...ready.checkRuns, check(REVIEW, null)] };
  const draft = { ...runningReview, pullRequest: open({ isDraft: true }) };
  const running = await watch([draft], { config, args: onceArgs });
  assert.equal(running.code, 5, running.out);
  assert.ok(!("staleCheckTimeoutSeconds" in parseObject(running.out)));

  for (const snapshot of [ready, runningReview]) {
    const selected = await watch([snapshot], { config, args: [...onceArgs, "--check", REVIEW] });
    assert.equal(selected.code, 5, selected.out);
    assert.ok(!("staleCheckTimeoutSeconds" in parseObject(selected.out)));
  }
});
