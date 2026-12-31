import assert from "node:assert/strict";
import test from "node:test";
import {
  QueryError,
  createRateLimitBackoff,
  nextPollAt,
  rateLimitOf,
  readTogether,
} from "../skills/watch-pr/scripts/gh-client.mjs";

/**
 * @typedef {import("../skills/watch-pr/scripts/gh-client.mjs").RateLimitDecision} RateLimitDecision
 */

/**
 * @param {RateLimitDecision} decision
 * @returns {number}
 */
function waitSecondsOf(decision) {
  if (decision.action !== "wait") {
    assert.fail(`expected wait decision, got ${decision.action}`);
  }
  return decision.waitSeconds;
}

await test("ordinary polls slow down at three and ten minutes unless an interval is explicit", () => {
  /** @type {Array<[number, number]>} */
  const cases = [
    [0, 15],
    [179.9, 15],
    [180, 30],
    [599.9, 30],
    [600, 60],
    [3600, 60],
  ];
  for (const [elapsed, seconds] of cases) {
    assert.equal(nextPollAt(elapsed, undefined), elapsed + seconds);
    assert.equal(nextPollAt(elapsed, 60), elapsed + 60);
    assert.equal(nextPollAt(elapsed, 10), elapsed + 10);
  }
});

await test("rateLimitOf classifies 429 and secondary 403 responses without Retry-After as 60s secondary limits", () => {
  const now = 1_700_000_000_000;
  const responses = [
    { status: 429, headers: new Map(), body: { message: "Too Many Requests" } },
    { status: 403, headers: new Map(), body: { message: "You have exceeded a secondary rate limit." } },
  ];
  for (const response of responses) {
    assert.deepEqual(rateLimitOf(response, [], now), {
      kind: "secondary",
      notBefore: now + 60_000,
    });
  }
});

await test("createRateLimitBackoff preserves primary waits, doubles secondary waits until abort, and resets budget", () => {
  const now = 1_700_000_000_000;
  const primaryBackoff = createRateLimitBackoff({ now: () => now });
  assert.equal(waitSecondsOf(primaryBackoff.onRateLimit({ kind: "primary", notBefore: now + 95_000 })), 95);
  assert.equal(waitSecondsOf(primaryBackoff.onRateLimit({ kind: "primary", notBefore: now })), 60);

  const secondaryBackoff = createRateLimitBackoff({ interval: 60, maxFailures: 3, now: () => now });
  assert.equal(waitSecondsOf(secondaryBackoff.onRateLimit({ kind: "secondary", notBefore: now + 30_000 })), 30);
  assert.equal(waitSecondsOf(secondaryBackoff.onRateLimit({ kind: "secondary", notBefore: now + 30_000 })), 60);

  const third = secondaryBackoff.onRateLimit({ kind: "secondary", notBefore: now + 30_000 });
  assert.equal(third.action, "abort");
  assert.equal(third.kind, "queryFailed");
  assert.match(third.message, /hit 3 secondary limits/);

  secondaryBackoff.reset();
  assert.equal(waitSecondsOf(secondaryBackoff.onRateLimit({ kind: "secondary", notBefore: now + 15_000 })), 15);
});

await test("readTogether prefers terminal errors over retryable rate limits and picks the longest rate-limit wait", async () => {
  const now = 1_700_000_000_000;
  const shorter = new QueryError("rate 1", {
    retryable: true,
    rateLimit: { kind: "primary", notBefore: now + 10_000 },
  });
  const longer = new QueryError("rate 2", {
    retryable: true,
    rateLimit: { kind: "primary", notBefore: now + 90_000 },
  });
  await assert.rejects(readTogether([Promise.reject(shorter), Promise.reject(longer)]), (error) => error === longer);

  const terminal = new QueryError("not found", { retryable: false });
  await assert.rejects(readTogether([Promise.reject(longer), Promise.reject(terminal)]), (error) => error === terminal);
});
