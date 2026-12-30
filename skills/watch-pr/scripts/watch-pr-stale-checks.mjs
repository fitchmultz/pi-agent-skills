import { QueryError } from "./gh-client.mjs";
import { buildCheckItems } from "./github-parse.mjs";
import { matchingVerifiedChecks } from "./verdict-checks.mjs";

/**
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {import("./verdict-checks.mjs").StaleCheck} StaleCheck
 * @typedef {Map<string, CheckItem[]>} PriorCheckCache
 */

const PRIOR_HEAD_LIMIT = 5;

/**
 * @param {ReturnType<typeof import("./github.mjs").createGitHub>} github
 * @param {import("./repo-config.mjs").PrTarget} pr
 * @param {PriorCheckCache} cache
 */
export function createPriorCheckReader(github, pr, cache) {
  /** @type {Set<string>} */
  const observedHeads = new Set();
  /** @type {Map<string, Map<number, string>>} */
  const workflowNames = new Map();

  /** @param {string} sha @returns {Promise<CheckItem[]>} */
  async function read(sha) {
    const key = `${pr.owner}/${pr.repo}/${sha}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const runs = await github.commitCheckRuns(pr, sha);
      const checks = buildCheckItems(runs, [], new Map(), new Map(), undefined);
      // Suites may differ across reruns. Prefer the newest check that matches.
      checks.sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
      cache.set(key, checks);
      return checks;
    } catch (error) {
      if (error instanceof QueryError && (error.status === 404 || error.status === 422)) {
        cache.set(key, []);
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
     * @param {string} head
     * @param {readonly CheckItem[]} checks
     */
    rememberWorkflows(head, checks) {
      let names = workflowNames.get(head);
      if (names === undefined) {
        names = new Map();
        workflowNames.set(head, names);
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
      const { head, baseRef, recentCommits } = facts;
      const missing = new Set(
        names.filter((name) => matchingVerifiedChecks(checks, name, baseRef, required).length === 0),
      );
      /** @type {Map<string, StaleCheck>} */
      const matches = new Map();
      const prior = new Set([...observedHeads].reverse().concat(recentCommits));
      prior.delete(head);
      for (const sha of [...prior].slice(0, PRIOR_HEAD_LIMIT)) {
        if (missing.size === 0) {
          break;
        }
        const rawChecks = await read(sha);
        const namesOnSha = workflowNames.get(sha);
        const priorChecks = rawChecks.map((check) => {
          const workflow = check.suite === undefined ? undefined : namesOnSha?.get(check.suite);
          return workflow === undefined ? check : Object.assign({}, check, { workflow });
        });
        for (const name of missing) {
          const check = matchingVerifiedChecks(priorChecks, name, baseRef, required)[0];
          if (check !== undefined) {
            matches.set(name, { head: sha, detail: check.detail ?? check.state });
            missing.delete(name);
          }
        }
      }
      return matches;
    },
  };
}
