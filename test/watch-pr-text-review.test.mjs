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
  thread,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @param {string} body @param {number} minute */
function greptileComment(body, minute) {
  return {
    user: { login: "greptile-apps[bot]" },
    updated_at: `2026-12-30T12:${String(minute).padStart(2, "0")}:00Z`,
    body,
  };
}

/** @param {string | null} commit @param {string} score @param {number} minute */
function greptileScore(commit, score, minute) {
  return greptileComment(`Confidence Score: ${score}${commit === null ? "" : `\n/commit/${commit}`}`, minute);
}

const exclusion = "<!-- greptile-status -->\nIn the excluded authors list.";
const progress = "<!-- greptile-status -->\nReview in progress.";
const options = { repo: "acme/app", args: ["--once", "--json"] };

for (const [name, comments, code, text] of /** @type {const} */ ([
  [
    "latest current-head score supersedes older scores and newer stale or unbound scores",
    [
      greptileScore(HEAD, "5/5", 2),
      greptileScore(OLD, "1/5", 3),
      greptileScore(null, "2/5", 4),
      greptileScore(HEAD, "3/5", 1),
    ],
    0,
    /5\/5 on abe04d4/,
  ],
  [
    "stale success cannot clear a current-head rejection",
    [greptileScore(OLD, "5/5", 3), greptileScore(HEAD, "3/5", 2)],
    8,
    /3\/5 on abe04d4/,
  ],
  [
    "new review progress supersedes the current score and an older exclusion",
    [greptileComment(progress, 3), greptileScore(HEAD, "3/5", 2), greptileComment(exclusion, 1)],
    5,
    /review in progress/,
  ],
  [
    "new review progress supersedes an older exclusion without a score",
    [greptileComment(progress, 2), greptileComment(exclusion, 1)],
    5,
    /review in progress/,
  ],
  [
    "new exclusion supersedes the current rejection",
    [greptileComment(exclusion, 5), greptileScore(HEAD, "3/5", 2)],
    0,
    /skipped \(excluded author\)/,
  ],
  [
    "old exclusion cannot mask a stale score",
    [greptileComment(exclusion, 1), greptileScore(OLD, "2/5", 3)],
    5,
    /2\/5 on 11a9aa0, not on this commit/,
  ],
  [
    "old exclusion cannot mask an unbound score",
    [greptileComment(exclusion, 1), greptileScore(null, "2/5", 3)],
    9,
    /2\/5, but its text does not name a commit/,
  ],
  [
    "current-head score beats an exclusion superseded by a stale score",
    [greptileScore(HEAD, "5/5", 1), greptileComment(exclusion, 2), greptileScore(OLD, "2/5", 3)],
    0,
    /5\/5 on abe04d4/,
  ],
  [
    "freeform text does not supersede an exclusion",
    [greptileComment(exclusion, 1), greptileComment("Reviewed the pull request overview.", 3)],
    0,
    /skipped \(excluded author\)/,
  ],
])) {
  nodeTest(`Greptile: ${name}`, async () => {
    const result = await watch(
      [{ pullRequest: open(), checkRuns: [check("Review bot", "success")], comments: [...comments] }],
      options,
    );
    assert.equal(result.code, code, result.out);
    const fields = parseObject(result.out);
    const reviewer = defined(objects(fields["reviewers"])[0]);
    assert.match(String(code === 0 ? reviewer["text"] : fields["reason"]), text);
  });
}

const sameSecond = {
  excluded: greptileComment(exclusion, 2),
  progress: greptileComment(progress, 2),
  stale: greptileScore(OLD, "2/5", 2),
  unbound: greptileScore(null, "2/5", 2),
  passed: greptileScore(HEAD, "5/5", 2),
  rejected: greptileScore(HEAD, "3/5", 2),
};

for (const [first, second, code, text] of /** @type {const} */ ([
  ["excluded", "stale", 5, /2\/5 on 11a9aa0, not on this commit/],
  ["excluded", "unbound", 9, /2\/5, but its text does not name a commit/],
  ["excluded", "progress", 5, /review in progress/],
  ["passed", "rejected", 8, /3\/5 on abe04d4/],
  ["passed", "progress", 5, /review in progress/],
  ["rejected", "progress", 8, /3\/5 on abe04d4/],
  ["passed", "stale", 0, /5\/5 on abe04d4/],
])) {
  nodeTest(`Greptile: tied ${first} and ${second} evidence is independent of API order`, async () => {
    const state = { pullRequest: open(), checkRuns: [check("Review bot", "success")] };
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      const result = await watch([{ ...state, comments: order.map((key) => sameSecond[key]) }], options);
      assert.equal(result.code, code, result.out);
      const fields = parseObject(result.out);
      assert.match(String(code === 0 ? defined(objects(fields["reviewers"])[0])["text"] : fields["reason"]), text);
    }
  });
}

nodeTest("a tied issue exclusion cannot mask a PR review tied to the head by GitHub", async () => {
  const result = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check("Review bot", "success")],
        comments: [sameSecond.excluded],
        reviews: [
          {
            user: { login: "greptile-apps[bot]" },
            submitted_at: sameSecond.excluded.updated_at,
            commit_id: HEAD,
            body: "Confidence Score: 2/5",
          },
        ],
      },
    ],
    options,
  );
  assert.equal(result.code, 8, result.out);
  assert.match(String(parseObject(result.out)["reason"]), /2\/5 on abe04d4/);
});

nodeTest("excluding Greptile's required score does not waive an unresolved review thread", async () => {
  const result = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check("Review bot", "success")],
        comments: [sameSecond.excluded],
        threads: [thread("a", 1, "Fix this")],
      },
    ],
    options,
  );
  assert.equal(result.code, 3, result.out);
});
