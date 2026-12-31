import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { parseJson } from "../test-support/source-files.mjs";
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

/** @import { CliOptions, Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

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
  const [failed, merged, closed] = objects(parseJson(json.out));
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

nodeTest("GitHub CLI routing honors config, WATCH_PR_GH, read-only calls, and strips ambient tokens", async () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  /** @type {readonly [CliOptions & { repo?: string }, string[]][]} */
  const routingCases = [
    [{}, ["gh-personal"]],
    [{ repo: "acme/app" }, ["gh-work"]],
    [{ repo: "acme/app", env: { WATCH_PR_GH: "gh-other" } }, ["gh-other"]],
    [{ config: null }, ["gh"]],
  ];
  for (const [options, expectedGh] of routingCases) {
    assert.deepEqual((await watch([state], options)).gh, expectedGh);
  }

  const sanitized = await watch([state], {
    repo: "acme/app",
    config: { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } },
    env: { GH_TOKEN: "ghp_should_be_stripped", GITHUB_TOKEN: "ghp_also_stripped" },
  });
  assert.equal(sanitized.code, 0);
  assert.deepEqual(sanitized.gh, ["gh-work"]);
  assert.ok(sanitized.calls.length > 0);
  for (const { argv, env } of sanitized.calls) {
    assert.equal(argv[0], "api");
    assert.equal(
      argv.some((arg) => /^(-X|--method|--input)$/.test(arg)),
      false,
      "every GitHub call is a read",
    );
    assert.equal(env.hasGhToken, false);
    assert.equal(env.hasGithubToken, false);
  }
});

nodeTest("watch-pr honors repo timeout precedence, --timeout overrides, interval clamping, and --help", async () => {
  const pending = { pullRequest: open(), checkRuns: [...reviewersPassed(), check("CI", null)] };
  const complete = { ...pending, checkRuns: [...reviewersPassed(), check("CI", "success")] };
  const config = {
    "*": { timeoutSeconds: 75 },
    fitchmultz: { timeoutSeconds: 60 },
    "fitchmultz/pi": { timeoutSeconds: 40 },
  };

  /** @type {readonly [string[], RegExp][]} */
  const timeoutCases = [
    [["--interval", "60"], /timed out after 40 s/],
    [["--timeout", "20"], /timed out after 20 s/],
  ];
  for (const [args, pattern] of timeoutCases) {
    const timed = await watch([pending], { config, args });
    assert.equal(timed.code, 5, timed.out);
    assert.match(verdict(timed)[0], pattern);
  }

  const unlimited = await watch([pending, complete], { config, args: ["--timeout", "0"] });
  assert.equal(unlimited.code, 0, unlimited.out);
  assert.deepEqual(unlimited.sleeps, [15_000]);

  /** @type {readonly [string[], number[]][]} */
  const intervalCases = [
    [["--interval", "5"], [10_000]],
    [[], [15_000]],
    [["--interval", "45"], [45_000]],
  ];
  for (const [args, expectedSleeps] of intervalCases) {
    const result = await watch([pending, complete], { args });
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(result.err, "");
    assert.deepEqual(result.sleeps, expectedSleeps);
  }

  const cutoff = await watch([pending, complete], { args: ["--timeout", "10"] });
  assert.equal(cutoff.code, 5, cutoff.out);
  assert.equal(verdict(cutoff)[0], "BLOCKED: timed out after 10 s; waiting for: 1 check pending");
  assert.equal(cutoff.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads"))).length, 1);

  const help = await watch([], { args: ["--help"] });
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /-h, --help/);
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
    });
    assert.equal(result.code, 0, result.out);
    const payload = parseObject(result.out);
    assert.equal(payload["verdict"], target);
    assert.equal(payload["head"], HEAD);
    assert.deepEqual(result.sleeps, untilMerged ? [15_000, 15_000, 15_000] : [15_000, 15_000]);
  });
}

nodeTest("merge state recheck caps per head, follows newer heads, and exposes #354 snapshot metadata", async () => {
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

  const before = { pullRequest: open({ headRefOid: OLD, mergeStateStatus: "BLOCKED" }), checkRuns };
  const failure = { ...blocked, checkRuns: [...checkRuns, check("build", "failure")] };
  const followed = await watch([before, blocked, failure], { args: ["--sha", OLD, "--json"] });
  assert.equal(followed.code, 4, followed.out);
  const payload = parseObject(followed.out);
  assert.equal(payload["verdict"], "BLOCKED: 1 check failed");
  assert.equal(payload["head"], HEAD);
  assert.deepEqual(followed.sleeps, [15_000, 15_000]);

  const blockedPr = open({ mergeStateStatus: "BLOCKED" });
  const explained = await watch([{ pullRequest: blockedPr, checkRuns: [...checkRuns, check("build", "failure")] }], {
    args: [],
  });
  assert.equal(explained.code, 4, explained.out);
  assert.deepEqual(explained.sleeps, []);

  const absent = await watch([{ pullRequest: blockedPr }], { args: [], config: null });
  assert.equal(absent.code, 9, absent.out);
  assert.match(verdict(absent)[0], /^UNKNOWN: no checks on this commit/);
  assert.deepEqual(absent.sleeps, [15_000], "only the ordinary wait for checks to register");

  /** @type {readonly [Poll, number, boolean | undefined][]} */
  const snapshotCases = [
    [{ pullRequest: blockedPr }, 9, true],
    [{ pullRequest: blockedPr, checkRuns: [check("CI", "failure")] }, 4, undefined],
    [{ pullRequest: open({ reviewDecision: "REVIEW_REQUIRED" }) }, 6, true],
  ];
  for (const [poll, expectedCode, expectedRecheck] of snapshotCases) {
    const snapshot = await watch([poll], { args: ["--once", "--json"], config: null });
    assert.equal(snapshot.code, expectedCode);
    assert.equal(parseObject(snapshot.out)["needsInitialCheckRecheck"], expectedRecheck);
  }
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
        thread(`packages/coding-agent/src/file-${index}.ts`, index + 1, `<b>P1</b> ${long}`, index + 1),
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
