import { setTimeout as delay } from "node:timers/promises";
import { MAX_QUERY_FAILURES, createGhClient, createRateLimitBackoff, waitUntilElapsed } from "./gh-client.mjs";
import { configPath, loadConfig, resolveGitHubCli, settingsFor } from "./repo-config.mjs";

/**
 * @typedef {import("./watch-pr-args.mjs").WatchOptions} WatchOptions
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {{
 *   fields: Record<string, unknown> & { exitCode: number, verdict: string, pr: string, head?: string, expectedHead?: string },
 *   text: string,
 * }} WatchResult
 * @typedef {{ done: true, result: WatchResult } | { done: false, wake: number }} PollStep
 * @typedef {{
 *   client: GhClient,
 *   rateBackoff: ReturnType<typeof createRateLimitBackoff>,
 *   notBefore: number,
 *   rateLimit: { error: import("./gh-client.mjs").QueryError, description: string } | undefined,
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
 *   session: WatchSession,
 *   nextWake: number,
 *   result?: WatchResult,
 * }} PendingWatch
 */

/**
 * @param {SharedWatchClient} shared
 * @param {() => number} elapsed
 * @returns {GhClient}
 */
function guardReads(shared, elapsed) {
  const { client } = shared;
  /**
   * @template {unknown[]} Args
   * @template T
   * @param {(...args: Args) => Promise<T>} read
   */
  function guard(read) {
    return async (/** @type {Args} */ ...args) => {
      // Another PR may learn the limit between two reads in this poll.
      if (shared.rateLimit !== undefined && elapsed() < shared.notBefore) {
        throw shared.rateLimit.error;
      }
      return read(...args);
    };
  }
  return { ...client, rest: guard(client.rest), graphql: guard(client.graphql), text: guard(client.text) };
}

/**
 * @param {number} nextWake
 * @param {() => number} elapsed
 * @param {Promise<void>} changed
 * @returns {Promise<void>}
 */
async function waitForChange(nextWake, elapsed, changed) {
  if (nextWake === Infinity) {
    return changed;
  }
  const controller = new AbortController();
  try {
    await Promise.race([
      changed,
      waitUntilElapsed(nextWake, {
        elapsed,
        remaining: () => Infinity,
        sleep: (ms) => delay(ms, undefined, { signal: controller.signal }),
      }),
    ]);
  } finally {
    controller.abort();
  }
}

/**
 * @param {readonly PendingWatch[]} entries
 * @param {() => number} elapsed
 * @param {boolean} once
 * @returns {Promise<void>}
 */
async function pollEntries(entries, elapsed, once) {
  /** @type {Map<PendingWatch, Promise<void>>} */
  const active = new Map();
  // Snapshots have no polling deadline and retain the legacy per-client order.
  /** @type {Set<SharedWatchClient>} */
  const snapshotClients = new Set();
  /** @type {PromiseWithResolvers<void>} */
  let changed = Promise.withResolvers();
  /** @type {Error | undefined} */
  let failure;

  /** @param {PendingWatch} entry */
  async function poll(entry) {
    try {
      const step = await entry.session.poll();
      if (step.done) {
        entry.result = step.result;
      } else {
        entry.nextWake = step.wake;
      }
    } catch (reason) {
      failure ??= reason instanceof Error ? reason : new Error(String(reason));
    }
  }

  /** @param {PendingWatch} entry */
  function startPoll(entry) {
    const { shared } = entry.session;
    if (once) {
      snapshotClients.add(shared);
    }
    active.set(
      entry,
      poll(entry).finally(() => {
        active.delete(entry);
        snapshotClients.delete(shared);
        changed.resolve();
      }),
    );
  }

  try {
    for (;;) {
      if (failure !== undefined) {
        throw failure;
      }
      let nextWake = Infinity;
      for (const entry of entries) {
        const { session } = entry;
        if (entry.result !== undefined || active.has(entry) || snapshotClients.has(session.shared)) {
          continue;
        }
        const wake = Math.max(entry.nextWake, session.shared.notBefore);
        const now = elapsed();
        if (now >= session.deadline) {
          entry.result = session.onTimeout();
        } else if (now >= wake) {
          startPoll(entry);
        } else {
          nextWake = Math.min(nextWake, session.deadline, wake);
        }
      }
      if (active.size === 0 && nextWake === Infinity) {
        return;
      }
      await waitForChange(nextWake, elapsed, changed.promise);
      changed = Promise.withResolvers();
    }
  } finally {
    // Do not close a shared client while a sibling still has reads in flight.
    await Promise.allSettled(active.values());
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
    const host = (pr.host ?? env["GH_HOST"] ?? "").trim().toLowerCase();
    const clientKey = `${cli.executable}\0${host.length > 0 ? host : "github.com"}`;
    let shared = clients.get(clientKey);
    if (shared === undefined) {
      shared = {
        client: createGhClient(cli.executable, { env, host: pr.host }),
        rateBackoff: createRateLimitBackoff({ interval: options.interval, maxFailures: MAX_QUERY_FAILURES }),
        notBefore: 0,
        rateLimit: undefined,
        priorChecks: new Map(),
      };
      shared.client = guardReads(shared, elapsed);
      clients.set(clientKey, shared);
    }
    return {
      session: createSession(pr, options, { elapsed, settingsPath, settings, env, shared, cli }),
      nextWake: 0,
    };
  }
  try {
    const entries = options.prs.map(prepare);
    await pollEntries(entries, elapsed, options.once);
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
