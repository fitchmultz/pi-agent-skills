import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciJobs,
  ciRun,
  defined,
  object,
  objects,
  open,
  parseObject,
  reviewersPassed,
  runThreads,
  stringValue,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { JsonObject, Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

/** @param {{id?: string, isResolved?: boolean, isOutdated?: boolean, path?: string, line?: number | null, originalLine?: number | null, comments?: unknown[]}} [options] */
const richThread = ({
  id = "PRRT_thread_1",
  isResolved = false,
  isOutdated = false,
  path = "src/app.ts",
  line = 42,
  originalLine = line,
  comments = [],
} = {}) => ({
  id,
  isResolved,
  isOutdated,
  path,
  line,
  originalLine,
  comments: { nodes: comments },
});

nodeTest("pr-threads --batch preserves order and refuses a reply that arrived during disposition", async () => {
  /** @param {string[]} ids */
  const target = (ids, repo = "acme/app") => ({
    pullRequest: { number: 418, repository: { nameWithOwner: repo } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  });
  const poll = {
    pullRequest: open(),
    dispositions: {
      PRRT_fixed: [target(["PRRC_root"]), target(["PRRC_root", "PRRC_reply_1"])],
      PRRT_raced: [target(["PRRC_root"]), target(["PRRC_reviewer", "PRRC_reply_1"])],
      PRRT_stale: [target(["PRRC_root", "PRRC_new"])],
      PRRT_elsewhere: [target(["PRRC_root"], "acme/other")],
      IC_flag: [target([])],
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

  const uncertain = await runThreads([{ ...poll, resolveConfirmed: false }], {
    args: ["--repo", "acme/app", "--batch", "-"],
    input: [
      { id: "PRRT_fixed", resolve: true },
      { id: "IC_flag", resolve: true },
    ],
    subprocess: true,
  });
  assert.equal(uncertain.code, 7);
  assert.deepEqual(
    objects(parseObject(uncertain.out)["items"]).map(({ status, uncertainAction }) => [status, uncertainAction]),
    [
      ["uncertain", "resolve"],
      ["notAttempted", undefined],
    ],
  );
  assert.equal(uncertain.calls.length, 2);
});

const summaryConfig = { acme: { gh: "gh-work", summaryBot: "Review-App[bot]" } };
const summaryArgs = ["418", "--repo", "acme/app", "--batch", "$INPUT_FILE"];
const summaryUrl = "https://github.com/acme/app/pull/418";
const human = { __typename: "User", login: "reviewer" };
const reviewBot = { __typename: "Bot", login: "review-app" };
const owner = { __typename: "User", login: "author" };
/** @param {string} key */
function summaryFinding(key, author = reviewBot, replies = false) {
  const id = `PRRT_${key}`;
  const root = { id: `PRRC_${key}`, url: `${summaryUrl}#discussion_r${key}`, author, body: `Finding ${key}` };
  const nodes = replies ? [root, { id: "PRRC_followup", author: human, body: "One more question" }] : [root];
  const target = {
    id,
    pullRequest: { number: 418, repository: { nameWithOwner: "acme/app" }, headRefOid: HEAD },
    root: { nodes: [root] },
    latest: { totalCount: nodes.length, nodes },
  };
  return {
    item: {
      id,
      body: `Fixed in abc1234.\n\n[Evidence](${summaryUrl}#issuecomment-4) for ${key}.\n`,
      resolve: true,
      expectedLatestCommentId: defined(nodes.at(-1)).id,
    },
    thread: { ...richThread({ id }), rootComment: target.root, comments: target.latest },
    root,
    target,
  };
}

/** @param {ReturnType<typeof summaryFinding>[]} findings
 * @returns {Poll}
 */
function summaryPoll(findings) {
  return {
    pullRequest: open({ url: summaryUrl, author: owner, id: "PR_example" }),
    threads: findings.map((finding) => finding.thread),
    dispositions: Object.fromEntries(
      findings.map(({ item, target }) => [
        item.id,
        [target, { ...target, latest: { nodes: [{ id: item.expectedLatestCommentId }, { id: "PRRC_reply_1" }] } }],
      ]),
    ),
    summary: {},
  };
}

/** @param {Poll} state
 * @param {JsonObject[]} inputFile
 */
async function summaryBatch(state, inputFile) {
  const result = await runThreads([state], { args: summaryArgs, config: summaryConfig, inputFile });
  const mutations = result.calls.flatMap(({ argv, input }) =>
    input ? [stringValue(input["query"])] : argv.filter((arg) => arg.startsWith("query=mutation")),
  );
  return { ...result, mutations, receipts: objects(parseObject(result.out)["items"]) };
}

nodeTest(
  "pr-threads --batch publishes linked bot answers once, appends across batches, and never clears unrelated comments",
  async () => {
    const a = summaryFinding("101");
    a.item.body = "Fixed in abc1234.\n\n```js\nconst x = 1;\n";
    const b = summaryFinding("102", { ...reviewBot, login: "review-app[bot]" });
    const c = summaryFinding("103");
    const poll = summaryPoll([a, b]);
    const first = await summaryBatch(poll, [a.item, b.item]);
    assert.equal(first.code, 0, first.out);
    assert.equal(first.mutations.length, 3);
    assert.match(defined(first.mutations[0]), /addComment/);
    for (const receipt of first.receipts) {
      assert.equal(object(receipt["summary"])["id"], "IC_summary");
      assert.equal(receipt["resolved"], true);
      assert.equal(receipt["reply"], undefined);
    }
    const saved = defined(poll.summary?.comments?.[0]);
    assert.ok(
      saved.body.includes(
        `](${a.root.url})\n\n> Fixed in abc1234.\n> \n> \`\`\`js\n> const x = 1;\n> \n\n<!-- watch-pr:PRRT_101 -->\n\n[src/app.ts:42](${b.root.url})`,
      ),
    );
    assert.ok(
      saved.body.endsWith(
        `](${b.root.url})\n\n> Fixed in abc1234.\n> \n> [Evidence](${summaryUrl}#issuecomment-4) for 102.\n> \n\n<!-- watch-pr:PRRT_102 -->`,
      ),
    );
    const broken = { ...saved, body: saved.body.replace("[src/app.ts:42]", "]") };
    const refused = await summaryBatch({ ...summaryPoll([a]), comments: [broken] }, [a.item]);
    assert.equal(refused.code, 7);
    assert.equal(refused.mutations.length, 0);
    const next = summaryPoll([a, c]);
    const issue = {
      id: "IC_unrelated",
      author: human,
      url: `${summaryUrl}#issuecomment-4`,
      body: "Please also verify the rollback",
      createdAt: "2026-10-30T10:00:00Z",
    };
    next.comments = [issue, { ...saved, author: human, id: "IC_foreign" }, saved];
    a.thread.line = 48;
    const updated = await summaryBatch(next, [a.item, c.item]);
    assert.equal(updated.code, 0, updated.out);
    assert.match(defined(updated.mutations[0]), /updateIssueComment/);
    const edited = defined(next.summary?.comments?.at(-1));
    assert.ok(edited.body.startsWith(saved.body));
    assert.equal(edited.body.split(a.root.url).length, 2);
    assert.ok(
      edited.body.includes(
        `](${c.root.url})\n\n> Fixed in abc1234.\n> \n> [Evidence](${summaryUrl}#issuecomment-4) for 103.`,
      ),
    );
    const retry = await summaryBatch({ ...next, comments: [edited] }, [c.item]);
    assert.equal(retry.code, 0, retry.out);
    assert.equal(retry.mutations.length, 1);
    assert.match(defined(retry.mutations[0]), /resolveReviewThread/);
    const listed = await runThreads(
      [{ ...next, comments: [issue, { ...edited, createdAt: "2026-10-30T11:00:00Z" }] }],
      {
        args: ["418", "--repo", "acme/app", "--list", "--json"],
        config: summaryConfig,
      },
    );
    assert.deepEqual(
      objects(parseObject(listed.out)["comments"]).map(({ id }) => id),
      ["IC_unrelated"],
    );
  },
);

nodeTest("pr-threads --batch leaves a thread open when the summary changes between resolutions", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const poll = summaryPoll([a, b]);
  for (const replacement of [
    null,
    { id: "IC_summary", author: owner, body: "Edited concurrently", isMinimized: false },
  ]) {
    const result = await summaryBatch({ ...poll, summary: { atResolve: { PRRT_2: replacement } } }, [a.item, b.item]);
    assert.equal(result.code, 7);
    assert.deepEqual(
      result.receipts.map(({ status, resolved }) => [status, resolved]),
      [
        ["ok", true],
        ["partial", false],
      ],
    );
    assert.equal(result.mutations.length, 2);
  }
  const missing = await summaryBatch(
    {
      ...poll,
      dispositionErrors: { PRRT_1: { type: "NOT_FOUND", path: ["summary"], message: "Could not resolve IC_summary" } },
    },
    [a.item, b.item],
  );
  assert.match(stringValue(defined(missing.receipts[0])["error"]), /IC_summary/);
  assert.equal(missing.mutations.length, 1);
});

nodeTest(
  "pr-threads --batch uses inline replies for overflow without duplicating existing summary answers",
  async () => {
    const a = summaryFinding("1");
    const b = summaryFinding("2");
    const poll = summaryPoll([a]);
    const initial = await summaryBatch(poll, [a.item]);
    assert.equal(initial.code, 0, initial.out);
    const saved = defined(poll.summary?.comments?.[0]);
    const full = { ...saved, body: saved.body.padEnd(65_536, "x") };
    const next = { ...summaryPoll([b, a]), comments: [full] };
    const result = await summaryBatch(next, [b.item, a.item]);
    assert.equal(result.code, 0, result.out);
    assert.equal(result.mutations.length, 3);
    assert.match(defined(result.mutations[0]), /addPullRequestReviewThreadReply/);
    assert.equal(object(defined(result.receipts[0])["reply"])["id"], "PRRC_reply_1");
    assert.equal(object(defined(result.receipts[1])["summary"])["id"], full.id);
    assert.equal(next.summary?.comments, undefined);
    b.item.body = "🍎".repeat(60_000);
    const unicode = await summaryBatch(summaryPoll([b]), [b.item]);
    assert.equal(unicode.code, 0, unicode.out);
    assert.match(defined(unicode.mutations[0]), /addComment/);
    const write = defined(unicode.calls.find(({ input }) => input !== null));
    assert.deepEqual(write.argv.slice(0, 4), ["api", "graphql", "--input", "-"]);
    assert.ok(stringValue(object(write.input?.["variables"])["body"]).includes(b.item.body));
  },
);

nodeTest("pr-threads --batch keeps human, mixed, other-bot, and ongoing dialogue inline", async () => {
  const findings = [
    summaryFinding("1", human),
    summaryFinding("2", { ...reviewBot, __typename: "User" }),
    summaryFinding("3", { ...reviewBot, login: "review-app-helper" }),
    summaryFinding("4", reviewBot, true),
    summaryFinding("5"),
  ];
  defined(findings.at(-1)).item.resolve = false;
  const result = await summaryBatch(
    summaryPoll(findings),
    findings.map(({ item }) => item),
  );
  assert.equal(result.code, 0, result.out);
  assert.equal(result.mutations.filter((query) => query.includes("addPullRequestReviewThreadReply")).length, 5);
  assert.ok(result.receipts.every(({ reply, summary }) => reply !== undefined && summary === undefined));
});

nodeTest("pr-threads --batch keeps verified non-author replies inline for the whole batch", async () => {
  const findings = [summaryFinding("1"), summaryFinding("2")];
  const poll = summaryPoll(findings);
  const minimized = { author: owner, id: "IC_old", body: "<!-- watch-pr:review-summary -->", isMinimized: true };
  poll.comments = [minimized, { ...minimized, id: "IC_duplicate" }];
  const result = await summaryBatch(
    { ...poll, summary: { viewer: "another-contributor" } },
    findings.map(({ item }) => item),
  );
  assert.equal(result.code, 0, result.out);
  assert.equal(result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("viewer{login}"))).length, 1);
  assert.ok(
    result.receipts.every(
      ({ reply, summary, resolved }) => reply !== undefined && summary === undefined && resolved === true,
    ),
  );
  assert.equal(result.mutations.length, 4);
});

nodeTest("pr-threads --batch blocks only the root with a late preflight reply", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const c = summaryFinding("3", human);
  const poll = summaryPoll([a, b, c]);
  const result = await summaryBatch(
    { ...poll, summary: { preflight: { PRRT_2: summaryFinding("2", reviewBot, true).target } } },
    [a.item, b.item, c.item],
  );
  assert.equal(result.code, 7);
  assert.deepEqual(
    result.receipts.map(({ status }) => status),
    ["ok", "blocked", "ok"],
  );
  assert.equal(object(defined(result.receipts[0])["summary"])["id"], "IC_summary");
  assert.equal(object(defined(result.receipts[2])["reply"])["id"], "PRRC_reply_1");
  const body = stringValue(
    object(defined(result.calls.find(({ input }) => input !== null)).input?.["variables"])["body"],
  );
  assert.ok(body.includes(a.root.url));
  assert.ok(!body.includes(b.root.url));
  assert.equal(result.mutations.length, 4);
});

nodeTest(
  "pr-threads --batch refuses stale summaries and races, and accounts for every item after uncertain writes",
  async () => {
    const a = summaryFinding("1");
    const b = summaryFinding("2");
    const poll = summaryPoll([a, b]);
    const items = [a.item, b.item];
    const changed = summaryFinding("1", reviewBot, true).target;
    const stale = { ...a.target, pullRequest: { ...a.target.pullRequest, headRefOid: OLD } };
    for (const summary of [{ viewer: "" }, { preflight: { PRRT_1: stale } }]) {
      const blocked = await summaryBatch({ ...poll, summary }, items);
      assert.equal(blocked.code, 7);
      assert.equal(blocked.mutations.length, 0);
    }
    for (const summary of [{ confirmed: false }, { lost: true }]) {
      const failed = await summaryBatch({ ...poll, summary }, items);
      assert.equal(failed.code, 7);
      assert.equal(failed.mutations.length, 1);
      assert.ok(
        failed.receipts.every(({ status, uncertainAction }) => status === "uncertain" && uncertainAction === "summary"),
      );
    }
    const raced = await summaryBatch(
      {
        ...poll,
        dispositions: { PRRT_1: [changed], PRRT_2: [stale] },
        summary: { preflight: { PRRT_1: a.target, PRRT_2: b.target } },
      },
      items,
    );
    assert.equal(raced.code, 7);
    assert.equal(raced.mutations.length, 1);
    assert.ok(raced.receipts.every(({ status, resolved }) => status === "partial" && resolved === false));
    const partial = await summaryBatch({ ...poll, resolveConfirmed: false }, items);
    assert.equal(partial.code, 7);
    assert.deepEqual(
      partial.receipts.map(({ status, uncertainAction }) => [status, uncertainAction]),
      [
        ["partial", "resolve"],
        ["partial", undefined],
      ],
    );
    const saved = defined(poll.summary?.comments?.[0]);
    const conflict = await summaryBatch(
      { ...poll, comments: [saved], summary: { comments: [{ ...saved, body: saved.body + "newer edit" }] } },
      items,
    );
    assert.equal(conflict.code, 7);
    assert.equal(conflict.mutations.length, 0);
  },
);

nodeTest("pr-threads --batch reports a confirmed reply when resolution is unconfirmed", async () => {
  /** @param {string[]} ids */
  const target = (ids) => ({
    pullRequest: { number: 418, repository: { nameWithOwner: "acme/app" } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  });
  const result = await runThreads(
    [
      {
        pullRequest: open(),
        dispositions: { PRRT_fixed: [target(["PRRC_root"]), target(["PRRC_root", "PRRC_reply_1"])] },
        resolveConfirmed: false,
      },
    ],
    {
      args: ["--repo", "acme/app", "--batch", "-"],
      input: [
        { id: "PRRT_fixed", body: "Fixed in the new commit.", resolve: true },
        { id: "IC_flag", resolve: true },
      ],
      subprocess: true,
    },
  );
  assert.equal(result.code, 7, result.err);
  const [partial, later] = objects(parseObject(result.out)["items"]);
  assert.ok(partial && later);
  assert.equal(partial["status"], "partial");
  assert.equal(object(partial["reply"])["id"], "PRRC_reply_1");
  assert.equal(partial["resolved"], false);
  assert.equal(partial["uncertainAction"], "resolve");
  assert.match(stringValue(partial["error"]), /did not confirm resolution/);
  assert.equal(later["status"], "notAttempted");
  const mutations = result.calls.flatMap(({ argv }) => argv.filter((arg) => arg.startsWith("query=mutation")));
  assert.equal(mutations.length, 2);
  assert.match(defined(mutations[0]), /addPullRequestReviewThreadReply/);
  assert.match(defined(mutations[1]), /resolveReviewThread/);
});

nodeTest("pr-threads --batch records a GraphQL NOT_FOUND item as blocked and continues later items", async () => {
  /** @param {string} repo */
  const target = (repo = "acme/app") => ({
    pullRequest: { number: 418, repository: { nameWithOwner: repo } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: [{ id: "PRRC_root" }] },
  });
  const result = await runThreads(
    [
      {
        pullRequest: open(),
        dispositionErrors: {
          PRRT_missing: {
            type: "NOT_FOUND",
            message: "Could not resolve to a node with the global id of 'PRRT_missing'",
          },
        },
        dispositions: { PRRT_ok: [target()] },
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
  assert.equal(result.code, 7, result.err);
  const items = objects(parseObject(result.out)["items"]);
  assert.deepEqual(
    items.map(({ status }) => status),
    ["blocked", "ok"],
  );
  assert.match(stringValue(defined(items[0])["error"]), /PRRT_missing.*not found/i);
  assert.equal(defined(items[1])["resolved"], true);
  const resolves = result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("resolveReviewThread")));
  assert.equal(resolves.length, 1);
  assert.ok(defined(resolves[0]).argv.includes("threadId=PRRT_ok"));
});

nodeTest("pr-threads --patch-body sends one literal ordered update only after every anchor validates", async () => {
  const body = "## Plan\r\n\r\nUse `old`.\r\nKeep keep.\r\nTail 😀\r\n";
  const pullRequest = open({
    id: "PR_example",
    body,
    url: "https://github.example.com/acme/app/pull/418",
  });
  const args = ["--pr", "418", "--repo", "acme/app", "--patch-body", "-"];
  const result = await runThreads([{ pullRequest }], {
    args,
    input: [
      { oldText: "`old`", newText: "`$(whoami)`" },
      { oldText: "Use ", newText: "Run " },
      { oldText: "keep", newText: "keep $&", all: true },
    ],
    subprocess: true,
  });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.equal(result.calls.length, 2);
  assert.match(result.out, /^updated: https:\/\/github\.example\.com\/acme\/app\/pull\/418$/m);
  assert.deepEqual(object(defined(result.calls[1]).input)["variables"], {
    id: pullRequest.id,
    body: "## Plan\r\n\r\nRun `$(whoami)`.\r\nKeep keep $&.\r\nTail 😀\r\n",
  });
  for (const oldText of ["missing", "\r\n"]) {
    const refused = await runThreads([{ pullRequest }], {
      args,
      input: [
        { oldText: "`old`", newText: "`new`" },
        { oldText, newText: "" },
      ],
      subprocess: true,
    });
    assert.equal(refused.code, 64);
    assert.match(refused.err, /edit 2: oldText (was not found|matches more than once)/);
    assert.equal(refused.calls.length, 1);
  }
});

nodeTest("pr-threads --patch-body treats null and empty PR descriptions as having no anchors", async () => {
  for (const body of [null, ""]) {
    const result = await runThreads([{ pullRequest: open({ id: "PR_example", body }) }], {
      args: ["https://github.com/acme/app/pull/418", "--patch-body", "-"],
      input: [{ oldText: "null", newText: "This must not be written." }],
      subprocess: true,
    });
    assert.equal(result.code, 64, result.err);
    assert.match(result.err, /edit 1: oldText was not found/);
    assert.equal(result.calls.length, 1);
  }
});

nodeTest(
  "unresolved review threads show commit SHA (head vs older) and parsed severity in watch-pr without extra API calls",
  async () => {
    const headThread = richThread({
      id: "PRRT_head",
      path: "app/auth.ts",
      line: 88,
      comments: [
        {
          id: "PRRC_1",
          fullDatabaseId: "1001",
          commit: { oid: HEAD },
          originalCommit: { oid: HEAD },
          author: { login: "tars-reviewer" },
          body: "[blocks] Missing tenant check before lookup",
          url: "https://github.com/fitchmultz/pi/pull/418#discussion_r1001",
          createdAt: "2026-11-20T01:00:00Z",
          outdated: false,
        },
      ],
    });
    const olderThread = richThread({
      id: "PRRT_older",
      isOutdated: true,
      path: "app/rate.ts",
      line: null,
      originalLine: 210,
      comments: [
        {
          id: "PRRC_2",
          fullDatabaseId: "1002",
          // Even if GitHub slid commit.oid to HEAD, originalCommit reflects where it was authored.
          commit: { oid: HEAD },
          originalCommit: { oid: OLD },
          author: { login: "cursor" },
          body: "<!-- CURSOR_AUTOMATION_ID: abc -->\n**Medium: Rate-limit wait floors on interval**",
          url: "https://github.com/fitchmultz/pi/pull/418#discussion_r1002",
          createdAt: "2026-11-19T23:00:00Z",
          outdated: true,
        },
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
    assert.ok(
      result.lines.includes(
        `  app/auth.ts:88 @tars-reviewer [${HEAD.slice(0, 7)} head, blocks]: [blocks] Missing tenant check before lookup`,
      ),
      result.out,
    );
    assert.ok(
      result.lines.includes(
        `  app/rate.ts:210 @cursor [${OLD.slice(0, 7)} older, outdated, medium]: **Medium: Rate-limit wait floors on interval**`,
      ),
      result.out,
    );
    // Verify only ONE reviewThreads GraphQL query was made (no extra API call).
    const threadQueries = result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
    assert.equal(threadQueries.length, 1);
    const queryArg = defined(threadQueries[0]).argv.find((arg) => arg.startsWith("query="));
    assert.ok(queryArg !== undefined);
    assert.match(queryArg, /rootComment:comments\(first:1\)/);
    assert.match(queryArg, /comments\(last:20\)/);
    assert.match(queryArg, /totalCount/);
    assert.match(queryArg, /originalCommit\{oid\}/);
    assert.match(queryArg, /isOutdated/);
  },
);

nodeTest(
  "pr-threads.mjs lists, replies to, and resolves threads using shared repo routing and env sanitization",
  async () => {
    const threads = [
      richThread({
        id: "PRRT_open_1",
        path: "src/server.ts",
        line: 54,
        comments: [
          {
            id: "PRRC_10",
            fullDatabaseId: "2010",
            commit: { oid: HEAD },
            originalCommit: { oid: HEAD },
            author: { login: "tars-reviewer" },
            body: "`fix-if-cheap`: extract repeated header parser",
            url: "https://github.com/acme/app/pull/418#discussion_r2010",
            createdAt: "2026-11-20T02:00:00Z",
            outdated: false,
          },
          {
            id: "PRRC_11",
            fullDatabaseId: "2011",
            commit: { oid: HEAD },
            originalCommit: { oid: HEAD },
            author: { login: "dev" },
            body: "Will clean up in next push.",
            url: "https://github.com/acme/app/pull/418#discussion_r2011",
            createdAt: "2026-11-20T02:05:00Z",
            outdated: false,
          },
        ],
      }),
      richThread({
        id: "PRRT_resolved_1",
        isResolved: true,
        isOutdated: true,
        path: "src/old.ts",
        line: 12,
        comments: [
          {
            id: "PRRC_12",
            fullDatabaseId: "2012",
            commit: { oid: OLD },
            originalCommit: { oid: OLD },
            author: { login: "cursor" },
            body: "Nit: typo in log message",
            url: "https://github.com/acme/app/pull/418#discussion_r2012",
            createdAt: "2026-11-19T22:00:00Z",
            outdated: true,
          },
        ],
      }),
    ];
    const pollState = {
      pullRequest: open({ url: "https://github.com/acme/app/pull/418" }),
      threads,
    };

    // --list routes acme/app through gh-work, strips GH_TOKEN/GITHUB_TOKEN, and omits resolved threads.
    const listed = await runThreads([pollState], {
      args: ["https://github.com/acme/app/pull/418", "--list"],
      env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
    });
    assert.equal(listed.code, 0, listed.err);
    assert.deepEqual(listed.gh, ["gh-work"]);
    assert.ok(listed.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
    assert.match(listed.out, /^pr: https:\/\/github\.com\/acme\/app\/pull\/418$/m);
    assert.match(listed.out, /^unresolved threads: 1$/m);
    assert.match(
      listed.out,
      /PRRT_open_1\s+src\/server\.ts:54\s+@tars-reviewer\s+abe04d4 \(head\)\s+\[fix-if-cheap\]\s+\(2 comments\)/,
    );
    assert.match(listed.out, /url: https:\/\/github\.com\/acme\/app\/pull\/418#discussion_r2010/);
    assert.doesNotMatch(listed.out, /PRRT_resolved_1/);

    // --list --all --json includes resolved threads and structured metadata.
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

    // --reply + --resolve works without a PR number, preserves special shell characters in body-file,
    // and routes through gh-work.
    const pullRequest = { number: 418, repository: { nameWithOwner: "acme/app" } };
    const inline = { __typename: "PullRequestReviewThread", pullRequest };
    const legacyThread = "MDIzOlB1bGxSZXF1ZXN0UmV2aWV3VGhyZWFkMQ==";
    const legacyComment = "MDEyOklzc3VlQ29tbWVudDE=";
    const ownedPollState = {
      ...pollState,
      dispositions: {
        PRRT_open_1: [inline],
        [legacyThread]: [inline],
        [legacyComment]: [{ __typename: "IssueComment", pullRequest }],
        PRRT_other_pr: [{ pullRequest: { number: 419, repository: { nameWithOwner: "acme/app" } } }],
        PRRT_other_repo: [{ pullRequest: { number: 418, repository: { nameWithOwner: "other/repo" } } }],
      },
    };
    const replyText = 'Fixed in `abc1234` — safe against $(whoami) and "$HOME".\n\nSecond line.';
    const replied = await runThreads([ownedPollState], {
      args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--resolve", "PRRT_open_1"],
      bodyFileContent: replyText,
      env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
    });
    assert.equal(replied.code, 0, replied.err);
    assert.deepEqual(replied.gh, ["gh-work"]);
    assert.ok(replied.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
    assert.equal(replied.calls.length, 3);
    assert.ok(defined(replied.calls[0]).argv.some((arg) => arg.includes("node(id:$id)")));
    assert.ok(defined(replied.calls[1]).argv.includes("threadId=PRRT_open_1"));
    assert.ok(defined(replied.calls[1]).argv.includes(`body=${replyText}`));
    assert.ok(defined(replied.calls[2]).argv.some((arg) => arg.includes("resolveReviewThread")));
    assert.match(
      replied.out,
      /^replied: PRRT_open_1 -> https:\/\/github\.com\/example\/repo\/pull\/418#discussion_r999001$/m,
    );
    assert.match(replied.out, /^resolved: PRRT_open_1$/m);

    const repliedJson = await runThreads([ownedPollState], {
      args: ["418", "--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--list", "--json"],
      bodyFileContent: replyText,
    });
    assert.equal(repliedJson.code, 0, repliedJson.err);
    assert.equal(parseObject(repliedJson.out)["unresolvedCount"], 1);
    assert.match(repliedJson.err, /^replied: PRRT_open_1 -> /m);

    const stdinReply = await runThreads([ownedPollState], {
      args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "-"],
      input: "Reply from stdin\n",
      subprocess: true,
    });
    assert.equal(stdinReply.code, 0, stdinReply.err);
    assert.ok(defined(stdinReply.calls[1]).argv.includes("body=Reply from stdin\n"));

    // Single-action --reply/--resolve refuses a target on a different PR or repository before mutating.
    const wrongPr = await runThreads([ownedPollState], {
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
      bodyFileContent: replyText,
    });
    assert.equal(wrongPr.code, 7);
    assert.match(wrongPr.err, /PRRT_other_pr is not on the selected pull request/);
    assert.equal(wrongPr.calls.length, 1, "must not send any mutation after ownership refusal");

    const wrongSecondTarget = await runThreads([ownedPollState], {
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
      bodyFileContent: replyText,
    });
    assert.equal(wrongSecondTarget.code, 7);
    assert.match(wrongSecondTarget.err, /PRRT_other_pr is not on the selected pull request/);
    assert.equal(wrongSecondTarget.calls.length, 2, "must preflight both IDs before sending either mutation");

    const wrongRepo = await runThreads([ownedPollState], {
      args: ["--repo", "acme/app", "--resolve", "PRRT_other_repo"],
    });
    assert.equal(wrongRepo.code, 7);
    assert.match(wrongRepo.err, /PRRT_other_repo is not on the selected repository/);
    assert.equal(wrongRepo.calls.length, 1);

    // If --resolve returns isResolved: false, exit 7.
    const unconfirmed = await runThreads([{ ...ownedPollState, resolveConfirmed: false }], {
      args: ["--repo", "acme/app", "--resolve", "PRRT_open_1"],
    });
    assert.equal(unconfirmed.code, 7);
    assert.match(unconfirmed.err, /did not confirm resolution/);

    const legacy = await runThreads([ownedPollState], {
      args: ["--repo", "acme/app", "--reply", legacyThread, "--body-file", "$BODY_FILE", "--resolve", legacyComment],
      bodyFileContent: "Fixed",
    });
    assert.equal(legacy.code, 0, legacy.err);
    assert.ok(defined(legacy.calls[0]).argv.some((arg) => arg.includes("__typename")));
    assert.ok(defined(legacy.calls[2]).argv.includes(`threadId=${legacyThread}`));
    assert.ok(defined(legacy.calls[3]).argv.includes(`subjectId=${legacyComment}`));
    const invalidReply = await runThreads([ownedPollState], {
      args: ["--repo", "acme/app", "--reply", legacyComment, "--body-file", "$BODY_FILE"],
      bodyFileContent: "hi",
    });
    assert.equal(invalidReply.code, 7, invalidReply.err);
    assert.equal(invalidReply.calls.length, 1, "must not reply to an issue comment");

    // Usage validation exits 64 without calling GitHub.
    assert.equal((await runThreads([], { args: ["--repo", "acme/app", "--resolve", " "] })).code, 64);
    assert.equal((await runThreads([], { args: ["--repo", "acme/app", "--reply", "PRRT_open_1"] })).code, 64);
    assert.equal(
      (await runThreads([], { args: ["--repo", "acme/app", "--body-file", "$BODY_FILE"], bodyFileContent: "hi" })).code,
      64,
    );
    assert.equal(
      (
        await runThreads([], {
          args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE"],
          bodyFileContent: "   \n",
        })
      ).code,
      64,
    );
    assert.equal((await runThreads([], { args: ["--repo", "acme/app", "--list"] })).code, 64);
  },
);

nodeTest(
  "unaddressed PR conversation comments (Grok Bot flags and human reviewers) block watch-pr until replied to",
  async () => {
    const baseState = {
      pullRequest: open({ author: { login: "fitchmultz" } }),
      checkRuns: [...ciJobs("success"), ...reviewersPassed()],
      runs: [ciRun("pull_request")],
      workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
    };

    // 1. Grok Bot review flag posted under the PR author's own login blocks READY with exit 3.
    const grokComment = {
      id: "IC_grok_1",
      fullDatabaseId: "7055945936",
      author: { login: "fitchmultz" },
      body: `Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n\n— Attributed to Grok Bot (PR Review)\n`,
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055945936",
      createdAt: "2026-11-21T02:29:47Z",
      updatedAt: "2026-11-21T02:29:47Z",
      isMinimized: false,
    };
    const blockedGrok = await watch([{ ...baseState, issueComments: [grokComment] }]);
    assert.equal(blockedGrok.code, 3, blockedGrok.out);
    assert.equal(blockedGrok.lines[0], "BLOCKED: 1 unaddressed PR comment");
    assert.match(blockedGrok.out, /unaddressed PR comments: 1/);
    assert.match(
      blockedGrok.out,
      new RegExp(
        `PR comment @fitchmultz \\(Grok Bot \\(PR Review\\)\\) \\[${HEAD.slice(0, 7)} head\\]: Review flag on head`,
      ),
    );

    // pr-threads.mjs --list surfaces the unaddressed PR comment in text and JSON.
    const listed = await runThreads([{ ...baseState, issueComments: [grokComment] }], {
      args: ["418", "--repo", "fitchmultz/pi", "--list"],
    });
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /unaddressed PR comments: 1/);
    assert.match(listed.out, /IC_grok_1\s+PR comment\s+@fitchmultz \(Grok Bot \(PR Review\)\)/);
    assert.match(listed.out, /url: https:\/\/github\.com\/fitchmultz\/pi\/pull\/418#issuecomment-7055945936/);

    const listedJson = await runThreads([{ ...baseState, issueComments: [grokComment] }], {
      args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"],
    });
    assert.equal(listedJson.code, 0, listedJson.err);
    const jsonPayload = parseObject(listedJson.out);
    assert.equal(jsonPayload["unaddressedCommentCount"], 1);
    assert.equal(defined(objects(jsonPayload["comments"])[0])["attribution"], "Grok Bot (PR Review)");

    // 2. An unrelated author reply (even quoting the flag) does NOT clear an attributed review flag
    //    or become a second flag itself; minimizing the flag (`pr-threads.mjs --resolve IC_...`) clears it.
    const quotedReply = {
      id: "IC_reply_1",
      fullDatabaseId: "7055946000",
      author: { __typename: "User", login: "fitchmultz" },
      body: `> Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n> — Attributed to Grok Bot (PR Review)\n\nAddressed the Grok Bot review flag: switched to mise \`antigravity-cli = "latest"\`.`,
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946000",
      createdAt: "2026-11-21T02:32:00Z",
      updatedAt: "2026-11-21T02:32:00Z",
      isMinimized: false,
    };
    const stillBlockedByFlag = await watch([{ ...baseState, issueComments: [grokComment, quotedReply] }]);
    assert.equal(stillBlockedByFlag.code, 3, stillBlockedByFlag.out);
    assert.equal(stillBlockedByFlag.lines[0], "BLOCKED: 1 unaddressed PR comment");

    const resolvedFlag = await runThreads(
      [
        {
          ...baseState,
          dispositions: {
            IC_grok_1: [
              {
                __typename: "IssueComment",
                pullRequest: { number: 418, repository: { nameWithOwner: "fitchmultz/pi" } },
              },
            ],
          },
        },
      ],
      {
        args: ["--repo", "fitchmultz/pi", "--resolve", "IC_grok_1"],
      },
    );
    assert.equal(resolvedFlag.code, 0, resolvedFlag.err);
    assert.match(resolvedFlag.out, /^resolved: IC_grok_1$/m);
    assert.ok(defined(resolvedFlag.calls[1]).argv.some((arg) => arg.includes("minimizeComment")));

    const cleared = await watch([
      { ...baseState, issueComments: [{ ...grokComment, isMinimized: true }, quotedReply] },
    ]);
    assert.equal(cleared.code, 0, cleared.out);
    assert.equal(cleared.lines[0], "READY");

    // 3. Human reviewer comments and severity-tagged bot comments are NOT cleared by a generic
    //    author comment (like "thanks, looking") or a reply referencing a different comment;
    //    they clear only when minimized or explicitly linked/quoted by a later PR-author reply.
    const humanComment = {
      id: "IC_human_1",
      fullDatabaseId: "7055946100",
      author: { __typename: "User", login: "teammate" },
      body: "Please also update the README before merging.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946100",
      createdAt: "2026-11-21T02:33:00Z",
      updatedAt: "2026-11-21T02:33:00Z",
      isMinimized: false,
    };
    const taggedBotFinding = {
      id: "IC_bot_sev_1",
      fullDatabaseId: "7055946150",
      author: { __typename: "Bot", login: "security-scanner" },
      body: "[high] Avoid shell interpolation in build script.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946150",
      createdAt: "2026-11-21T02:33:30Z",
      updatedAt: "2026-11-21T02:33:30Z",
      isMinimized: false,
    };
    const genericAuthorReply = {
      id: "IC_generic_1",
      fullDatabaseId: "7055946160",
      author: { __typename: "User", login: "fitchmultz" },
      body: "Thanks, looking into these now.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946160",
      createdAt: "2026-11-21T02:34:00Z",
      updatedAt: "2026-11-21T02:34:00Z",
      isMinimized: false,
    };
    const stillBlockedAfterGeneric = await watch([
      {
        ...baseState,
        issueComments: [{ ...grokComment, isMinimized: true }, humanComment, taggedBotFinding, genericAuthorReply],
      },
    ]);
    assert.equal(stillBlockedAfterGeneric.code, 3, stillBlockedAfterGeneric.out);
    assert.equal(stillBlockedAfterGeneric.lines[0], "BLOCKED: 2 unaddressed PR comments");

    // Quoting only the human comment clears it while leaving the tagged bot finding blocking.
    const quoteHumanReply = {
      id: "IC_quote_human_1",
      fullDatabaseId: "7055946170",
      author: { __typename: "User", login: "fitchmultz" },
      body: "> Please also update the README before merging.\nUpdated README in the latest push.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946170",
      createdAt: "2026-11-21T02:35:00Z",
      updatedAt: "2026-11-21T02:35:00Z",
      isMinimized: false,
    };
    const botStillBlocked = await watch([
      {
        ...baseState,
        issueComments: [humanComment, taggedBotFinding, quoteHumanReply],
      },
    ]);
    assert.equal(botStillBlocked.code, 3, botStillBlocked.out);
    assert.equal(botStillBlocked.lines[0], "BLOCKED: 1 unaddressed PR comment");
    assert.match(botStillBlocked.out, /PR comment @security-scanner \[high\]:/);

    // Linking the bot finding by #issuecomment-<id> clears it too.
    const linkBotReply = {
      id: "IC_link_bot_1",
      fullDatabaseId: "7055946180",
      author: { __typename: "User", login: "fitchmultz" },
      body: "Fixed #issuecomment-7055946150 by passing arguments as an array.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946180",
      createdAt: "2026-11-21T02:36:00Z",
      updatedAt: "2026-11-21T02:36:00Z",
      isMinimized: false,
    };
    const clearedHumanAndBot = await watch([
      {
        ...baseState,
        issueComments: [humanComment, taggedBotFinding, quoteHumanReply, linkBotReply],
      },
    ]);
    assert.equal(clearedHumanAndBot.code, 0, clearedHumanAndBot.out);
    assert.equal(clearedHumanAndBot.lines[0], "READY");

    // An ambiguous quote matching a shared substring of two earlier comments clears neither.
    const sharedA = {
      id: "IC_shared_a",
      fullDatabaseId: "7055946191",
      author: { __typename: "User", login: "bob" },
      body: "Please fix the race in the watcher sleep path before merging.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946191",
      createdAt: "2026-11-21T02:37:00Z",
      updatedAt: "2026-11-21T02:37:00Z",
      isMinimized: false,
    };
    const sharedB = {
      id: "IC_shared_b",
      fullDatabaseId: "7055946192",
      author: { __typename: "User", login: "carol" },
      body: "Please fix the flaky exact-hosts job; it timed out twice.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946192",
      createdAt: "2026-11-21T02:37:10Z",
      updatedAt: "2026-11-21T02:37:10Z",
      isMinimized: false,
    };
    const ambiguousQuoteReply = {
      id: "IC_ambiguous_reply",
      fullDatabaseId: "7055946193",
      author: { __typename: "User", login: "fitchmultz" },
      body: "> Please fix the\nPatched the watcher sleep path.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946193",
      createdAt: "2026-11-21T02:37:20Z",
      updatedAt: "2026-11-21T02:37:20Z",
      isMinimized: false,
    };
    const ambiguousStillBlocked = await watch([
      {
        ...baseState,
        issueComments: [sharedA, sharedB, ambiguousQuoteReply],
      },
    ]);
    assert.equal(ambiguousStillBlocked.code, 3, ambiguousStillBlocked.out);
    assert.equal(ambiguousStillBlocked.lines[0], "BLOCKED: 2 unaddressed PR comments");

    // One reply quoting two distinct findings in separate blocks clears both.
    const multiFindingReply = {
      id: "IC_multi_reply",
      fullDatabaseId: "7055946194",
      author: { __typename: "User", login: "fitchmultz" },
      body: "> Please fix the race in the watcher sleep path before merging.\nFixed sleep race.\n\n> Please fix the flaky exact-hosts job; it timed out twice.\nStabilized exact-hosts.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946194",
      createdAt: "2026-11-21T02:37:30Z",
      updatedAt: "2026-11-21T02:37:30Z",
      isMinimized: false,
    };
    const multiCleared = await watch([
      {
        ...baseState,
        issueComments: [sharedA, sharedB, multiFindingReply],
      },
    ]);
    assert.equal(multiCleared.code, 0, multiCleared.out);
    assert.equal(multiCleared.lines[0], "READY");

    // A full-comment quote containing a shared boilerplate header line still uniquely clears its target.
    const boilerBot1 = {
      id: "IC_boiler_1",
      fullDatabaseId: "7055946195",
      author: { __typename: "Bot", login: "scanner" },
      body: "**Severity:** high\nFix path traversal in upload handler.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946195",
      createdAt: "2026-11-21T02:38:00Z",
      updatedAt: "2026-11-21T02:38:00Z",
      isMinimized: false,
    };
    const boilerBot2 = {
      id: "IC_boiler_2",
      fullDatabaseId: "7055946196",
      author: { __typename: "Bot", login: "scanner" },
      body: "**Severity:** high\nValidate redirect host before following.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946196",
      createdAt: "2026-11-21T02:38:10Z",
      updatedAt: "2026-11-21T02:38:10Z",
      isMinimized: false,
    };
    const fullQuoteBoiler1 = {
      id: "IC_boiler_reply_1",
      fullDatabaseId: "7055946197",
      author: { __typename: "User", login: "fitchmultz" },
      body: "> **Severity:** high\n> Fix path traversal in upload handler.\nFixed upload path normalization.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946197",
      createdAt: "2026-11-21T02:38:20Z",
      updatedAt: "2026-11-21T02:38:20Z",
      isMinimized: false,
    };
    const onlySecondRemains = await watch([
      {
        ...baseState,
        issueComments: [boilerBot1, boilerBot2, fullQuoteBoiler1],
      },
    ]);
    assert.equal(onlySecondRemains.code, 3, onlySecondRemains.out);
    assert.equal(onlySecondRemains.lines[0], "BLOCKED: 1 unaddressed PR comment");
    assert.match(onlySecondRemains.out, /Validate redirect host/);

    const deployBot = {
      id: "IC_deploy_1",
      fullDatabaseId: "7055946200",
      author: { __typename: "Bot", login: "cloudflare-workers-and-pages" },
      body: "Preview deployed to https://preview.example.com",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946200",
      createdAt: "2026-11-21T02:34:00Z",
      updatedAt: "2026-11-21T02:34:00Z",
      isMinimized: false,
    };
    const linearLinkbackBot = {
      id: "IC_linear_linkback_1",
      fullDatabaseId: "7055946201",
      author: { __typename: "Bot", login: "linear-code" },
      body: "<!-- linear-linkback -->\nIssue description mentioning `fix-if-cheap` cleanup.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946201",
      createdAt: "2026-11-21T02:34:10Z",
      updatedAt: "2026-11-21T02:34:10Z",
      isMinimized: false,
    };
    const tarsSummaryBot = {
      id: "IC_tars_summary_1",
      fullDatabaseId: "7055946202",
      author: { __typename: "Bot", login: "workos-tars" },
      body: "<!-- tars-review -->\n**blocks · medium**\nSee inline threads for details.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946202",
      createdAt: "2026-11-21T02:34:20Z",
      updatedAt: "2026-11-21T02:34:20Z",
      isMinimized: false,
    };
    const piTarsSummaryBot = {
      id: "IC_pi_tars_summary_1",
      fullDatabaseId: "7055946203",
      author: { __typename: "Bot", login: "workos-tars" },
      body: "<!-- pi-tars -->\n**blocks · medium**\nSummary updated.",
      url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946203",
      createdAt: "2026-11-21T02:34:30Z",
      updatedAt: "2026-11-21T02:34:30Z",
      isMinimized: false,
    };
    const ignored = await watch([
      {
        ...baseState,
        issueComments: [
          { ...grokComment, isMinimized: true },
          deployBot,
          linearLinkbackBot,
          tarsSummaryBot,
          piTarsSummaryBot,
        ],
      },
    ]);
    assert.equal(ignored.code, 0, ignored.out);
    assert.equal(ignored.lines[0], "READY");

    // 4. Configured text reviewer verdicts in GraphQL (no `[bot]` suffix) are handled by reviewerStates,
    //    not flagged as unaddressed comments.
    const greptileState = {
      pullRequest: open({ author: { __typename: "User", login: "fitchmultz" }, reviewDecision: "REVIEW_REQUIRED" }),
      checkRuns: [check("Review bot", "success")],
      comments: [
        {
          user: { login: "greptile-apps[bot]" },
          updated_at: "2026-11-10T16:30:56Z",
          body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
        },
      ],
      issueComments: [
        {
          id: "IC_greptile_1",
          fullDatabaseId: "7055946300",
          author: { __typename: "Bot", login: "greptile-apps" },
          body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
          url: "https://github.com/acme/app/pull/418#issuecomment-7055946300",
          createdAt: "2026-11-10T16:30:56Z",
          updatedAt: "2026-11-10T16:30:56Z",
          isMinimized: false,
        },
      ],
      rules: [],
    };
    const greptileReady = await watch([greptileState], { repo: "acme/app" });
    assert.equal(greptileReady.code, 0, greptileReady.out);
    assert.equal(greptileReady.lines[0], "READY");

    // 5. When a PR has >100 conversation comments (`hasPreviousPage: true`), watch-pr paginates all comments
    //    so an older unaddressed comment is still caught.
    const paginated = await watch([
      {
        ...baseState,
        issueCommentsHasPreviousPage: true,
        issueComments: [deployBot],
        allIssueComments: [grokComment, deployBot],
      },
    ]);
    assert.equal(paginated.code, 3, paginated.out);
    assert.equal(paginated.lines[0], "BLOCKED: 1 unaddressed PR comment");
    assert.match(paginated.out, /Grok Bot \(PR Review\)/);
  },
);

nodeTest("minimizing an old Greptile exclusion does not hide a newer head rejection", async () => {
  const author = { __typename: "Bot", login: "greptile-apps" };
  const exclusion = {
    author,
    body: "<!-- greptile-status -->\nPR author is in the excluded authors list.",
    createdAt: "2026-11-21T02:31:00Z",
    updatedAt: "2026-11-21T02:34:00Z",
    lastEditedAt: null,
    isMinimized: true,
  };
  const rejection = {
    author,
    body: `Confidence Score: 2/5\nLast reviewed commit: /commit/${HEAD}`,
    createdAt: "2026-11-21T02:32:00Z",
    updatedAt: "2026-11-21T02:32:00Z",
    lastEditedAt: null,
  };
  const state = { pullRequest: open(), checkRuns: [check("Review bot", "success")] };
  const options = { repo: "acme/app" };
  const blocked = await watch([{ ...state, issueComments: [exclusion, rejection] }], options);
  assert.equal(blocked.code, 8, blocked.out);
  assert.match(defined(blocked.lines[0]), /Greptile did not sign off: 2\/5 on abe04d4/);
  assert.ok(blocked.calls.some(({ argv }) => argv.some((arg) => arg.includes("createdAt lastEditedAt isMinimized"))));

  // Sticky review comments can predate another score but carry a newer verdict.
  const sticky = {
    ...rejection,
    body: `Confidence Score: 5/5\nLast reviewed commit: /commit/${HEAD}`,
    createdAt: "2026-11-21T02:30:00Z",
    updatedAt: "2026-11-21T02:33:00Z",
    lastEditedAt: "2026-11-21T02:33:00Z",
  };
  const ready = await watch(
    [
      {
        ...state,
        issueCommentsHasPreviousPage: true,
        issueComments: [rejection],
        allIssueComments: [sticky, rejection],
      },
    ],
    options,
  );
  assert.equal(ready.code, 0, ready.out);
  assert.ok(ready.lines.includes("  Greptile: 5/5 on abe04d4"));
  assert.ok(
    ready.calls.some(({ argv }) =>
      argv.some((arg) => arg.includes("comments(first:100,after:$endCursor)") && arg.includes("lastEditedAt")),
    ),
  );
});

nodeTest("a dismissed review's retained score cannot sign off on the head", async () => {
  const review = {
    user: { login: "greptile-apps[bot]" },
    commit_id: HEAD,
    submitted_at: "2026-11-21T02:33:00Z",
    body: "Confidence Score: 5/5",
  };
  const state = { pullRequest: open(), checkRuns: [check("Review bot", "success")] };
  const options = { repo: "acme/app" };
  const dismissed = await watch([{ ...state, reviews: [{ ...review, state: "DISMISSED" }] }], options);
  assert.equal(dismissed.code, 5, dismissed.out);
  assert.match(defined(dismissed.lines[0]), /Greptile: no review found/);

  const rejection = {
    ...review,
    submitted_at: "2026-11-21T02:32:00Z",
    body: "Confidence Score: 2/5",
    state: "COMMENTED",
  };
  const blocked = await watch([{ ...state, reviews: [rejection, { ...review, state: "DISMISSED" }] }], options);
  assert.equal(blocked.code, 8, blocked.out);
  assert.match(defined(blocked.lines[0]), /Greptile did not sign off: 2\/5 on abe04d4/);

  const commented = await watch([{ ...state, reviews: [rejection, { ...review, state: "COMMENTED" }] }], options);
  assert.equal(commented.code, 0, commented.out);
  assert.ok(commented.lines.includes("  Greptile: 5/5 on abe04d4"));
});

nodeTest("same-second inconclusive review evidence gives the same verdict in either order", async () => {
  const author = { __typename: "Bot", login: "greptile-apps" };
  const time = "2026-11-21T02:33:00Z";
  const comment = { author, createdAt: time, updatedAt: time, lastEditedAt: null };
  const unbound = { ...comment, body: "Confidence Score: 2/5" };
  const stale = { ...comment, body: `Confidence Score: 2/5\nLast reviewed commit: /commit/${OLD}` };
  const progress = { ...comment, body: "<!-- greptile-status -->\nReview in progress." };
  const state = { pullRequest: open(), checkRuns: [check("Review bot", "success")] };
  for (const [other, code, reason] of /** @type {const} */ ([
    [stale, 9, /Greptile: 2\/5, but its text does not name a commit/],
    [progress, 5, /Greptile: review in progress/],
  ])) {
    for (const issueComments of [
      [unbound, other],
      [other, unbound],
    ]) {
      const result = await watch([{ ...state, issueComments }], { repo: "acme/app" });
      assert.equal(result.code, code, result.out);
      assert.match(defined(result.lines[0]), reason);
    }
  }
});

nodeTest(
  "resolved review threads with newer non-author severity or human replies surface and clear on PR-author reply",
  async () => {
    const baseState = {
      pullRequest: open({ author: { __typename: "User", login: "fitchmultz" } }),
      checkRuns: [...ciJobs("success"), ...reviewersPassed()],
      runs: [ciRun("pull_request")],
      workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
    };
    const rootGreptile = {
      id: "PRRC_root_1",
      fullDatabaseId: "3001",
      commit: { oid: OLD },
      originalCommit: { oid: OLD },
      author: { __typename: "Bot", login: "greptile-apps" },
      body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Stale root finding on older commit.',
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3001",
      createdAt: "2026-11-20T01:00:00Z",
      outdated: true,
    };
    const authorEarlyResolveReply = {
      id: "PRRC_author_1",
      fullDatabaseId: "3002",
      commit: { oid: OLD },
      originalCommit: { oid: OLD },
      author: { __typename: "User", login: "fitchmultz" },
      body: "Fixed in 11a9aa0.",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3002",
      createdAt: "2026-11-20T01:05:00Z",
      outdated: true,
    };
    const tarsBlocksReply = {
      id: "PRRC_tars_1",
      fullDatabaseId: "3003",
      commit: { oid: HEAD },
      originalCommit: { oid: HEAD },
      author: { __typename: "Bot", login: "tars-reviewer" },
      body: "**blocks · high**\nStill missing authorization check on workspace lookup.",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3003",
      createdAt: "2026-11-20T01:15:00Z",
      outdated: false,
    };
    const greptileP1Reply = {
      id: "PRRC_greptile_2",
      fullDatabaseId: "3004",
      commit: { oid: HEAD },
      originalCommit: { oid: HEAD },
      author: { __typename: "Bot", login: "greptile-apps" },
      body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Same bug remains on line 88.',
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3004",
      createdAt: "2026-11-20T01:16:00Z",
      outdated: false,
    };
    /**
     * @param {string} id
     * @param {string} path
     * @param {number} line
     * @param {unknown[]} comments
     * @param {{rootComment?: unknown, totalCount?: number}} [options]
     */
    const makeResolved = (
      id,
      path,
      line,
      comments,
      { rootComment = comments[0], totalCount = comments.length } = {},
    ) => ({
      id,
      isResolved: true,
      isOutdated: false,
      path,
      line,
      originalLine: line,
      rootComment: { nodes: [rootComment] },
      comments: { totalCount, nodes: comments },
    });

    // 1. Resolved thread with newer TARS `blocks · high` reply surfaces in watch-pr and pr-threads --list.
    const tarsThread = makeResolved("PRRT_tars_resurfaced", "app/auth.ts", 88, [
      rootGreptile,
      authorEarlyResolveReply,
      tarsBlocksReply,
    ]);
    const blockedTars = await watch([{ ...baseState, threads: [tarsThread] }]);
    assert.equal(blockedTars.code, 3, blockedTars.out);
    assert.equal(blockedTars.lines[0], "BLOCKED: 1 resolved review thread with a new reply");
    assert.ok(blockedTars.lines.includes("unresolved review threads: 0 (+1 resolved with new reply)"), blockedTars.out);
    assert.ok(
      blockedTars.lines.includes(
        `  app/auth.ts:88 @tars-reviewer [resolved, new reply] [${HEAD.slice(0, 7)} head, 2026-11-20T01:15:00Z, blocks]: **blocks · high** Still missing authorization check on workspace lookup.`,
      ),
      blockedTars.out,
    );
    assert.doesNotMatch(blockedTars.out, /Stale root finding/);

    const listedTars = await runThreads([{ ...baseState, threads: [tarsThread] }], {
      args: ["418", "--repo", "fitchmultz/pi", "--list"],
    });
    assert.equal(listedTars.code, 0, listedTars.err);
    assert.match(listedTars.out, /^unresolved threads: 0 \(\+1 resolved with new reply\)$/m);
    assert.match(
      listedTars.out,
      /PRRT_tars_resurfaced\s+app\/auth\.ts:88\s+@tars-reviewer\s+abe04d4 \(head\)\s+2026-11-20T01:15:00Z\s+\[blocks\]\s+\[resolved, new reply\]\s+\(3 comments\)/,
    );
    assert.match(listedTars.out, /url: https:\/\/github\.com\/fitchmultz\/pi\/pull\/418#discussion_r3003/);
    assert.match(listedTars.out, /snippet: \*\*blocks · high\*\* Still missing authorization check/);
    assert.doesNotMatch(listedTars.out, /Stale root finding/);

    const listedTarsJson = await runThreads([{ ...baseState, threads: [tarsThread] }], {
      args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"],
    });
    assert.equal(listedTarsJson.code, 0, listedTarsJson.err);
    const tarsJson = parseObject(listedTarsJson.out);
    const listedThreads = objects(tarsJson["threads"]);
    assert.equal(tarsJson["unresolvedCount"], 0);
    assert.equal(tarsJson["resurfacedCount"], 1);
    assert.equal(listedThreads.length, 1);
    assert.equal(defined(listedThreads[0])["hasNewReply"], true);
    assert.equal(object(defined(listedThreads[0])["latestComment"])["id"], "PRRC_tars_1");

    // Greptile P1 badge reply on a resolved thread also surfaces.
    const greptileThread = makeResolved("PRRT_greptile_resurfaced", "app/auth.ts", 88, [
      rootGreptile,
      authorEarlyResolveReply,
      greptileP1Reply,
    ]);
    const blockedGreptile = await watch([{ ...baseState, threads: [greptileThread] }]);
    assert.equal(blockedGreptile.code, 3, blockedGreptile.out);
    assert.match(
      blockedGreptile.out,
      /app\/auth\.ts:88 @greptile-apps \[resolved, new reply\] \[abe04d4 head, 2026-11-20T01:16:00Z, p1\]: Same bug remains on line 88\./,
    );

    // 2. A later PR-author reply on the resolved thread clears the re-surfaced status automatically.
    const authorClearedReply = {
      id: "PRRC_author_2",
      fullDatabaseId: "3005",
      commit: { oid: HEAD },
      originalCommit: { oid: HEAD },
      author: { __typename: "User", login: "fitchmultz" },
      body: "Added the workspace authorization check in abe04d4.",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3005",
      createdAt: "2026-11-20T01:20:00Z",
      outdated: false,
    };
    const clearedThread = makeResolved("PRRT_tars_resurfaced", "app/auth.ts", 88, [
      rootGreptile,
      authorEarlyResolveReply,
      tarsBlocksReply,
      authorClearedReply,
    ]);
    const clearedWatch = await watch([{ ...baseState, threads: [clearedThread] }]);
    assert.equal(clearedWatch.code, 0, clearedWatch.out);
    assert.equal(clearedWatch.lines[0], "READY");

    const clearedList = await runThreads([{ ...baseState, threads: [clearedThread] }], {
      args: ["418", "--repo", "fitchmultz/pi", "--list"],
    });
    assert.equal(clearedList.code, 0, clearedList.err);
    assert.match(clearedList.out, /^unresolved threads: 0$/m);
    assert.doesNotMatch(clearedList.out, /PRRT_tars_resurfaced/);

    // 3. Polite bot confirmation without a severity tag (even quoting the old severity) does NOT block.
    const politeBotReply = {
      id: "PRRC_bot_ok",
      fullDatabaseId: "3006",
      commit: { oid: HEAD },
      originalCommit: { oid: HEAD },
      author: { __typename: "Bot", login: "greptile-apps" },
      body: "> **blocks · high** Still missing authorization check.\n\nLooks good now — verified fixed!",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3006",
      createdAt: "2026-11-20T01:25:00Z",
      outdated: false,
    };
    const politeThread = makeResolved("PRRT_bot_ok", "app/auth.ts", 88, [
      rootGreptile,
      authorEarlyResolveReply,
      politeBotReply,
    ]);
    const politeWatch = await watch([{ ...baseState, threads: [politeThread] }]);
    assert.equal(politeWatch.code, 0, politeWatch.out);
    assert.equal(politeWatch.lines[0], "READY");

    // 4. Newer human reviewer reply on a resolved thread surfaces even without a severity tag.
    const humanReply = {
      id: "PRRC_human_1",
      fullDatabaseId: "3007",
      commit: { oid: HEAD },
      originalCommit: { oid: HEAD },
      author: { __typename: "User", login: "teammate" },
      body: "Hold on — what if workspaceId is undefined for personal accounts?",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3007",
      createdAt: "2026-11-20T01:30:00Z",
      outdated: false,
    };
    const humanThread = makeResolved("PRRT_human_resurfaced", "app/auth.ts", 88, [
      rootGreptile,
      authorEarlyResolveReply,
      humanReply,
    ]);
    const blockedHuman = await watch([{ ...baseState, threads: [humanThread] }]);
    assert.equal(blockedHuman.code, 3, blockedHuman.out);
    assert.equal(blockedHuman.lines[0], "BLOCKED: 1 resolved review thread with a new reply");
    assert.ok(
      blockedHuman.lines.includes(
        `  app/auth.ts:88 @teammate [resolved, new reply] [${HEAD.slice(0, 7)} head, 2026-11-20T01:30:00Z]: Hold on — what if workspaceId is undefined for personal accounts?`,
      ),
      blockedHuman.out,
    );
  },
);
