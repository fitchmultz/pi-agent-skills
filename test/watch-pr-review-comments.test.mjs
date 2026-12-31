import assert from "node:assert/strict";
import test from "node:test";
import {
  SEVERITY_TAGS,
  actionableThreads,
  formatVerdictThread,
  hasResurfacedReply,
  normalizeIssueComment,
  normalizeThread,
  parseSeverity,
  unaddressedIssueComments,
} from "../skills/watch-pr/scripts/threads.mjs";

const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OLD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

await test("parseSeverity matches TARS, Greptile, and Cursor tags without matching ordinary prose or backtracking", () => {
  /** @type {Array<[string, string]>} */
  const samples = [
    ["[blocks] Missing authorization guard", "blocks"],
    ["**blocks** — Missing authorization guard", "blocks"],
    ["**blocks · high**\nStill missing tenant check", "blocks"],
    ["blocks · high — Still missing tenant check", "blocks"],
    ["`fix-if-cheap`: simplify map lookup", "fix-if-cheap"],
    ["### [next-action] Track follow-up in issue", "next-action"],
    ["**Severity:** Critical\nDetails here", "critical"],
    ["**Severity**: High", "high"],
    ["**High Severity**\nUnchecked null dereference", "high"],
    ["### **Critical Severity**\nAuth bypass", "critical"],
    ["- **Medium Severity**\nLeaky handle", "medium"],
    ["**Low Severity**: unused variable", "low"],
    ["<!-- CURSOR_AUTOMATION_ID: 123 -->\n**Medium: Rate-limit wait floors on interval**", "medium"],
    ["🟡 **Low:** unused helper", "low"],
    ["Nit: prefer const over let", "nit"],
    ["<sub><b>[fix-if-cheap]</b></sub> Optional cleanup", "fix-if-cheap"],
    ["<b>High</b> - unchecked cast", "high"],
    ["<strong>Critical</strong> — missing guard", "critical"],
    ['<a href="https://greptile.com"><img alt="P0" src="https://img.shields.io/badge/P0-red" /></a> Auth bypass', "p0"],
    ['<img src="https://img.shields.io/badge/P1-orange" alt="P1" /> Missing null check', "p1"],
    ["**P1** Missing null check on session", "p1"],
    ["<b>P1</b> Résumé: this finding is long.", "p1"],
    ["![P2](https://img.shields.io/badge/P2-yellow) Consider caching lookup", "p2"],
    ["P3: minor naming suggestion", "p3"],
  ];
  for (const [body, expected] of samples) {
    assert.equal(parseSeverity(body), expected, body);
  }
  assert.equal(new Set(samples.map(([, tag]) => tag)).size, SEVERITY_TAGS.length);

  for (const prose of [
    "This blocks the event loop under load.",
    "High throughput paths should avoid allocation.",
    "Use the existing indexed predicate.",
    "We prioritize P1 incidents separately from P2 tasks.",
    "High Severity handling requires review before release.",
    '<img alt="Greptile logo" src="https://greptile.com/logo.png" /> Looks good now, fixed!',
  ]) {
    assert.equal(parseSeverity(prose), null, prose);
  }

  const started = performance.now();
  for (const divider of [
    `${"*".repeat(40)} divider`,
    "-".repeat(80),
    `|${"-".repeat(60)}|`,
    `${"### ".repeat(20)}Heading`,
  ]) {
    assert.equal(parseSeverity(divider), null, divider);
  }
  assert.ok(performance.now() - started < 500, "parseSeverity took too long on punctuation dividers");
});

await test("normalizeThread falls back to reply severity, originalCommit, and originalLine", () => {
  const normalized = normalizeThread(
    {
      id: "PRRT_1",
      isResolved: false,
      isOutdated: true,
      path: "src/foo.ts",
      line: null,
      originalLine: 19,
      comments: {
        nodes: [
          {
            id: "PRRC_1",
            fullDatabaseId: "42",
            commit: { oid: HEAD_SHA },
            originalCommit: { oid: OLD_SHA },
            author: { login: "reviewer" },
            body: "Please check error handling here.",
            url: "https://github.com/o/r/pull/1#discussion_r42",
            createdAt: "2026-11-20T00:00:00Z",
            outdated: true,
          },
          {
            id: "PRRC_2",
            fullDatabaseId: "43",
            commit: { oid: HEAD_SHA },
            originalCommit: { oid: HEAD_SHA },
            author: { login: "tars" },
            body: "Severity: blocks",
            url: "https://github.com/o/r/pull/1#discussion_r43",
            createdAt: "2026-11-20T00:05:00Z",
            outdated: false,
          },
        ],
      },
    },
    HEAD_SHA,
  );

  assert.equal(normalized.shortCommit, "bbbbbbb");
  assert.equal(normalized.onHead, false);
  assert.equal(normalized.severity, "blocks");
  assert.equal(normalized.commentCount, 2);
  assert.equal(normalized.line, 19);
});

await test("normalizeThread preserves root metadata on >20-comment threads, deduplicates short threads, and formats resurfaced replies", () => {
  const root = {
    id: "PRRC_1",
    fullDatabaseId: "1001",
    commit: { oid: HEAD_SHA },
    originalCommit: { oid: OLD_SHA },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: '<img alt="P1" src="https://example.test/p1.svg" /> Initial P1 finding.',
    url: "https://github.com/o/r/pull/1#discussion_r1001",
    createdAt: "2026-11-20T00:00:00Z",
    outdated: true,
  };
  const tail = Array.from({ length: 20 }, (_, i) => {
    const idx = i + 6;
    const isLast = idx === 25;
    return {
      id: `PRRC_${idx}`,
      fullDatabaseId: String(1000 + idx),
      commit: { oid: HEAD_SHA },
      originalCommit: { oid: HEAD_SHA },
      author: isLast ? { __typename: "Bot", login: "tars-reviewer" } : { __typename: "User", login: "fitchmultz" },
      body: isLast ? "**blocks · high** Still missing tenant check after refactor." : `Follow-up ${idx}`,
      url: `https://github.com/o/r/pull/1#discussion_r${1000 + idx}`,
      createdAt: `2026-11-20T00:${String(idx).padStart(2, "0")}:00Z`,
      outdated: false,
    };
  });

  const longThread = normalizeThread(
    {
      id: "PRRT_long",
      isResolved: true,
      isOutdated: false,
      path: "src/auth.ts",
      line: 88,
      rootComment: { nodes: [root] },
      comments: { totalCount: 25, nodes: tail },
    },
    HEAD_SHA,
    { prAuthor: "fitchmultz" },
  );

  assert.equal(longThread.author, "greptile-apps");
  assert.equal(longThread.databaseId, "1001");
  assert.equal(longThread.originalCommit, OLD_SHA);
  assert.equal(longThread.url, "https://github.com/o/r/pull/1#discussion_r1001");
  assert.equal(longThread.commentCount, 25);
  assert.equal(longThread.comments.length, 21);
  if (longThread.latestComment === null) {
    assert.fail("expected latestComment");
  }
  assert.equal(longThread.latestComment.id, "PRRC_25");
  assert.equal(longThread.latestComment.author, "tars-reviewer");
  assert.equal(longThread.latestComment.severity, "blocks");
  assert.equal(longThread.hasNewReply, true);
  assert.equal(hasResurfacedReply(longThread, "fitchmultz"), true);
  assert.match(
    formatVerdictThread(longThread),
    /^  src\/auth\.ts:88 @tars-reviewer \[resolved, new reply\] \[aaaaaaa head, 2026-11-20T00:25:00Z, blocks\]: \*\*blocks · high\*\* Still missing tenant check/,
  );

  const staleThread = normalizeThread(
    {
      id: "PRRT_stale",
      isResolved: false,
      isOutdated: true,
      path: "src/old.ts",
      line: 5,
      comments: {
        nodes: [
          {
            id: "PRRC_stale",
            commit: { oid: OLD_SHA },
            originalCommit: { oid: OLD_SHA },
            author: { login: "reviewer" },
            body: "Outdated finding.",
            outdated: true,
          },
        ],
      },
    },
    HEAD_SHA,
  );
  assert.match(formatVerdictThread(staleThread), /\[bbbbbbb older, outdated\]: Outdated finding\.$/);

  const shortThread = normalizeThread(
    {
      id: "PRRT_short",
      isResolved: true,
      path: "src/auth.ts",
      line: 88,
      rootComment: { nodes: [root] },
      comments: {
        totalCount: 2,
        nodes: [
          { ...root },
          {
            id: "PRRC_2",
            fullDatabaseId: "1002",
            commit: { oid: HEAD_SHA },
            originalCommit: { oid: HEAD_SHA },
            author: { __typename: "User", login: "fitchmultz" },
            body: "Fixed in latest commit.",
            url: "https://github.com/o/r/pull/1#discussion_r1002",
            createdAt: "2026-11-20T00:05:00Z",
            outdated: false,
          },
        ],
      },
    },
    HEAD_SHA,
    { prAuthor: "fitchmultz" },
  );
  assert.equal(shortThread.comments.length, 2);
  assert.equal(shortThread.commentCount, 2);
  assert.equal(shortThread.hasNewReply, false);
  assert.deepEqual(
    actionableThreads([longThread, shortThread], { prAuthor: "fitchmultz" }).resurfaced.map((t) => t.id),
    ["PRRT_long"],
  );
});

await test("unaddressedIssueComments does not treat a human reply as the PR author when prAuthor is null", () => {
  const finding = normalizeIssueComment(
    {
      id: "IC_bot_finding",
      author: { __typename: "Bot", login: "tars-reviewer" },
      body: "**Severity:** high\nFix the unguarded lookup.",
      url: "https://github.com/o/r/pull/1#issuecomment-1",
      createdAt: "2026-11-21T01:00:00Z",
    },
    null,
  );
  const humanReply = normalizeIssueComment(
    {
      id: "IC_human_reply",
      author: { __typename: "User", login: "teammate" },
      body: "Looking into this.",
      url: "https://github.com/o/r/pull/1#issuecomment-2",
      createdAt: "2026-11-21T01:05:00Z",
    },
    null,
  );

  assert.deepEqual(
    unaddressedIssueComments([finding, humanReply], { prAuthor: null }).map((comment) => comment.id),
    ["IC_bot_finding"],
  );
});

await test("unaddressedIssueComments skips automated Linear linkback and TARS summary bot comments", () => {
  const comments = [
    normalizeIssueComment(
      {
        id: "IC_linear_1",
        fullDatabaseId: "8001",
        author: { __typename: "Bot", login: "linear-code" },
        body: "<!-- linear-linkback -->\n<p>Linked issue description mentioning `fix-if-cheap` follow-up.</p>",
        url: "https://github.com/workos/tars/pull/2560#issuecomment-8001",
        createdAt: "2026-11-21T01:00:00Z",
        isMinimized: false,
      },
      HEAD_SHA,
    ),
    normalizeIssueComment(
      {
        id: "IC_tars_summary_1",
        fullDatabaseId: "8002",
        author: { __typename: "Bot", login: "workos-tars" },
        body: "<!-- tars-review:summary -->\n### Review summary\n- **blocks · medium** Check session token rotation",
        url: "https://github.com/workos/tars/pull/2560#issuecomment-8002",
        createdAt: "2026-11-21T01:01:00Z",
        isMinimized: false,
      },
      HEAD_SHA,
    ),
    normalizeIssueComment(
      {
        id: "IC_pi_tars_summary_1",
        fullDatabaseId: "8003",
        author: { __typename: "Bot", login: "workos-tars" },
        body: "<!-- pi-tars:review -->\n**blocks · medium**\nSummary updated for latest push.",
        url: "https://github.com/workos/tars/pull/2560#issuecomment-8003",
        createdAt: "2026-11-21T01:02:00Z",
        isMinimized: false,
      },
      HEAD_SHA,
    ),
  ];
  const realBotFinding = normalizeIssueComment(
    {
      id: "IC_real_bot_1",
      fullDatabaseId: "8004",
      author: { __typename: "Bot", login: "security-bot" },
      body: "**blocks · medium**\nMissing CSRF check on webhook endpoint.",
      url: "https://github.com/workos/tars/pull/2560#issuecomment-8004",
      createdAt: "2026-11-21T01:03:00Z",
      isMinimized: false,
    },
    HEAD_SHA,
  );
  const humanMentioningMarker = normalizeIssueComment(
    {
      id: "IC_human_marker_1",
      fullDatabaseId: "8005",
      author: { __typename: "User", login: "teammate" },
      body: "Can we also filter `<!-- linear-linkback -->` comments?",
      url: "https://github.com/workos/tars/pull/2560#issuecomment-8005",
      createdAt: "2026-11-21T01:04:00Z",
      isMinimized: false,
    },
    HEAD_SHA,
  );

  assert.deepEqual(
    comments.map((comment) => comment.severity),
    ["fix-if-cheap", "blocks", "blocks"],
  );
  assert.deepEqual(unaddressedIssueComments(comments, { prAuthor: "fitchmultz" }), []);
  assert.deepEqual(
    unaddressedIssueComments([...comments, realBotFinding, humanMentioningMarker], { prAuthor: "fitchmultz" }).map(
      (comment) => comment.id,
    ),
    ["IC_real_bot_1", "IC_human_marker_1"],
  );
});

await test("unaddressedIssueComments clears only the uniquely quoted finding across large threads", () => {
  const count = 160;
  const base = Date.UTC(2026, 0, 1);
  const findings = Array.from({ length: count }, (_, i) =>
    normalizeIssueComment(
      {
        id: `IC_t_${i}`,
        fullDatabaseId: String(1000 + i),
        author: { __typename: "User", login: "reviewer" },
        body: `Finding ${i}: fix the subtle race in component ${i} when queue drains.\nSecond line detail ${i}.`,
        url: `https://github.com/o/r/pull/1#issuecomment-${1000 + i}`,
        createdAt: new Date(base + i * 60_000).toISOString(),
        isMinimized: false,
      },
      null,
    ),
  );
  const replies = Array.from({ length: count }, (_, i) =>
    normalizeIssueComment(
      {
        id: `IC_r_${i}`,
        fullDatabaseId: String(5000 + i),
        author: { __typename: "User", login: "fitchmultz" },
        body: `> Finding 0: fix the subtle race in component 0 when queue drains.\nMarked checked ${i}.`,
        url: `https://github.com/o/r/pull/1#issuecomment-${5000 + i}`,
        createdAt: new Date(base + (count + i) * 60_000).toISOString(),
        isMinimized: false,
      },
      null,
    ),
  );

  const out = unaddressedIssueComments([...findings, ...replies], { prAuthor: "fitchmultz" });
  assert.equal(out.length, count - 1);
  assert.equal(out[0]?.id, "IC_t_1");
});
