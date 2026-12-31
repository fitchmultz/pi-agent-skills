import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  defined,
  object,
  objects,
  open,
  parseObject,
  runThreads,
  stringValue,
  thread,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { PullRequest } from "../test-support/watch-pr-verdict-fixtures.mjs" */

const ACME_PR = { number: 418, repository: { nameWithOwner: "acme/app" } };
const LEGACY_THREAD = "MDIzOlB1bGxSZXF1ZXN0UmV2aWV3VGhyZWFkMQ==";
const LEGACY_COMMENT = "MDEyOklzc3VlQ29tbWVudDE=";

/**
 * @param {string[]} ids
 * @param {string} [repo]
 */
function dispositionTarget(ids, repo = "acme/app") {
  return {
    pullRequest: { number: 418, repository: { nameWithOwner: repo } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  };
}

function ownedPollState() {
  const inline = { __typename: "PullRequestReviewThread", pullRequest: ACME_PR };
  return {
    pullRequest: open({ url: "https://github.com/acme/app/pull/418" }),
    threads: [thread("src/server.ts", 54, "`fix-if-cheap`: extract repeated header parser")],
    dispositions: {
      PRRT_open_1: [inline],
      [LEGACY_THREAD]: [inline],
      [LEGACY_COMMENT]: [{ __typename: "IssueComment", pullRequest: ACME_PR }],
      PRRT_other_pr: [{ pullRequest: { number: 419, repository: { nameWithOwner: "acme/app" } } }],
      PRRT_other_repo: [{ pullRequest: { number: 418, repository: { nameWithOwner: "other/repo" } } }],
    },
  };
}

nodeTest("pr-threads --reply and --resolve route safely, preserve shell literals, and handle legacy IDs", async () => {
  const replyText = 'Fixed in `abc1234` — safe against $(whoami) and "$HOME".\n\nSecond line.';
  const replied = await runThreads([ownedPollState()], {
    args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--resolve", "PRRT_open_1"],
    bodyFileContent: replyText,
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
  });
  assert.equal(replied.code, 0, replied.err);
  assert.deepEqual(replied.gh, ["gh-work"]);
  assert.ok(replied.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  assert.equal(replied.calls.length, 3);
  assert.ok(defined(replied.calls[0]).argv.some((arg) => /\bnode\s*\(\s*id\s*:\s*\$\w+\s*\)/.test(arg)));
  assert.ok(defined(replied.calls[1]).argv.includes("threadId=PRRT_open_1"));
  assert.ok(defined(replied.calls[1]).argv.includes(`body=${replyText}`));
  assert.ok(defined(replied.calls[2]).argv.some((arg) => arg.includes("resolveReviewThread")));
  assert.match(replied.out, /^replied: PRRT_open_1 -> /m);
  assert.match(replied.out, /^resolved: PRRT_open_1$/m);

  // With --list --json, action confirmations go to stderr so stdout stays valid JSON.
  const repliedJson = await runThreads([ownedPollState()], {
    args: ["418", "--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--list", "--json"],
    bodyFileContent: replyText,
  });
  assert.equal(repliedJson.code, 0, repliedJson.err);
  assert.equal(parseObject(repliedJson.out)["unresolvedCount"], 1);
  assert.match(repliedJson.err, /^replied: PRRT_open_1 -> /m);

  // --body-file - reads reply text verbatim from stdin.
  const stdinReply = await runThreads([ownedPollState()], {
    args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "-"],
    input: "Reply from stdin\n",
    subprocess: true,
  });
  assert.equal(stdinReply.code, 0, stdinReply.err);
  assert.ok(defined(stdinReply.calls[1]).argv.includes("body=Reply from stdin\n"));

  // Legacy base64 node IDs dispatch by __typename and refuse --reply on issue comments.
  const legacy = await runThreads([ownedPollState()], {
    args: ["--repo", "acme/app", "--reply", LEGACY_THREAD, "--body-file", "$BODY_FILE", "--resolve", LEGACY_COMMENT],
    bodyFileContent: "Fixed",
  });
  assert.equal(legacy.code, 0, legacy.err);
  assert.ok(defined(legacy.calls[0]).argv.some((arg) => arg.includes("__typename")));
  assert.ok(defined(legacy.calls[2]).argv.includes(`threadId=${LEGACY_THREAD}`));
  assert.ok(defined(legacy.calls[3]).argv.includes(`subjectId=${LEGACY_COMMENT}`));

  const invalidReply = await runThreads([ownedPollState()], {
    args: ["--repo", "acme/app", "--reply", LEGACY_COMMENT, "--body-file", "$BODY_FILE"],
    bodyFileContent: "hi",
  });
  assert.equal(invalidReply.code, 7, invalidReply.err);
  assert.equal(invalidReply.calls.length, 1, "must not reply to an issue comment");
});

nodeTest(
  "pr-threads single-target actions refuse wrong ownership, unconfirmed resolves, and invalid usage",
  async () => {
    const refusalCases = [
      {
        name: "wrong PR refused before mutating",
        poll: ownedPollState(),
        args: [
          "418",
          "--repo",
          "acme/app",
          "--reply",
          "PRRT_other_pr",
          "--body-file",
          "$BODY_FILE",
          "--resolve",
          "PRRT_other_pr",
        ],
        bodyFileContent: "Fixed",
        expectedError: /PRRT_other_pr is not on the selected pull request/,
        expectedCalls: 1,
      },
      {
        name: "wrong second target preflights both before mutating either",
        poll: ownedPollState(),
        args: [
          "418",
          "--repo",
          "acme/app",
          "--reply",
          "PRRT_open_1",
          "--body-file",
          "$BODY_FILE",
          "--resolve",
          "PRRT_other_pr",
        ],
        bodyFileContent: "Fixed",
        expectedError: /PRRT_other_pr is not on the selected pull request/,
        expectedCalls: 2,
      },
      {
        name: "wrong repository refused before mutating",
        poll: ownedPollState(),
        args: ["--repo", "acme/app", "--resolve", "PRRT_other_repo"],
        bodyFileContent: undefined,
        expectedError: /PRRT_other_repo is not on the selected repository/,
        expectedCalls: 1,
      },
      {
        name: "unconfirmed resolution exits 7",
        poll: { ...ownedPollState(), resolveConfirmed: false },
        args: ["--repo", "acme/app", "--resolve", "PRRT_open_1"],
        bodyFileContent: undefined,
        expectedError: /did not confirm resolution/,
        expectedCalls: 2,
      },
    ];

    for (const { name, poll, args, bodyFileContent, expectedError, expectedCalls } of refusalCases) {
      const result = await runThreads([poll], { args, ...(bodyFileContent !== undefined ? { bodyFileContent } : {}) });
      assert.equal(result.code, 7, name);
      assert.match(result.err, expectedError, name);
      assert.equal(result.calls.length, expectedCalls, name);
    }

    /** @type {Array<{ args: string[], bodyFileContent?: string }>} */
    const invalidUsageCases = [
      { args: ["--repo", "acme/app", "--resolve", " "] },
      { args: ["--repo", "acme/app", "--reply", "PRRT_open_1"] },
      { args: ["--repo", "acme/app", "--body-file", "$BODY_FILE"], bodyFileContent: "hi" },
      { args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE"], bodyFileContent: "   \n" },
      { args: ["--repo", "acme/app", "--list"] },
    ];

    for (const options of invalidUsageCases) {
      const result = await runThreads([], options);
      assert.equal(result.code, 64, JSON.stringify(options.args));
      assert.equal(result.calls.length, 0, JSON.stringify(options.args));
    }
  },
);

nodeTest("pr-threads --batch preserves order and blocks raced, stale, cross-PR, and missing targets", async () => {
  const poll = {
    pullRequest: open(),
    dispositions: {
      PRRT_fixed: [dispositionTarget(["PRRC_root"]), dispositionTarget(["PRRC_root", "PRRC_reply_1"])],
      PRRT_raced: [dispositionTarget(["PRRC_root"]), dispositionTarget(["PRRC_reviewer", "PRRC_reply_1"])],
      PRRT_stale: [dispositionTarget(["PRRC_root", "PRRC_new"])],
      PRRT_elsewhere: [dispositionTarget(["PRRC_root"], "acme/other")],
      IC_flag: [dispositionTarget([])],
    },
  };
  const body = "Fixed `foo` without expanding $(whoami).\n";
  const result = await runThreads([poll], {
    args: ["--pr", "418", "--repo", "acme/app", "--batch", "$INPUT_FILE"],
    inputFile: {
      items: [
        { id: "PRRT_fixed", bodyFile: "$BODY_FILE", resolve: true, expectedLatestCommentId: "PRRC_root" },
        { id: "PRRT_raced", body, resolve: true },
        { id: "PRRT_stale", resolve: true, expectedLatestCommentId: "PRRC_root" },
        { id: "PRRT_elsewhere", body },
        { id: "IC_flag", resolve: true },
      ],
    },
    bodyFileContent: body,
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked" },
  });
  assert.equal(result.code, 7, result.err);
  const items = objects(parseObject(result.out)["items"]);
  assert.deepEqual(
    items.map(({ status }) => status),
    ["ok", "partial", "blocked", "blocked", "ok"],
  );
  assert.equal(defined(items[0])["resolved"], true);
  assert.equal(object(defined(items[1])["reply"])["id"], "PRRC_reply_1");
  assert.equal(defined(items[1])["resolved"], false);
  assert.match(stringValue(defined(items[1])["error"]), /changed while replying/);
  assert.match(stringValue(defined(items[2])["error"]), /PRRC_new/);
  assert.match(stringValue(defined(items[3])["error"]), /not on the selected pull request/);
  assert.equal(defined(items[4])["minimized"], true);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.ok(result.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));

  const mutations = result.calls.filter(({ argv }) => argv.some((arg) => arg.startsWith("query=mutation")));
  assert.deepEqual(
    mutations.map(({ argv }) => argv.find((arg) => /^(?:thread|subject)Id=/.test(arg))),
    ["threadId=PRRT_fixed", "threadId=PRRT_fixed", "threadId=PRRT_raced", "subjectId=IC_flag"],
  );
  assert.ok(defined(mutations[0]).argv.includes(`body=${body}`));

  // GraphQL NOT_FOUND marks only the missing item blocked and continues later items.
  const notFound = await runThreads(
    [
      {
        pullRequest: open(),
        dispositionErrors: {
          PRRT_missing: {
            type: "NOT_FOUND",
            message: "Could not resolve to a node with the global id of 'PRRT_missing'",
          },
        },
        dispositions: { PRRT_ok: [dispositionTarget(["PRRC_root"])] },
      },
    ],
    {
      args: ["--pr", "418", "--repo", "acme/app", "--batch", "$INPUT_FILE"],
      inputFile: {
        items: [
          { id: "PRRT_missing", resolve: true },
          { id: "PRRT_ok", resolve: true },
        ],
      },
    },
  );
  assert.equal(notFound.code, 7, notFound.err);
  const notFoundItems = objects(parseObject(notFound.out)["items"]);
  assert.deepEqual(
    notFoundItems.map(({ status }) => status),
    ["blocked", "ok"],
  );
  assert.match(stringValue(defined(notFoundItems[0])["error"]), /PRRT_missing.*not found/i);
  assert.equal(defined(notFoundItems[1])["resolved"], true);
  const resolves = notFound.calls.filter(({ argv }) => argv.some((arg) => arg.includes("resolveReviewThread")));
  assert.equal(resolves.length, 1);
  assert.ok(defined(resolves[0]).argv.includes("threadId=PRRT_ok"));
});

nodeTest("pr-threads --batch halts later items when resolution is unconfirmed", async () => {
  const cases = [
    {
      name: "resolve-only marks first item uncertain",
      firstItem: { id: "PRRT_fixed", resolve: true },
      expectedStatus: "uncertain",
      hasReply: false,
      expectedCalls: 2,
      subprocess: true,
    },
    {
      name: "reply + resolve preserves confirmed reply on partial item",
      firstItem: { id: "PRRT_fixed", body: "Fixed in the new commit.", resolve: true },
      expectedStatus: "partial",
      hasReply: true,
      expectedCalls: 4,
      subprocess: false,
    },
  ];

  for (const { name, firstItem, expectedStatus, hasReply, expectedCalls, subprocess } of cases) {
    const items = [firstItem, { id: "IC_flag", resolve: true }];
    const result = await runThreads(
      [
        {
          pullRequest: open(),
          dispositions: {
            PRRT_fixed: [dispositionTarget(["PRRC_root"]), dispositionTarget(["PRRC_root", "PRRC_reply_1"])],
            IC_flag: [dispositionTarget([])],
          },
          resolveConfirmed: false,
        },
      ],
      subprocess
        ? { args: ["--repo", "acme/app", "--batch", "-"], input: items, subprocess: true }
        : { args: ["--repo", "acme/app", "--batch", "$INPUT_FILE"], inputFile: items },
    );
    assert.equal(result.code, 7, `${name}: ${result.err}`);
    const [first, later] = objects(parseObject(result.out)["items"]);
    assert.ok(first && later, name);
    assert.equal(first["status"], expectedStatus, name);
    assert.equal(first["uncertainAction"], "resolve", name);
    assert.match(stringValue(first["error"]), /did not confirm resolution/, name);
    assert.equal(later["status"], "notAttempted", name);
    assert.equal(result.calls.length, expectedCalls, name);
    if (hasReply) {
      assert.equal(object(first["reply"])["id"], "PRRC_reply_1", name);
      assert.equal(first["resolved"], false, name);
    }
  }
});

nodeTest("pr-threads --patch-body applies ordered literal edits only when every anchor validates", async () => {
  const body = "## Plan\r\n\r\nUse `old`.\r\nKeep keep.\r\nTail 😀\r\n";
  const pullRequest = open({
    id: "PR_example",
    body,
    url: "https://github.example.com/acme/app/pull/418",
  });
  const args = ["--pr", "418", "--repo", "acme/app", "--patch-body", "-"];

  const updated = await runThreads([{ pullRequest }], {
    args,
    input: [
      { oldText: "`old`", newText: "`$(whoami)`" },
      { oldText: "Use ", newText: "Run " },
      { oldText: "keep", newText: "keep $&", all: true },
    ],
    subprocess: true,
  });
  assert.equal(updated.code, 0, updated.err);
  assert.deepEqual(updated.gh, ["gh-work"]);
  assert.equal(updated.calls.length, 2);
  assert.match(updated.out, /^updated: https:\/\/github\.example\.com\/acme\/app\/pull\/418$/m);
  assert.deepEqual(object(defined(updated.calls[1]).input)["variables"], {
    id: pullRequest.id,
    body: "## Plan\r\n\r\nRun `$(whoami)`.\r\nKeep keep $&.\r\nTail 😀\r\n",
  });

  const fileArgs = ["--pr", "418", "--repo", "acme/app", "--patch-body", "$INPUT_FILE"];
  /** @type {Array<{ name: string, pr: PullRequest, args: string[], edits: unknown[], expectedError: RegExp }>} */
  const refusalCases = [
    {
      name: "missing anchor on edit 2",
      pr: pullRequest,
      args: fileArgs,
      edits: [
        { oldText: "`old`", newText: "`new`" },
        { oldText: "missing", newText: "" },
      ],
      expectedError: /edit 2: oldText was not found/,
    },
    {
      name: "ambiguous anchor on edit 2",
      pr: pullRequest,
      args: fileArgs,
      edits: [
        { oldText: "`old`", newText: "`new`" },
        { oldText: "\r\n", newText: "" },
      ],
      expectedError: /edit 2: oldText matches more than once/,
    },
    {
      name: "null PR body has no anchors",
      pr: open({ id: "PR_example", body: null }),
      args: ["https://github.com/acme/app/pull/418", "--patch-body", "$INPUT_FILE"],
      edits: [{ oldText: "null", newText: "This must not be written." }],
      expectedError: /edit 1: oldText was not found/,
    },
    {
      name: "empty PR body has no anchors",
      pr: open({ id: "PR_example", body: "" }),
      args: ["https://github.com/acme/app/pull/418", "--patch-body", "$INPUT_FILE"],
      edits: [{ oldText: "null", newText: "This must not be written." }],
      expectedError: /edit 1: oldText was not found/,
    },
  ];

  for (const { name, pr, args: caseArgs, edits, expectedError } of refusalCases) {
    const refused = await runThreads([{ pullRequest: pr }], { args: caseArgs, inputFile: edits });
    assert.equal(refused.code, 64, name);
    assert.match(refused.err, expectedError, name);
    assert.equal(refused.calls.length, 1, name);
  }
});
