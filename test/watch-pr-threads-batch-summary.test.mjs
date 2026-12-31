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
  runThreads,
  stringValue,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { richThread } from "./fixtures/watch-pr-threads.mjs";

/** @import { JsonObject, Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

const SUMMARY_CONFIG = { acme: { gh: "gh-work", summaryBot: "Review-App[bot]" } };
const SUMMARY_ARGS = ["418", "--repo", "acme/app", "--batch", "$INPUT_FILE"];
const SUMMARY_URL = "https://github.com/acme/app/pull/418";
const HUMAN = { __typename: "User", login: "reviewer" };
const REVIEW_BOT = { __typename: "Bot", login: "review-app" };
const OWNER = { __typename: "User", login: "author" };

/**
 * @param {string} key
 * @param {{ __typename: string, login: string }} [author]
 * @param {boolean} [replies]
 */
function summaryFinding(key, author = REVIEW_BOT, replies = false) {
  const id = `PRRT_${key}`;
  const root = { id: `PRRC_${key}`, url: `${SUMMARY_URL}#discussion_r${key}`, author, body: `Finding ${key}` };
  const nodes = replies ? [root, { id: "PRRC_followup", author: HUMAN, body: "One more question" }] : [root];
  const target = {
    id,
    pullRequest: { number: 418, repository: { nameWithOwner: "acme/app" }, headRefOid: HEAD },
    root: { nodes: [root] },
    latest: { totalCount: nodes.length, nodes },
  };
  return {
    item: {
      id,
      body: `Fixed in abc1234.\n\n[Evidence](${SUMMARY_URL}#issuecomment-4) for ${key}.\n`,
      resolve: true,
      expectedLatestCommentId: defined(nodes.at(-1)).id,
    },
    thread: { ...richThread({ id }), rootComment: target.root, comments: target.latest },
    root,
    target,
  };
}

/**
 * @param {ReturnType<typeof summaryFinding>[]} findings
 * @returns {Poll}
 */
function summaryPoll(findings) {
  return {
    pullRequest: open({ url: SUMMARY_URL, author: OWNER, id: "PR_example" }),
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

/**
 * @param {Poll} state
 * @param {JsonObject[]} inputFile
 */
async function summaryBatch(state, inputFile) {
  const result = await runThreads([state], { args: SUMMARY_ARGS, config: SUMMARY_CONFIG, inputFile });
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
    const b = summaryFinding("102", { ...REVIEW_BOT, login: "review-app[bot]" });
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

    // Unterminated code fence stays quoted inside its own blockquote so later entries remain linked.
    const saved = defined(poll.summary?.comments?.[0]);
    assert.match(saved.body, /^> ```js$/m);
    assert.match(saved.body, /^> const x = 1;$/m);
    const markerA = saved.body.indexOf("<!-- watch-pr:PRRT_101 -->");
    const linkB = saved.body.indexOf(`](${b.root.url})`);
    const markerB = saved.body.indexOf("<!-- watch-pr:PRRT_102 -->");
    assert.ok(saved.body.includes(`](${a.root.url})`) && markerA > 0 && linkB > markerA && markerB > linkB);

    // Corrupted existing link refuses to overwrite without mutating.
    const broken = { ...saved, body: saved.body.replace("[src/app.ts:42]", "]") };
    const refused = await summaryBatch({ ...summaryPoll([a]), comments: [broken] }, [a.item]);
    assert.equal(refused.code, 7);
    assert.equal(refused.mutations.length, 0);

    // Appending across batches deduplicates moved-line threads and ignores foreign/unrelated comments.
    const movedA = { ...a, thread: { ...a.thread, line: 48 } };
    const next = summaryPoll([movedA, c]);
    const unrelatedIssue = {
      id: "IC_unrelated",
      author: HUMAN,
      url: `${SUMMARY_URL}#issuecomment-4`,
      body: "Please also verify the rollback",
      createdAt: "2026-10-30T10:00:00Z",
    };
    next.comments = [unrelatedIssue, { ...saved, author: HUMAN, id: "IC_foreign" }, saved];

    const updated = await summaryBatch(next, [movedA.item, c.item]);
    assert.equal(updated.code, 0, updated.out);
    assert.match(defined(updated.mutations[0]), /updateIssueComment/);
    const edited = defined(next.summary?.comments?.at(-1));
    assert.ok(edited.body.startsWith(saved.body));
    assert.equal(edited.body.split(a.root.url).length, 2);
    assert.ok(edited.body.includes(c.root.url));

    // Retrying an already-summarized thread resolves without rewriting the summary.
    const retry = await summaryBatch({ ...summaryPoll([movedA, c]), comments: [edited] }, [c.item]);
    assert.equal(retry.code, 0, retry.out);
    assert.equal(retry.mutations.length, 1);
    assert.match(defined(retry.mutations[0]), /resolveReviewThread/);

    // Listing omits the review summary comment while keeping unrelated comments visible.
    const listed = await runThreads(
      [{ ...summaryPoll([movedA, c]), comments: [unrelatedIssue, { ...edited, createdAt: "2026-10-30T11:00:00Z" }] }],
      { args: ["418", "--repo", "acme/app", "--list", "--json"], config: SUMMARY_CONFIG },
    );
    assert.deepEqual(
      objects(parseObject(listed.out)["comments"]).map(({ id }) => id),
      ["IC_unrelated"],
    );
  },
);

nodeTest("pr-threads --batch falls back inline on summary overflow and counts Unicode code points", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const seed = summaryPoll([a]);
  const initial = await summaryBatch(seed, [a.item]);
  assert.equal(initial.code, 0, initial.out);

  const saved = defined(seed.summary?.comments?.[0]);
  const full = { ...saved, body: saved.body.padEnd(65_536, "x") };
  const overflowPoll = { ...summaryPoll([b, a]), comments: [full] };
  const overflow = await summaryBatch(overflowPoll, [b.item, a.item]);
  assert.equal(overflow.code, 0, overflow.out);
  assert.equal(overflow.mutations.length, 3);
  assert.match(defined(overflow.mutations[0]), /addPullRequestReviewThreadReply/);
  assert.equal(object(defined(overflow.receipts[0])["reply"])["id"], "PRRC_reply_1");
  assert.equal(object(defined(overflow.receipts[1])["summary"])["id"], full.id);
  assert.equal(overflowPoll.summary?.comments, undefined);

  // 60,000 supplementary-plane emoji fit under GitHub's 65,536 code-point cap and write via stdin.
  const emojiFinding = summaryFinding("3");
  emojiFinding.item.body = "🍎".repeat(60_000);
  const unicode = await summaryBatch(summaryPoll([emojiFinding]), [emojiFinding.item]);
  assert.equal(unicode.code, 0, unicode.out);
  assert.match(defined(unicode.mutations[0]), /addComment/);
  const write = defined(unicode.calls.find(({ input }) => input !== null));
  assert.deepEqual(write.argv.slice(0, 4), ["api", "graphql", "--input", "-"]);
  assert.ok(stringValue(object(write.input?.["variables"])["body"]).includes(emojiFinding.item.body));
});

nodeTest("pr-threads --batch keeps ineligible threads and non-author viewers inline", async () => {
  const ineligible = [
    summaryFinding("1", HUMAN),
    summaryFinding("2", { ...REVIEW_BOT, __typename: "User" }),
    summaryFinding("3", { ...REVIEW_BOT, login: "review-app-helper" }),
    summaryFinding("4", REVIEW_BOT, true),
    summaryFinding("5"),
  ];
  defined(ineligible.at(-1)).item.resolve = false;

  const inlineResult = await summaryBatch(
    summaryPoll(ineligible),
    ineligible.map(({ item }) => item),
  );
  assert.equal(inlineResult.code, 0, inlineResult.out);
  assert.equal(inlineResult.mutations.filter((query) => query.includes("addPullRequestReviewThreadReply")).length, 5);
  assert.ok(inlineResult.receipts.every(({ reply, summary }) => reply !== undefined && summary === undefined));

  // A verified non-author viewer keeps the whole batch inline with a single viewer check,
  // even when minimized duplicate summaries exist on the PR.
  const botFindings = [summaryFinding("10"), summaryFinding("11")];
  const poll = summaryPoll(botFindings);
  const minimized = { author: OWNER, id: "IC_old", body: "<!-- watch-pr:review-summary -->", isMinimized: true };
  poll.comments = [minimized, { ...minimized, id: "IC_duplicate" }];

  const nonAuthor = await summaryBatch(
    { ...poll, summary: { viewer: "another-contributor" } },
    botFindings.map(({ item }) => item),
  );
  assert.equal(nonAuthor.code, 0, nonAuthor.out);
  assert.equal(
    nonAuthor.calls.filter(({ argv }) => argv.some((arg) => /\bviewer\s*\{\s*login\s*\}/.test(arg))).length,
    1,
  );
  assert.ok(
    nonAuthor.receipts.every(
      ({ reply, summary, resolved }) => reply !== undefined && summary === undefined && resolved === true,
    ),
  );
  assert.equal(nonAuthor.mutations.length, 4);
});

nodeTest("pr-threads --batch blocks only a root with a late preflight reply", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const c = summaryFinding("3", HUMAN);
  const result = await summaryBatch(
    {
      ...summaryPoll([a, b, c]),
      summary: { preflight: { PRRT_2: summaryFinding("2", REVIEW_BOT, true).target } },
    },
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
  "pr-threads --batch leaves a thread open when the summary changes or disappears before resolution",
  async () => {
    const a = summaryFinding("1");
    const b = summaryFinding("2");
    for (const replacement of [
      null,
      { id: "IC_summary", author: OWNER, body: "Edited concurrently", isMinimized: false },
    ]) {
      const result = await summaryBatch({ ...summaryPoll([a, b]), summary: { atResolve: { PRRT_2: replacement } } }, [
        a.item,
        b.item,
      ]);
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
        ...summaryPoll([a, b]),
        dispositionErrors: {
          PRRT_1: { type: "NOT_FOUND", path: ["summary"], message: "Could not resolve IC_summary" },
        },
      },
      [a.item, b.item],
    );
    assert.equal(missing.code, 7);
    assert.match(stringValue(defined(missing.receipts[0])["error"]), /IC_summary/);
    assert.equal(missing.mutations.length, 1);
  },
);

nodeTest("pr-threads --batch refuses stale summaries and races, and accounts for uncertain writes", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const items = [a.item, b.item];
  const changed = summaryFinding("1", REVIEW_BOT, true).target;
  const stale = { ...a.target, pullRequest: { ...a.target.pullRequest, headRefOid: OLD } };

  // Pre-write safety checks block before any mutation.
  const existingSummary = {
    id: "IC_summary",
    author: OWNER,
    url: `${SUMMARY_URL}#issuecomment-10`,
    body: "<!-- watch-pr:review-summary -->\n## Review responses",
    isMinimized: false,
  };
  /** @type {Poll[]} */
  const preWriteBlocks = [
    { ...summaryPoll([a, b]), summary: { viewer: "" } },
    { ...summaryPoll([a, b]), summary: { preflight: { PRRT_1: stale } } },
    {
      ...summaryPoll([a, b]),
      comments: [existingSummary],
      summary: { comments: [{ ...existingSummary, body: `${existingSummary.body} newer edit` }] },
    },
  ];
  for (const state of preWriteBlocks) {
    const blocked = await summaryBatch(state, items);
    assert.equal(blocked.code, 7);
    assert.equal(blocked.mutations.length, 0);
  }

  // Uncertain summary writes account for every item in the group.
  /** @type {Poll[]} */
  const uncertainWrites = [
    { ...summaryPoll([a, b]), summary: { confirmed: false } },
    { ...summaryPoll([a, b]), summary: { lost: true } },
  ];
  for (const state of uncertainWrites) {
    const failed = await summaryBatch(state, items);
    assert.equal(failed.code, 7);
    assert.equal(failed.mutations.length, 1);
    assert.ok(
      failed.receipts.every(({ status, uncertainAction }) => status === "uncertain" && uncertainAction === "summary"),
    );
  }

  // Post-summary thread race leaves both threads unresolved (partial).
  const raced = await summaryBatch(
    {
      ...summaryPoll([a, b]),
      dispositions: { PRRT_1: [changed], PRRT_2: [stale] },
      summary: { preflight: { PRRT_1: a.target, PRRT_2: b.target } },
    },
    items,
  );
  assert.equal(raced.code, 7);
  assert.equal(raced.mutations.length, 1);
  assert.ok(raced.receipts.every(({ status, resolved }) => status === "partial" && resolved === false));

  // Unconfirmed resolve after summary publication reports partial + uncertainAction on the failed item.
  const partial = await summaryBatch({ ...summaryPoll([a, b]), resolveConfirmed: false }, items);
  assert.equal(partial.code, 7);
  assert.deepEqual(
    partial.receipts.map(({ status, uncertainAction }) => [status, uncertainAction]),
    [
      ["partial", "resolve"],
      ["partial", undefined],
    ],
  );
});
