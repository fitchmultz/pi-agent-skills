import { EXIT } from "./verdict.mjs";
import { matchesReviewerCheckName, matchingVerifiedChecks, staleCheckCap, staleCheckText } from "./verdict-checks.mjs";

/**
 * @param {{
 *   facts: import("./github.mjs").PrFacts,
 *   checks: readonly import("./github.mjs").CheckItem[],
 *   names: readonly string[],
 *   required: readonly string[],
 *   stale: ReadonlyMap<string, import("./verdict-checks.mjs").StaleCheck>,
 *   reviewers: readonly import("./repo-config.mjs").ReviewerRule[],
 * }} input
 * @returns {import("./verdict.mjs").ReadinessOutcome}
 */
export function assessSelectedChecks({ facts, checks, names, required, stale, reviewers }) {
  const { head, baseRef } = facts;
  const matching = names.map((name) => ({
    name,
    checks: matchingVerifiedChecks(checks, name, baseRef, required),
  }));
  const failed = new Set(
    matching
      .flatMap((entry) => entry.checks)
      .filter((check) => check.state === "failed" || check.state === "skipped")
      .map((check) => `${check.name} (${check.detail ?? check.state})${check.link.length > 0 ? ` ${check.link}` : ""}`),
  );
  if (failed.size > 0) {
    return {
      kind: "blocked",
      exitCode: EXIT.failingChecks,
      reason: `selected checks failed: ${[...failed].join("; ")}`,
    };
  }
  /** @type {string[]} */
  const waiting = [];
  /** @type {number[]} */
  const staleCaps = [];
  for (const entry of matching) {
    if (entry.checks.length === 0) {
      const prior = stale.get(entry.name);
      const reason = prior === undefined ? `not started on ${head.slice(0, 7)}` : staleCheckText(prior, head);
      waiting.push(`${entry.name}: ${reason}`);
      if (prior !== undefined) {
        const caps = prior.checks.map((check) => {
          const configured = reviewers.flatMap((rule) =>
            rule.check !== undefined && matchesReviewerCheckName(check, rule.check, baseRef)
              ? [staleCheckCap(rule.timeoutSeconds)]
              : [],
          );
          return configured.length === 0 ? staleCheckCap(undefined) : Math.max(...configured);
        });
        staleCaps.push(Math.max(...caps));
      }
    } else if (entry.checks.some((check) => check.state === "pending")) {
      waiting.push(`${entry.name}: pending on ${head.slice(0, 7)}`);
    }
  }
  if (waiting.length === 0) {
    return { kind: "ready", exitCode: EXIT.ready };
  }
  return {
    kind: "waiting",
    waiting,
    ...(waiting.length === staleCaps.length ? { staleCheckTimeoutSeconds: Math.max(...staleCaps) } : {}),
  };
}
