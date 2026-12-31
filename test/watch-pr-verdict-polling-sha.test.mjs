import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  CURSOR,
  DURABLE,
  HEAD,
  OLD,
  check,
  open,
  parseObject,
  reviewersPassed,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { CliCall } from "../test-support/watch-pr-verdict-fixtures.mjs" */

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

  for (const invalidSha of ["zzzzzzz", "head"]) {
    assert.equal((await watch([{ pullRequest: open() }], { args: ["--sha", invalidSha] })).code, 64);
  }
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

nodeTest("--sha HEAD resolves once from the invoking git worktree and preserves remote-only usage", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-sha-head-"));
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

  const repoDir = join(temp.path, "repo");
  const nonGitDir = join(temp.path, "no-git");
  mkdirSync(nonGitDir);
  git(temp.path, ["init", repoDir]);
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

  for (const args of [["--sha", localHead.slice(0, 7), "--once"], ["--once"]]) {
    assert.equal((await watch([landed], { args, subprocess: true, cwd: nonGitDir })).code, 0);
  }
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
