import { QueryError, nextPollAt } from "./gh-client.mjs";
import { matchingVerifiedChecks } from "./verdict-checks.mjs";

/**
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {PrFacts["forcePushes"][number]} ForcePush
 * @typedef {import("./verdict-checks.mjs").StaleCheck} StaleCheck
 * @typedef {{ checks: CheckItem[], checkedAt: number, generation: number }} PriorCheckEntry
 * @typedef {Map<string, PriorCheckEntry>} PriorCheckCache
 */

// Revalidate older misses at the watcher's slow cadence, even if the head
// and its most recent predecessor are being watched at a shorter interval.
const OLDER_TIP_REFRESH_SECONDS = 60;

/** @param {ForcePush | undefined} push */
function forcePushKey(push) {
  return push === undefined || push.before === null || push.after === null
    ? undefined
    : JSON.stringify([push.before, push.after]);
}

/** @param {PrFacts} facts @param {readonly [string, string | undefined][]} observed */
function priorHeads({ head, recentCommits, forcePushes }, observed) {
  const byPush = Map.groupBy(observed, ([, push]) => push);
  const observedHeads = observed.map(([sha]) => sha);
  const pushKeys = forcePushes.map(forcePushKey);
  const pushed = forcePushes.flatMap(({ before, after }, index) => {
    const key = pushKeys[index];
    // A head observed after this push belongs between this and the next push.
    // Without a unique event match, keep the observation as a fallback.
    const newer =
      key !== undefined && pushKeys.indexOf(key) === pushKeys.lastIndexOf(key)
        ? (byPush.get(key) ?? []).map(([sha]) => sha)
        : [];
    return [...newer, after, before].filter((sha) => sha !== null);
  });
  const lastPushHead = forcePushes[0]?.after ?? null;
  // A force push straight to this head gives its actual predecessor. When the
  // branch has advanced since the force push, the intervening commits are newer.
  const lastPushIndex = lastPushHead === null ? -1 : recentCommits.indexOf(lastPushHead);
  const newerCommits =
    lastPushHead === head ? [] : recentCommits.slice(0, lastPushIndex < 0 ? undefined : lastPushIndex);
  const prior = new Set(
    lastPushHead === null
      ? [...observedHeads, ...pushed, ...recentCommits]
      : [...newerCommits, ...pushed, ...observedHeads, ...recentCommits],
  );
  prior.delete(head);
  return [...prior];
}

/**
 * @param {ReturnType<typeof import("./github.mjs").createGitHub>} github
 * @param {import("./repo-config.mjs").PrTarget} pr
 * @param {PriorCheckCache} cache
 * @param {() => number} elapsed
 */
export function createPriorCheckReader(github, pr, cache, elapsed) {
  /** @type {Map<string, string | undefined>} */
  const observedHeads = new Map();
  /** @type {Map<string, Map<number, string>>} */
  const workflowNames = new Map();
  /** @type {string | undefined} */
  let lastHead;
  let generation = 0;

  /** @param {PrFacts} facts @param {string} sha */
  const scopeKey = ({ baseRef, headRef, headRepository }, sha) =>
    JSON.stringify([pr.owner, pr.repo, pr.number, baseRef, headRef, headRepository, sha]);

  /** @param {PrFacts} facts @param {string} sha */
  async function refresh(facts, sha) {
    /** @type {CheckItem[]} */
    let checks = [];
    try {
      ({ scopedChecks: checks } = await github.commitChecks(pr, sha, { ...facts, head: sha }));
      checks.sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
    } catch (error) {
      if (!(
        error instanceof QueryError &&
        !error.authError &&
        error.sso === undefined &&
        error.rateLimit === undefined &&
        (error.status === 404 || error.status === 422)
      )) {
        throw error;
      }
    }
    const entry = { checks, checkedAt: elapsed(), generation };
    cache.set(scopeKey(facts, sha), entry);
    return entry;
  }

  /** @param {string} key @param {CheckItem[]} checks */
  function withWorkflows(key, checks) {
    const names = workflowNames.get(key);
    if (names === undefined) {
      return checks;
    }
    return checks.map((check) => {
      const workflow = check.suite === undefined ? undefined : names.get(check.suite);
      return workflow === undefined || check.workflow !== null ? check : { ...check, workflow };
    });
  }

  return {
    /** @param {string} head @param {ForcePush} [forcePush] */
    observe(head, forcePush) {
      if (head === lastHead) {
        if (forcePush !== undefined) {
          observedHeads.set(head, forcePushKey(forcePush));
        }
        return;
      }
      lastHead = head;
      generation++;
      observedHeads.delete(head);
      observedHeads.set(head, forcePushKey(forcePush));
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
      const { baseRef } = facts;
      const missingOnHead = names.filter(
        (name) => matchingVerifiedChecks(checks, name, baseRef, required).length === 0,
      );
      if (missingOnHead.length === 0) {
        return new Map();
      }
      const prior = priorHeads(facts, [...observedHeads].reverse());

      /**
       * @param {boolean} scheduleRefresh
       */
      async function scan(scheduleRefresh) {
        const missing = new Set(missingOnHead);
        /** @type {Map<string, StaleCheck>} */
        const matches = new Map();
        /** @type {{ sha: string, checkedAt: number } | undefined} */
        let oldest;
        for (const sha of prior) {
          const key = scopeKey(facts, sha);
          const cached = cache.get(key);
          const entry = cached ?? (await refresh(facts, sha));
          let priorChecks = withWorkflows(key, entry.checks);
          if (scheduleRefresh && cached !== undefined) {
            const first = sha === prior[0];
            const refreshAt = first
              ? nextPollAt(cached.checkedAt, undefined)
              : cached.checkedAt + OLDER_TIP_REFRESH_SECONDS;
            const due = generation !== cached.generation || elapsed() >= refreshAt;
            if (
              due &&
              [...missing].some((name) => {
                const matching = matchingVerifiedChecks(priorChecks, name, baseRef, required);
                return matching.length === 0 || matching.some((check) => check.state === "pending");
              })
            ) {
              if (first) {
                priorChecks = withWorkflows(key, (await refresh(facts, sha)).checks);
              } else if (oldest === undefined || cached.checkedAt < oldest.checkedAt) {
                oldest = { sha, checkedAt: cached.checkedAt };
              }
            }
          }
          for (const name of missing) {
            const [check, ...otherMatches] = matchingVerifiedChecks(priorChecks, name, baseRef, required);
            if (check !== undefined) {
              // ID order picks the display result, not which verified sources count.
              matches.set(name, { head: sha, checks: [check, ...otherMatches] });
              missing.delete(name);
            }
          }
          if (missing.size === 0) {
            break;
          }
        }
        return { matches, oldest };
      }

      const { matches, oldest } = await scan(true);
      if (oldest === undefined) {
        return matches;
      }
      // Reapply precedence after the refresh: a late check on this tip can
      // displace a match farther back, or disappear and expose an older tip.
      await refresh(facts, oldest.sha);
      return (await scan(false)).matches;
    },
  };
}
