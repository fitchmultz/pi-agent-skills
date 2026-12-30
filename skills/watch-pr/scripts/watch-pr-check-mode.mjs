import { EXIT } from "./verdict.mjs";
import { matchingVerifiedChecks, staleCheckText } from "./verdict-checks.mjs";

/**
 * @param {{
 *   facts: import("./github.mjs").PrFacts,
 *   checks: readonly import("./github.mjs").CheckItem[],
 *   names: readonly string[],
 *   required: readonly string[],
 *   stale: ReadonlyMap<string, import("./verdict-checks.mjs").StaleCheck>,
 * }} input
 * @returns {import("./verdict.mjs").ReadinessOutcome}
 */
export function assessSelectedChecks({ facts, checks, names, required, stale }) {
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
  for (const entry of matching) {
    if (entry.checks.length === 0) {
      const prior = stale.get(entry.name);
      const reason = prior === undefined ? `not started on ${head.slice(0, 7)}` : staleCheckText(prior, head);
      waiting.push(`${entry.name}: ${reason}`);
    } else if (entry.checks.some((check) => check.state === "pending")) {
      waiting.push(`${entry.name}: pending on ${head.slice(0, 7)}`);
    }
  }
  return waiting.length > 0 ? { kind: "waiting", waiting } : { kind: "ready", exitCode: EXIT.ready };
}
