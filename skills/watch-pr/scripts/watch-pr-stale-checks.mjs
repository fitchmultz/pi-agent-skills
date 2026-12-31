import { QueryError, nextPollAt } from "./gh-client.mjs";
import { matchingVerifiedChecks } from "./verdict-checks.mjs";

/**
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {import("./verdict-checks.mjs").StaleCheck} StaleCheck
 * @typedef {Map<string, { checks: CheckItem[], checkedAt: number }>} PriorCheckCache
 */

// Revalidate older misses at the watcher's slow cadence, even if the head
// and its most recent predecessor are being watched at a shorter interval.
const OLDER_TIP_REFRESH_SECONDS = 60;

/**
 * @param {ReturnType<typeof import("./github.mjs").createGitHub>} github
 * @param {import("./repo-config.mjs").PrTarget} pr
 * @param {PriorCheckCache} cache
 * @param {() => number} elapsed
 */
export function createPriorCheckReader(github, pr, cache, elapsed) {
  /** @type {Set<string>} */
  const observedHeads = new Set();
  /** @type {Map<string, Map<number, string>>} */
  const workflowNames = new Map();

  /** @param {PrFacts} facts @param {string} sha */
  const scopeKey = ({ baseRef, headRef, headRepository }, sha) =>
    JSON.stringify([pr.owner, pr.repo, pr.number, baseRef, headRef, headRepository, sha]);

  /** @param {PrFacts} facts @param {string} sha @returns {Promise<CheckItem[]>} */
  async function read(facts, sha) {
    try {
      const { checks } = await github.commitChecks(pr, sha, { ...facts, head: sha });
      checks.sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
      return checks;
    } catch (error) {
      if (
        error instanceof QueryError &&
        !error.authError &&
        error.sso === undefined &&
        error.rateLimit === undefined &&
        (error.status === 404 || error.status === 422)
      ) {
        return [];
      }
      throw error;
    }
  }

  return {
    /** @param {string} head */
    observe(head) {
      observedHeads.delete(head);
      observedHeads.add(head);
    },
    /**
     * The check-runs API gives us the suite ID without the Actions workflow
     * name. Reuse names already verified when this commit was the PR head.
     * @param {PrFacts} facts
     * @param {readonly CheckItem[]} checks
     */
    rememberWorkflows(facts, checks) {
      const key = scopeKey(facts, facts.head);
      let names = workflowNames.get(key);
      if (names === undefined) {
        names = new Map();
        workflowNames.set(key, names);
      }
      for (const check of checks) {
        if (check.suite !== undefined && check.workflow !== null && check.unverified !== true) {
          names.set(check.suite, check.workflow);
        }
      }
    },
    /**
     * @param {PrFacts} facts
     * @param {readonly CheckItem[]} checks
     * @param {readonly string[]} names
     * @param {readonly string[]} required
     * @returns {Promise<Map<string, StaleCheck>>}
     */
    async find(facts, checks, names, required) {
      const { head, baseRef, recentCommits, forcePushes } = facts;
      const missing = new Set(
        names.filter((name) => matchingVerifiedChecks(checks, name, baseRef, required).length === 0),
      );
      /** @type {Map<string, StaleCheck>} */
      const matches = new Map();
      if (missing.size === 0) {
        return matches;
      }
      const observed = [...observedHeads].reverse();
      const pushed = forcePushes.flatMap(({ before, after }) => [after, before].filter((sha) => sha !== null));
      // A force push to this head identifies its predecessor even when several
      // pushes happened between polls. Otherwise prefer a head we actually saw.
      const prior = new Set(
        forcePushes[0]?.after === head
          ? [...pushed, ...observed, ...recentCommits]
          : [...observed, ...pushed, ...recentCommits],
      );
      prior.delete(head);
      let first = true;
      for (const sha of prior) {
        const key = scopeKey(facts, sha);
        const namesOnSha = workflowNames.get(key);
        /** @param {CheckItem[]} rawChecks */
        const withWorkflows = (rawChecks) =>
          namesOnSha === undefined
            ? rawChecks
            : rawChecks.map((check) => {
                const workflow = check.suite === undefined ? undefined : namesOnSha.get(check.suite);
                return workflow === undefined || check.workflow !== null ? check : { ...check, workflow };
              });
        const cached = cache.get(key);
        let priorChecks = cached === undefined ? [] : withWorkflows(cached.checks);
        const lastRead = cached?.checkedAt ?? 0;
        const refreshAt = first ? nextPollAt(lastRead, undefined) : lastRead + OLDER_TIP_REFRESH_SECONDS;
        first = false;
        if (
          cached === undefined ||
          (elapsed() >= refreshAt &&
            [...missing].some((name) => {
              const match = matchingVerifiedChecks(priorChecks, name, baseRef, required)[0];
              return match === undefined || match.state === "pending";
            }))
        ) {
          const rawChecks = await read(facts, sha);
          cache.set(key, { checks: rawChecks, checkedAt: elapsed() });
          priorChecks = withWorkflows(rawChecks);
        }
        for (const name of missing) {
          const check = matchingVerifiedChecks(priorChecks, name, baseRef, required)[0];
          if (check !== undefined) {
            matches.set(name, { head: sha, check });
            missing.delete(name);
          }
        }
        if (missing.size === 0) {
          break;
        }
      }
      return matches;
    },
  };
}
