import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  defined,
  object,
  objects,
  open,
  parseObject,
  reviewersPassed,
  runThreads,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { piReadyState, richThread } from "./fixtures/watch-pr-threads.mjs";

const PI_PR_URL = "https://github.com/fitchmultz/pi/pull/418";
const ACME_PR_URL = "https://github.com/acme/app/pull/418";

/**
 * @param {{
 *   id: string,
 *   databaseId: string,
 *   author: { __typename?: string, login: string },
 *   body: string,
 *   commit?: string,
 *   originalCommit?: string,
 *   createdAt?: string,
 *   outdated?: boolean,
 *   prUrl?: string,
 * }} options
 */
function threadComment({
  id,
  databaseId,
  author,
  body,
  commit = HEAD,
  originalCommit = commit,
  createdAt = "2026-11-20T01:00:00Z",
  outdated = false,
  prUrl = PI_PR_URL,
}) {
  return {
    id,
    fullDatabaseId: databaseId,
    commit: { oid: commit },
    originalCommit: { oid: originalCommit },
    author,
    body,
    url: `${prUrl}#discussion_r${databaseId}`,
    createdAt,
    outdated,
  };
}

/**
 * @param {string} id
 * @param {unknown[]} comments
 */
function resolvedThread(id, comments) {
  return {
    id,
    isResolved: true,
    isOutdated: false,
    path: "app/auth.ts",
    line: 88,
    originalLine: 88,
    rootComment: { nodes: [comments[0]] },
    comments: { totalCount: comments.length, nodes: comments },
  };
}

nodeTest(
  "unresolved review threads surface head vs original commit SHA and severity in watch-pr with one GraphQL query",
  async () => {
    const headThread = richThread({
      id: "PRRT_head",
      path: "app/auth.ts",
      line: 88,
      comments: [
        threadComment({
          id: "PRRC_1",
          databaseId: "1001",
          author: { login: "tars-reviewer" },
          body: "[blocks] Missing tenant check before lookup",
        }),
      ],
    });
    const olderThread = richThread({
      id: "PRRT_older",
      isOutdated: true,
      path: "app/rate.ts",
      line: null,
      originalLine: 210,
      comments: [
        threadComment({
          id: "PRRC_2",
          databaseId: "1002",
          // Even if GitHub slid commit.oid to HEAD, originalCommit reflects where it was authored.
          commit: HEAD,
          originalCommit: OLD,
          author: { login: "cursor" },
          body: "<!-- CURSOR_AUTOMATION_ID: abc -->\n**Medium: Rate-limit wait floors on interval**",
          createdAt: "2026-11-19T23:00:00Z",
          outdated: true,
        }),
      ],
    });

    const result = await watch([
      {
        pullRequest: open(),
        checkRuns: reviewersPassed(),
        threads: [headThread, olderThread],
      },
    ]);
    assert.equal(result.code, 3, result.out);
    assert.ok(result.lines.length <= 20);
    assert.ok(Buffer.byteLength(result.out) <= 2048);

    const authLine = defined(result.lines.find((line) => line.includes("app/auth.ts:88")));
    assert.match(authLine, new RegExp(`@tars-reviewer.*${HEAD.slice(0, 7)} head.*blocks`));
    assert.match(authLine, /Missing tenant check before lookup/);

    const rateLine = defined(result.lines.find((line) => line.includes("app/rate.ts:210")));
    assert.match(rateLine, new RegExp(`@cursor.*${OLD.slice(0, 7)} older.*outdated.*medium`));
    assert.match(rateLine, /Rate-limit wait floors on interval/);
    assert.doesNotMatch(rateLine, /CURSOR_AUTOMATION_ID/);

    // Verify a single reviewThreads GraphQL query requests the required fields.
    const threadQueries = result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
    assert.equal(threadQueries.length, 1);
    const queryArg = defined(threadQueries[0]).argv.find((arg) => arg.startsWith("query="));
    assert.ok(queryArg !== undefined);
    for (const field of [
      /\brootComment\s*:\s*comments\s*\(\s*first\s*:\s*1\s*\)/,
      /\bcomments\s*\(\s*last\s*:\s*\d+\s*\)/,
      /\btotalCount\b/,
      /\boriginalCommit\s*\{\s*oid\s*\}/,
      /\bisOutdated\b/,
    ]) {
      assert.match(queryArg, field);
    }
  },
);

nodeTest("pr-threads --list routes through repo config, strips env tokens, and filters resolved threads", async () => {
  const pollState = {
    pullRequest: open({ url: ACME_PR_URL }),
    threads: [
      richThread({
        id: "PRRT_open_1",
        path: "src/server.ts",
        line: 54,
        comments: [
          threadComment({
            id: "PRRC_10",
            databaseId: "2010",
            author: { login: "tars-reviewer" },
            body: "`fix-if-cheap`: extract repeated header parser",
            createdAt: "2026-11-20T02:00:00Z",
            prUrl: ACME_PR_URL,
          }),
          threadComment({
            id: "PRRC_11",
            databaseId: "2011",
            author: { login: "dev" },
            body: "Will clean up in next push.",
            createdAt: "2026-11-20T02:05:00Z",
            prUrl: ACME_PR_URL,
          }),
        ],
      }),
      richThread({
        id: "PRRT_resolved_1",
        isResolved: true,
        isOutdated: true,
        path: "src/old.ts",
        line: 12,
        comments: [
          threadComment({
            id: "PRRC_12",
            databaseId: "2012",
            commit: OLD,
            author: { login: "cursor" },
            body: "Nit: typo in log message",
            createdAt: "2026-11-19T22:00:00Z",
            outdated: true,
            prUrl: ACME_PR_URL,
          }),
        ],
      }),
    ],
  };

  const listed = await runThreads([pollState], {
    args: [ACME_PR_URL, "--list"],
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
  });
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.gh, ["gh-work"]);
  assert.ok(listed.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  assert.match(listed.out, /unresolved threads: 1/);
  assert.match(
    listed.out,
    new RegExp(`PRRT_open_1.*src/server\\.ts:54.*@tars-reviewer.*${HEAD.slice(0, 7)}.*head.*fix-if-cheap`),
  );
  assert.match(listed.out, new RegExp(`${ACME_PR_URL}#discussion_r2010`));
  assert.doesNotMatch(listed.out, /PRRT_resolved_1/);

  const listedJson = await runThreads([pollState], {
    args: ["418", "--repo", "acme/app", "--list", "--all", "--json"],
  });
  assert.equal(listedJson.code, 0, listedJson.err);
  const payload = parseObject(listedJson.out);
  const listedThreads = objects(payload["threads"]);
  assert.equal(payload["unresolvedCount"], 1);
  assert.equal(listedThreads.length, 2);
  assert.equal(defined(listedThreads[0])["id"], "PRRT_open_1");
  assert.equal(defined(listedThreads[0])["severity"], "fix-if-cheap");
  assert.equal(defined(listedThreads[0])["databaseId"], "2010");
  assert.equal(defined(listedThreads[1])["isResolved"], true);
  assert.equal(defined(listedThreads[1])["severity"], "nit");
});

function resolvedThreadSeeds() {
  return {
    rootGreptile: threadComment({
      id: "PRRC_root_1",
      databaseId: "3001",
      commit: OLD,
      author: { __typename: "Bot", login: "greptile-apps" },
      body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Stale root finding on older commit.',
      outdated: true,
    }),
    authorResolveReply: threadComment({
      id: "PRRC_author_1",
      databaseId: "3002",
      commit: OLD,
      author: { __typename: "User", login: "fitchmultz" },
      body: "Fixed in 11a9aa0.",
      createdAt: "2026-11-20T01:05:00Z",
      outdated: true,
    }),
    tarsBlocksReply: threadComment({
      id: "PRRC_tars_1",
      databaseId: "3003",
      author: { __typename: "Bot", login: "tars-reviewer" },
      body: "**blocks · high**\nStill missing authorization check on workspace lookup.",
      createdAt: "2026-11-20T01:15:00Z",
    }),
  };
}

nodeTest(
  "resolved threads with newer non-author severity or human replies surface in watch-pr and pr-threads --list",
  async () => {
    const { rootGreptile, authorResolveReply, tarsBlocksReply } = resolvedThreadSeeds();

    const resurfacedCases = [
      {
        id: "PRRT_tars_resurfaced",
        reply: tarsBlocksReply,
        expectedWatch: /@tars-reviewer.*resolved, new reply.*blocks.*Still missing authorization check/,
        checkList: true,
      },
      {
        id: "PRRT_greptile_resurfaced",
        reply: threadComment({
          id: "PRRC_greptile_2",
          databaseId: "3004",
          author: { __typename: "Bot", login: "greptile-apps" },
          body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Same bug remains on line 88.',
          createdAt: "2026-11-20T01:16:00Z",
        }),
        expectedWatch: /@greptile-apps.*resolved, new reply.*p1.*Same bug remains on line 88/,
        checkList: false,
      },
      {
        id: "PRRT_human_resurfaced",
        reply: threadComment({
          id: "PRRC_human_1",
          databaseId: "3007",
          author: { __typename: "User", login: "teammate" },
          body: "Hold on — what if workspaceId is undefined for personal accounts?",
          createdAt: "2026-11-20T01:30:00Z",
        }),
        expectedWatch: /@teammate.*resolved, new reply.*what if workspaceId is undefined/,
        checkList: false,
      },
    ];

    for (const { id, reply, expectedWatch, checkList } of resurfacedCases) {
      const thread = resolvedThread(id, [rootGreptile, authorResolveReply, reply]);
      const state = { ...piReadyState(), threads: [thread] };
      const blocked = await watch([state]);
      assert.equal(blocked.code, 3, blocked.out);
      assert.match(defined(blocked.lines[0]), /BLOCKED: 1 resolved review thread with a new reply/);
      assert.match(blocked.out, expectedWatch);
      assert.doesNotMatch(blocked.out, /Stale root finding/);

      if (checkList) {
        const listed = await runThreads([state], { args: ["418", "--repo", "fitchmultz/pi", "--list"] });
        assert.equal(listed.code, 0, listed.err);
        assert.match(listed.out, /unresolved threads: 0 \(\+1 resolved with new reply\)/);
        assert.match(listed.out, new RegExp(`${id}.*@tars-reviewer.*blocks.*resolved, new reply`));
        assert.match(listed.out, new RegExp(`${PI_PR_URL}#discussion_r3003`));
        assert.doesNotMatch(listed.out, /Stale root finding/);

        const listedJson = await runThreads([state], { args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"] });
        assert.equal(listedJson.code, 0, listedJson.err);
        const payload = parseObject(listedJson.out);
        const listedThreads = objects(payload["threads"]);
        assert.equal(payload["unresolvedCount"], 0);
        assert.equal(payload["resurfacedCount"], 1);
        assert.equal(listedThreads.length, 1);
        assert.equal(defined(listedThreads[0])["hasNewReply"], true);
        assert.equal(object(defined(listedThreads[0])["latestComment"])["id"], "PRRC_tars_1");
      }
    }
  },
);

nodeTest("resolved threads clear after a PR-author reply and ignore polite bot confirmations", async () => {
  const { rootGreptile, authorResolveReply, tarsBlocksReply } = resolvedThreadSeeds();
  const authorClearedReply = threadComment({
    id: "PRRC_author_2",
    databaseId: "3005",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Added the workspace authorization check in abe04d4.",
    createdAt: "2026-11-20T01:20:00Z",
  });
  const politeBotReply = threadComment({
    id: "PRRC_bot_ok",
    databaseId: "3006",
    author: { __typename: "Bot", login: "greptile-apps" },
    body: "> **blocks · high** Still missing authorization check.\n\nLooks good now — verified fixed!",
    createdAt: "2026-11-20T01:25:00Z",
  });

  const clearedCases = [
    resolvedThread("PRRT_tars_resurfaced", [rootGreptile, authorResolveReply, tarsBlocksReply, authorClearedReply]),
    resolvedThread("PRRT_bot_ok", [rootGreptile, authorResolveReply, politeBotReply]),
  ];

  for (const thread of clearedCases) {
    const state = { ...piReadyState(), threads: [thread] };
    const watched = await watch([state]);
    assert.equal(watched.code, 0, watched.out);
    assert.equal(watched.lines[0], "READY");

    const listed = await runThreads([state], { args: ["418", "--repo", "fitchmultz/pi", "--list"] });
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /^unresolved threads: 0$/m);
    assert.doesNotMatch(listed.out, new RegExp(thread.id));
  }
});
