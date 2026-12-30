import { MAX_QUERY_FAILURES, createGhClient, createRateLimitBackoff, waitUntilElapsed } from "./gh-client.mjs";
import { configPath, loadConfig, resolveGitHubCli, settingsFor } from "./repo-config.mjs";

/**
 * @typedef {import("./watch-pr-args.mjs").WatchOptions} WatchOptions
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {{
 *   fields: Record<string, unknown> & { exitCode: number, verdict: string, pr: string, head?: string, expectedHead?: string },
 *   text: string,
 * }} WatchResult
 * @typedef {{ done: true, result: WatchResult } | { done: false, wake: number }} PollStep
 * @typedef {{
 *   client: import("./gh-client.mjs").GhClient,
 *   rateBackoff: ReturnType<typeof createRateLimitBackoff>,
 *   sawRateLimit: boolean,
 *   notBefore: number,
 *   limitDescription: string | undefined,
 *   priorChecks: import("./watch-pr-stale-checks.mjs").PriorCheckCache,
 * }} SharedWatchClient
 * @typedef {{
 *   elapsed: () => number,
 *   settingsPath: string,
 *   settings: import("./repo-config.mjs").RepoSettings,
 *   env: NodeJS.ProcessEnv,
 *   shared: SharedWatchClient,
 *   cli: ReturnType<typeof resolveGitHubCli>,
 * }} WatchSessionContext
 * @typedef {{
 *   shared: SharedWatchClient,
 *   deadline: number,
 *   poll: () => Promise<PollStep>,
 *   onTimeout: () => WatchResult,
 * }} WatchSession
 * @typedef {{
 *   clientKey: string,
 *   session: WatchSession,
 *   nextWake: number,
 *   result?: WatchResult,
 * }} PendingWatch
 */

/**
 * @param {readonly PendingWatch[]} entries
 * @param {() => number} elapsed
 * @returns {Promise<void>}
 */
async function pollClientGroup(entries, elapsed) {
  for (;;) {
    /** @type {PendingWatch[]} */
    const unsettled = [];
    for (const entry of entries) {
      if (entry.result !== undefined) {
        continue;
      }
      const { session } = entry;
      const wake = Math.max(entry.nextWake, session.shared.notBefore);
      const now = elapsed();
      if (now >= session.deadline) {
        entry.result = session.onTimeout();
      } else if (now >= wake) {
        const step = await session.poll();
        if (step.done) {
          entry.result = step.result;
        } else {
          entry.nextWake = step.wake;
        }
      }
      if (entry.result === undefined) {
        unsettled.push(entry);
      }
    }
    if (unsettled.length === 0) {
      return;
    }
    const nextDeadline = Math.min(
      ...unsettled.map(({ session, nextWake }) =>
        Math.min(session.deadline, Math.max(nextWake, session.shared.notBefore)),
      ),
    );
    await waitUntilElapsed(nextDeadline, { elapsed, remaining: () => Infinity });
  }
}

/**
 * @param {readonly WatchResult[]} results
 * @param {WatchOptions} options
 * @param {number} exitCode
 */
function renderResults(results, options, exitCode) {
  if (options.json) {
    const mode = {
      ...(options.selectedChecks.length > 0 ? { selectedChecks: options.selectedChecks } : {}),
      ...(options.until === "merged" ? { until: options.until } : {}),
    };
    const verdicts = results.map(({ fields }) => ({ ...fields, ...mode }));
    process.stdout.write(`${JSON.stringify(verdicts.length === 1 ? verdicts[0] : verdicts, null, 2)}\n`);
    return;
  }
  if (results.length === 1 && results[0] !== undefined) {
    process.stdout.write(results[0].text);
    return;
  }
  for (const { fields } of results) {
    const head = fields.head !== undefined && fields.expectedHead === undefined ? ` (${fields.head.slice(0, 7)})` : "";
    process.stdout.write(`${fields.pr}  ${fields.verdict}${head}\n`);
  }
  if (!options.once) {
    const passed = results.filter(({ fields }) => fields.exitCode === 0).length;
    process.stdout.write(`${passed}/${results.length} pull requests passed (exit ${exitCode})\n`);
  }
}

/**
 * @param {WatchOptions} options
 * @param {NodeJS.ProcessEnv} env
 * @param {(pr: PrTarget, options: WatchOptions, context: WatchSessionContext) => WatchSession} createSession
 * @returns {Promise<number>}
 */
export async function watchPullRequests(options, env, createSession) {
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  /** @type {Map<string, SharedWatchClient>} */
  const clients = new Map();
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;
  /** @param {PrTarget} pr @returns {PendingWatch} */
  function prepare(pr) {
    const settings = settingsFor(config, pr.owner, pr.repo);
    const cli = resolveGitHubCli(settings, { env, settingsPath });
    const host = pr.host ?? env["GH_HOST"]?.trim() ?? "";
    const clientKey = `${cli.executable}\0${host.length > 0 ? host : "github.com"}`;
    let shared = clients.get(clientKey);
    if (shared === undefined) {
      shared = {
        client: createGhClient(cli.executable, { env, host: pr.host }),
        rateBackoff: createRateLimitBackoff({ interval: options.interval, maxFailures: MAX_QUERY_FAILURES }),
        sawRateLimit: false,
        notBefore: 0,
        limitDescription: undefined,
        priorChecks: new Map(),
      };
      clients.set(clientKey, shared);
    }
    return {
      clientKey,
      session: createSession(pr, options, { elapsed, settingsPath, settings, env, shared, cli }),
      nextWake: 0,
    };
  }
  try {
    const entries = options.prs.map(prepare);
    const groups = Map.groupBy(entries, ({ clientKey }) => clientKey);
    await Promise.all(Array.from(groups.values(), (group) => pollClientGroup(group, elapsed)));
    const results = entries.flatMap(({ result }) => (result !== undefined ? [result] : []));
    const exitCode = Math.max(...results.map(({ fields }) => fields.exitCode));
    renderResults(results, options, exitCode);
    return exitCode;
  } finally {
    for (const { client } of clients.values()) {
      client.close();
    }
  }
}
