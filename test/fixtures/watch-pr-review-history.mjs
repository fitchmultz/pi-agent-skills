import { HEAD } from "../../test-support/watch-pr-verdict-fixtures.mjs";

export const REVIEW = "Review bot";
export const TIMED_CHECK_REVIEW = { name: REVIEW, check: REVIEW, timeoutSeconds: 45 };
export const NEXT_HEAD = "c123456789abcdef0123456789abcdef01234567";

/** @param {string} before @param {string} after @param {number} minute */
export function forcePush(before, after, minute) {
  return {
    createdAt: `2026-12-30T12:${String(minute).padStart(2, "0")}:00Z`,
    beforeCommit: { oid: before },
    afterCommit: { oid: after },
  };
}

/** @param {{ calls: readonly import("../../test-support/watch-pr-verdict-fixtures.mjs").CliCall[] }} result */
export function priorReads(result) {
  return result.calls.flatMap(({ argv }) => {
    const sha = /\/commits\/([^/]+)\/check-runs/.exec(argv[1] ?? "")?.[1];
    return sha !== undefined && sha !== HEAD ? [sha] : [];
  });
}
