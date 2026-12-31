import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  check,
  defined,
  objects,
  open,
  parseObject,
  runThreads,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { piReadyState } from "./fixtures/watch-pr-threads.mjs";

const PI_PR_URL = "https://github.com/fitchmultz/pi/pull/418";

/**
 * @param {{
 *   id: string,
 *   databaseId: string,
 *   author: { __typename?: string, login: string },
 *   body: string,
 *   createdAt: string,
 *   updatedAt?: string,
 *   lastEditedAt?: string | null,
 *   isMinimized?: boolean,
 * }} options
 */
function prComment({
  id,
  databaseId,
  author,
  body,
  createdAt,
  updatedAt = createdAt,
  lastEditedAt,
  isMinimized = false,
}) {
  return {
    id,
    fullDatabaseId: databaseId,
    author,
    body,
    url: `${PI_PR_URL}#issuecomment-${databaseId}`,
    createdAt,
    updatedAt,
    ...(lastEditedAt !== undefined ? { lastEditedAt } : {}),
    isMinimized,
  };
}

nodeTest("attributed review flags block watch-pr until minimized and cannot be cleared by quoting", async () => {
  const grokFlag = prComment({
    id: "IC_grok_1",
    databaseId: "7055945936",
    author: { login: "fitchmultz" },
    body: `Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n\n— Attributed to Grok Bot (PR Review)\n`,
    createdAt: "2026-11-21T02:29:47Z",
  });
  const state = { ...piReadyState(), issueComments: [grokFlag] };

  const blocked = await watch([state]);
  assert.equal(blocked.code, 3, blocked.out);
  assert.equal(blocked.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(blocked.out, new RegExp(`@fitchmultz \\(Grok Bot \\(PR Review\\)\\).*${HEAD.slice(0, 7)} head`));

  const listed = await runThreads([state], { args: ["418", "--repo", "fitchmultz/pi", "--list"] });
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /unaddressed PR comments: 1/);
  assert.match(listed.out, /IC_grok_1.*Grok Bot \(PR Review\)/);
  assert.match(listed.out, new RegExp(`${PI_PR_URL}#issuecomment-7055945936`));

  const listedJson = await runThreads([state], { args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"] });
  assert.equal(listedJson.code, 0, listedJson.err);
  const payload = parseObject(listedJson.out);
  assert.equal(payload["unaddressedCommentCount"], 1);
  assert.equal(defined(objects(payload["comments"])[0])["attribution"], "Grok Bot (PR Review)");

  // An author reply quoting the flag neither clears it nor creates a second flag.
  const quotedReply = prComment({
    id: "IC_reply_1",
    databaseId: "7055946000",
    author: { __typename: "User", login: "fitchmultz" },
    body: `> Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n> — Attributed to Grok Bot (PR Review)\n\nSwitched to mise.`,
    createdAt: "2026-11-21T02:32:00Z",
  });
  const stillBlocked = await watch([{ ...piReadyState(), issueComments: [grokFlag, quotedReply] }]);
  assert.equal(stillBlocked.code, 3, stillBlocked.out);
  assert.equal(stillBlocked.lines[0], "BLOCKED: 1 unaddressed PR comment");

  // Minimizing via `pr-threads --resolve IC_...` clears the flag.
  const resolved = await runThreads(
    [
      {
        ...piReadyState(),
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
    { args: ["--repo", "fitchmultz/pi", "--resolve", "IC_grok_1"] },
  );
  assert.equal(resolved.code, 0, resolved.err);
  assert.match(resolved.out, /^resolved: IC_grok_1$/m);
  assert.ok(defined(resolved.calls[1]).argv.some((arg) => arg.includes("minimizeComment")));

  const cleared = await watch([
    { ...piReadyState(), issueComments: [{ ...grokFlag, isMinimized: true }, quotedReply] },
  ]);
  assert.equal(cleared.code, 0, cleared.out);
  assert.equal(cleared.lines[0], "READY");
});

nodeTest("human and severity-tagged bot PR comments require explicit unique quotes or links to clear", async () => {
  const humanComment = prComment({
    id: "IC_human_1",
    databaseId: "7055946100",
    author: { __typename: "User", login: "teammate" },
    body: "Please also update the README before merging.",
    createdAt: "2026-11-21T02:33:00Z",
  });
  const taggedBotFinding = prComment({
    id: "IC_bot_sev_1",
    databaseId: "7055946150",
    author: { __typename: "Bot", login: "security-scanner" },
    body: "[high] Avoid shell interpolation in build script.",
    createdAt: "2026-11-21T02:33:30Z",
  });
  const genericReply = prComment({
    id: "IC_generic_1",
    databaseId: "7055946160",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Thanks, looking into these now.",
    createdAt: "2026-11-21T02:34:00Z",
  });
  const quoteHumanReply = prComment({
    id: "IC_quote_human_1",
    databaseId: "7055946170",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please also update the README before merging.\nUpdated README in the latest push.",
    createdAt: "2026-11-21T02:35:00Z",
  });
  const linkBotReply = prComment({
    id: "IC_link_bot_1",
    databaseId: "7055946180",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Fixed #issuecomment-7055946150 by passing arguments as an array.",
    createdAt: "2026-11-21T02:36:00Z",
  });

  const sharedA = prComment({
    id: "IC_shared_a",
    databaseId: "7055946191",
    author: { __typename: "User", login: "bob" },
    body: "Please fix the race in the watcher sleep path before merging.",
    createdAt: "2026-11-21T02:37:00Z",
  });
  const sharedB = prComment({
    id: "IC_shared_b",
    databaseId: "7055946192",
    author: { __typename: "User", login: "carol" },
    body: "Please fix the flaky exact-hosts job; it timed out twice.",
    createdAt: "2026-11-21T02:37:10Z",
  });
  const ambiguousQuoteReply = prComment({
    id: "IC_ambiguous_reply",
    databaseId: "7055946193",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please fix the\nPatched the watcher sleep path.",
    createdAt: "2026-11-21T02:37:20Z",
  });
  const multiFindingReply = prComment({
    id: "IC_multi_reply",
    databaseId: "7055946194",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please fix the race in the watcher sleep path before merging.\nFixed sleep race.\n\n> Please fix the flaky exact-hosts job; it timed out twice.\nStabilized exact-hosts.",
    createdAt: "2026-11-21T02:37:30Z",
  });

  const boilerBot1 = prComment({
    id: "IC_boiler_1",
    databaseId: "7055946195",
    author: { __typename: "Bot", login: "scanner" },
    body: "**Severity:** high\nFix path traversal in upload handler.",
    createdAt: "2026-11-21T02:38:00Z",
  });
  const boilerBot2 = prComment({
    id: "IC_boiler_2",
    databaseId: "7055946196",
    author: { __typename: "Bot", login: "scanner" },
    body: "**Severity:** high\nValidate redirect host before following.",
    createdAt: "2026-11-21T02:38:10Z",
  });
  const fullQuoteBoiler1 = prComment({
    id: "IC_boiler_reply_1",
    databaseId: "7055946197",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> **Severity:** high\n> Fix path traversal in upload handler.\nFixed upload path normalization.",
    createdAt: "2026-11-21T02:38:20Z",
  });

  const cases = [
    {
      name: "generic reply clears neither human nor tagged bot",
      issueComments: [humanComment, taggedBotFinding, genericReply],
      code: 3,
      firstLine: "BLOCKED: 2 unaddressed PR comments",
      match: null,
    },
    {
      name: "quoting human clears only human comment",
      issueComments: [humanComment, taggedBotFinding, quoteHumanReply],
      code: 3,
      firstLine: "BLOCKED: 1 unaddressed PR comment",
      match: /@security-scanner.*high/,
    },
    {
      name: "quoting human and linking bot clears both",
      issueComments: [humanComment, taggedBotFinding, quoteHumanReply, linkBotReply],
      code: 0,
      firstLine: "READY",
      match: null,
    },
    {
      name: "ambiguous prefix quote clears neither",
      issueComments: [sharedA, sharedB, ambiguousQuoteReply],
      code: 3,
      firstLine: "BLOCKED: 2 unaddressed PR comments",
      match: null,
    },
    {
      name: "separate quote blocks clear both targets",
      issueComments: [sharedA, sharedB, multiFindingReply],
      code: 0,
      firstLine: "READY",
      match: null,
    },
    {
      name: "full quote with shared boilerplate clears only its target",
      issueComments: [boilerBot1, boilerBot2, fullQuoteBoiler1],
      code: 3,
      firstLine: "BLOCKED: 1 unaddressed PR comment",
      match: /Validate redirect host/,
    },
  ];

  for (const { name, issueComments, code, firstLine, match } of cases) {
    const result = await watch([{ ...piReadyState(), issueComments }]);
    assert.equal(result.code, code, `${name}: ${result.out}`);
    assert.equal(result.lines[0], firstLine, `${name}: ${result.out}`);
    if (match !== null) {
      assert.match(result.out, match, `${name}: ${result.out}`);
    }
  }
});

nodeTest("watch-pr ignores non-actionable bot comments and paginates older conversation comments", async () => {
  const deployBot = prComment({
    id: "IC_deploy_1",
    databaseId: "7055946200",
    author: { __typename: "Bot", login: "cloudflare-workers-and-pages" },
    body: "Preview deployed to https://preview.example.com",
    createdAt: "2026-11-21T02:34:00Z",
  });
  const ignoredBots = [
    deployBot,
    prComment({
      id: "IC_linear_linkback_1",
      databaseId: "7055946201",
      author: { __typename: "Bot", login: "linear-code" },
      body: "<!-- linear-linkback -->\nIssue description mentioning `fix-if-cheap` cleanup.",
      createdAt: "2026-11-21T02:34:10Z",
    }),
    prComment({
      id: "IC_tars_summary_1",
      databaseId: "7055946202",
      author: { __typename: "Bot", login: "workos-tars" },
      body: "<!-- tars-review -->\n**blocks · medium**\nSee inline threads for details.",
      createdAt: "2026-11-21T02:34:20Z",
    }),
    prComment({
      id: "IC_pi_tars_summary_1",
      databaseId: "7055946203",
      author: { __typename: "Bot", login: "workos-tars" },
      body: "<!-- pi-tars -->\n**blocks · medium**\nSummary updated.",
      createdAt: "2026-11-21T02:34:30Z",
    }),
  ];

  const ignored = await watch([{ ...piReadyState(), issueComments: ignoredBots }]);
  assert.equal(ignored.code, 0, ignored.out);
  assert.equal(ignored.lines[0], "READY");

  // Configured text reviewer verdicts in GraphQL (no `[bot]` suffix) are handled by reviewerStates,
  // not flagged as unaddressed comments.
  const greptileReady = await watch(
    [
      {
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
          prComment({
            id: "IC_greptile_1",
            databaseId: "7055946300",
            author: { __typename: "Bot", login: "greptile-apps" },
            body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
            createdAt: "2026-11-10T16:30:56Z",
          }),
        ],
        rules: [],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(greptileReady.code, 0, greptileReady.out);
  assert.equal(greptileReady.lines[0], "READY");

  // When >100 conversation comments exist (`hasPreviousPage: true`), watch-pr paginates to catch older flags.
  const olderFlag = prComment({
    id: "IC_grok_old",
    databaseId: "7055945936",
    author: { login: "fitchmultz" },
    body: `Review flag on head ${HEAD.slice(0, 8)}: use mise instead.\n\n— Attributed to Grok Bot (PR Review)\n`,
    createdAt: "2026-11-21T02:29:47Z",
  });
  const paginated = await watch([
    {
      ...piReadyState(),
      issueCommentsHasPreviousPage: true,
      issueComments: [deployBot],
      allIssueComments: [olderFlag, deployBot],
    },
  ]);
  assert.equal(paginated.code, 3, paginated.out);
  assert.equal(paginated.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(paginated.out, /Grok Bot \(PR Review\)/);
});

nodeTest(
  "minimizing an old Greptile exclusion does not hide a newer head rejection, while sticky edits count",
  async () => {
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
    assert.match(defined(blocked.lines[0]), new RegExp(`Greptile did not sign off: 2/5 on ${HEAD.slice(0, 7)}`));
    assert.ok(
      blocked.calls.some(({ argv }) =>
        argv.some((arg) => /\bcreatedAt\b/.test(arg) && /\blastEditedAt\b/.test(arg) && /\bisMinimized\b/.test(arg)),
      ),
    );

    // Sticky review comments can predate another score but carry a newer verdict via lastEditedAt.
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
    assert.match(ready.out, new RegExp(`Greptile: 5/5 on ${HEAD.slice(0, 7)}`));
    assert.ok(
      ready.calls.some(({ argv }) =>
        argv.some(
          (arg) =>
            /\bcomments\s*\(\s*first\s*:\s*\d+\s*,\s*after\s*:\s*\$\w+\s*\)/.test(arg) && /\blastEditedAt\b/.test(arg),
        ),
      ),
    );
  },
);

nodeTest("a dismissed review's retained score cannot sign off on the head", async () => {
  const passReview = {
    user: { login: "greptile-apps[bot]" },
    commit_id: HEAD,
    submitted_at: "2026-11-21T02:33:00Z",
    body: "Confidence Score: 5/5",
  };
  const rejection = {
    ...passReview,
    submitted_at: "2026-11-21T02:32:00Z",
    body: "Confidence Score: 2/5",
    state: "COMMENTED",
  };
  const state = { pullRequest: open(), checkRuns: [check("Review bot", "success")] };

  const cases = [
    { reviews: [{ ...passReview, state: "DISMISSED" }], code: 5, expected: /Greptile: no review found/ },
    {
      reviews: [rejection, { ...passReview, state: "DISMISSED" }],
      code: 8,
      expected: /Greptile did not sign off: 2\/5/,
    },
    { reviews: [rejection, { ...passReview, state: "COMMENTED" }], code: 0, expected: /Greptile: 5\/5 on abe04d4/ },
  ];

  for (const { reviews, code, expected } of cases) {
    const result = await watch([{ ...state, reviews }], { repo: "acme/app" });
    assert.equal(result.code, code, result.out);
    assert.match(result.out, expected);
  }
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
