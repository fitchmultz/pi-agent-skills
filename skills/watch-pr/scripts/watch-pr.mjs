#!/usr/bin/env node
// Waits until one pull request is ready to merge or blocked, then prints a
// short verdict as the last output. See ../SKILL.md for the verdict and exit codes.

import { parseArgs } from "node:util";
import {
  MAX_QUERY_FAILURES,
  POLL_INTERVAL_HELP,
  QueryError,
  clampInterval,
  createGhClient,
  createProgressLogger,
  createRateLimitBackoff,
  nextPollAt,
  readTogether,
  waitUntilElapsed,
} from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import {
  ConfigError,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  configPath,
  loadConfig,
  parsePrTarget,
  parseSeconds,
  resolveGitHubCli,
  resolveHeadCommit,
  settingsFor,
} from "./repo-config.mjs";
import { actionableThreads, unaddressedIssueComments } from "./threads.mjs";
import {
  EXIT,
  assessReadiness,
  expectedChecks,
  immediateOutcome,
  partitionChecks,
  render,
  reviewerStates,
  stillWaiting,
  verdictFields,
} from "./verdict.mjs";

const USAGE = `Usage: watch-pr.mjs <number|url> [--repo OWNER/NAME] [--timeout SECONDS] [--interval SECONDS] [--sha SHA|HEAD] [--required-checks-only] [--once]
       watch-pr.mjs --once [--json] <number|url> [<number|url> ...]

Waits until the pull request is ready to merge or blocked. The last output is the verdict.

  <number|url>            pull request number or URL (also --pr NUMBER)
  --repo                  OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --timeout               give up after this many seconds; defaults to configured timeoutSeconds
                          or ${DEFAULT_WATCH_TIMEOUT_SECONDS}, 0 waits without limit
  --interval              ${POLL_INTERVAL_HELP}
  --sha                   evaluate only once the pull request head is this commit (HEAD, or 7 to 40 hex digits)
  --required-checks-only  treat non-required checks as optional when pending or cancelled
                          (requires branch protection or rulesets to declare required checks)
  --once                  print the current verdict and exit; multiple PRs print one line each
  --json                  with --once, print a verdict object (array for multiple PRs)

Exit: 0 ready or merged, 2 merge conflicts, 3 unresolved or re-surfaced review threads or unaddressed PR comments,
4 failed checks, 5 still waiting (timeout, --once, or --sha not reached / absent on GitHub), 6 draft,
closed, changes requested, approval required or behind base, 7 GitHub query failed, 8 a required
reviewer did not sign off, 9 unknown, 64 usage.
`;

class UsageError extends Error {}

async function parse(argv, env) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        owner: { type: "string" },
        pr: { type: "string" },
        timeout: { type: "string" },
        interval: { type: "string" },
        sha: { type: "string" },
        "required-checks-only": { type: "boolean", default: false },
        once: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) return null;
  if (positionals.length > 1 && !values.once)
    throw new UsageError("name one pull request when polling; multiple PRs require --once");
  if (values.json && !values.once) throw new UsageError("--json requires --once");
  if (positionals.length && values.pr !== undefined) throw new UsageError("name the pull request once");
  const targets = values.pr === undefined ? positionals : [values.pr];
  if (targets.length === 0) throw new UsageError("name the pull request: a number or a URL");
  const prs = [];
  for (const target of targets) {
    const resolved = await parsePrTarget(target, { owner: values.owner, repo: values.repo });
    if (resolved.error) throw new UsageError(resolved.error);
    prs.push(resolved.pr);
  }
  let sha;
  if (values.sha !== undefined) {
    if (values.sha === "HEAD") {
      const resolved = await resolveHeadCommit({ env });
      if (resolved.error) throw new UsageError(resolved.error);
      sha = resolved.sha;
    } else {
      sha = values.sha.toLowerCase();
      if (!/^[0-9a-f]{7,40}$/.test(sha)) {
        throw new UsageError(`--sha must be HEAD or the 7 to 40 hex digits of a commit, not: ${values.sha}`);
      }
    }
  }
  return {
    prs,
    timeout: values.timeout === undefined ? null : parseSeconds("timeout", values.timeout, { zero: true }, UsageError),
    interval:
      values.interval === undefined
        ? undefined
        : clampInterval(parseSeconds("interval", values.interval, { zero: false }, UsageError)),
    sha,
    requiredChecksOnly: values["required-checks-only"],
    once: values.once,
    json: values.json,
  };
}

async function main(argv, env) {
  const options = await parse(argv, env);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  const results = [];
  const clients = new Map();
  const clientFor = (executable, host) => {
    const key = `${executable}\0${host ?? ""}`;
    if (!clients.has(key)) clients.set(key, createGhClient(executable, { env, host }));
    return clients.get(key);
  };
  try {
    for (const pr of options.prs) {
      const settings = settingsFor(config, pr.owner, pr.repo);
      results.push(await watch(pr, options, { settingsPath, settings, env, clientFor }));
    }
  } finally {
    for (const client of clients.values()) client.close();
  }
  if (options.json) {
    const verdicts = results.map((result) => result.fields);
    process.stdout.write(`${JSON.stringify(verdicts.length === 1 ? verdicts[0] : verdicts, null, 2)}\n`);
  } else if (results.length === 1) {
    process.stdout.write(results[0].text);
  } else {
    for (const { fields } of results) {
      const head = fields.head && !fields.expectedHead ? ` (${fields.head.slice(0, 7)})` : "";
      process.stdout.write(`${fields.pr}  ${fields.verdict}${head}\n`);
    }
  }
  return Math.max(...results.map(({ fields }) => fields.exitCode));
}

function displayShas(...shas) {
  const short = shas.map((sha) => sha.slice(0, 7));
  return new Set(short).size === shas.length ? short : shas;
}

async function watch(pr, options, { settingsPath, settings, env, clientFor }) {
  const { interval, sha, requiredChecksOnly, once } = options;
  const workflowRefs = !requiredChecksOnly;
  const timeout = options.timeout ?? settings.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
  const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
  const client = clientFor(executable, pr.host);
  const github = createGitHub(client);
  const reviewerChecks = settings.reviewers.map((rule) => rule.check).filter(Boolean);
  const optionalChecks = settings.optionalChecks ?? [];
  const textReviewerRules = settings.reviewers.filter((rule) => rule.check === undefined);
  const needsTexts = textReviewerRules.length > 0;
  const workflowFiles = new Map();
  const comparisons = new Map();
  const requiredChecks = new Map();
  const prChangedFiles = new Map();
  const headFirstSeenAt = new Map();
  const cached = (cache, key, read) => {
    if (!cache.has(key))
      cache.set(
        key,
        read().catch((error) => {
          cache.delete(key);
          throw error;
        }),
      );
    return cache.get(key);
  };
  let startHead = null;
  let initialObservedHead = null;
  let supersededShaMove = null;
  let activeMergeQueue = null;
  // With --sha, GitHub can still report the head before the push for a few
  // seconds; nothing is judged until the requested commit is the head.
  let headReached = sha === undefined;
  let checkedMissingCommit = false;
  const started = performance.now() / 1000;
  const elapsed = () => performance.now() / 1000 - started;
  const remaining = () => (timeout > 0 ? Math.max(0, timeout - elapsed()) : Infinity);
  const timedOut = () => remaining() === 0;

  async function observe() {
    const facts = await github.pullRequest(pr, { workflowRefs });
    const view = {
      pr,
      startHead,
      configPath: settingsPath,
      mergeWithoutApproval: settings.mergeWithoutApproval,
      reviewerRules: settings.reviewers,
      requiredChecksOnly,
      facts,
    };
    if (facts.state !== "OPEN") return view;
    if (!headReached) {
      if (facts.head.startsWith(sha)) {
        headReached = true;
      } else if (initialObservedHead === null || facts.head === initialObservedHead) {
        const repeatedWaitingHead = initialObservedHead !== null;
        initialObservedHead ??= facts.head;
        return { ...view, waitingForHead: true, repeatedWaitingHead };
      } else {
        headReached = true;
        supersededShaMove = { from: initialObservedHead, to: facts.head };
        startHead ??= initialObservedHead;
      }
    }
    view.startHead = startHead ??= facts.head;
    const nowElapsed = elapsed();
    if (!headFirstSeenAt.has(facts.head)) headFirstSeenAt.set(facts.head, nowElapsed);
    const elapsedOnHead = Math.max(0, nowElapsed - headFirstSeenAt.get(facts.head));

    let ejectedMergeQueue = null;
    if (facts.mergeQueue) {
      activeMergeQueue = { ...facts.mergeQueue, prHead: facts.head };
    } else if (activeMergeQueue && activeMergeQueue.prHead === facts.head) {
      ejectedMergeQueue = activeMergeQueue;
    } else if (activeMergeQueue && activeMergeQueue.prHead !== facts.head) {
      activeMergeQueue = null;
    }
    view.ejectedMergeQueue = ejectedMergeQueue;

    const queueHeadToInspect =
      facts.mergeQueue?.state === "UNMERGEABLE" ? facts.mergeQueue.headCommit : (ejectedMergeQueue?.headCommit ?? null);
    const [{ checks, runs }, required, texts, queueCheckResult] = await readTogether([
      github.commitChecks(pr, facts.head, facts),
      cached(requiredChecks, facts.baseRef, () => github.requiredChecks(pr, facts.baseRef)),
      needsTexts ? github.reviewTexts(pr, facts) : [],
      queueHeadToInspect && queueHeadToInspect !== facts.head
        ? github.commitChecks(pr, queueHeadToInspect).catch((error) => {
            if (error instanceof QueryError && (error.status === 404 || error.status === 422)) {
              return { checks: [] };
            }
            throw error;
          })
        : Promise.resolve({ checks: [] }),
    ]);
    view.checks = checks;
    view.runs = runs;
    view.buckets = partitionChecks(checks, {
      required,
      reviewerChecks,
      optionalChecks,
      baseRef: facts.baseRef,
      requiredChecksOnly,
    });
    view.failedQueueChecks = queueCheckResult.checks.filter(
      (check) => check.state === "failed" && check.detail !== "cancelled",
    );
    view.threads = actionableThreads(facts.allThreads, { prAuthor: facts.author });
    view.unaddressedComments = unaddressedIssueComments(facts.issueComments, {
      prAuthor: facts.author,
      textReviewerRules,
    });
    view.expected = expectedChecks({ files: [], required, checks });
    view.reviewers = reviewerStates(settings.reviewers, {
      head: facts.head,
      baseRef: facts.baseRef,
      checks,
      texts,
      elapsedOnHead,
      isDraft: facts.isDraft,
    });
    return view;
  }

  async function discoverWorkflows(view) {
    const { facts, checks, runs } = view;
    await github.resolveWorkflowRefs(pr, facts);
    if ((!facts.mergeHead && !facts.staleMerge) || !facts.defaultHead) return;
    const comparison =
      facts.mergeState !== "BEHIND" &&
      (await cached(comparisons, `${facts.baseHead}...${facts.head}:${facts.baseSnapshot}:${facts.staleBase}`, () =>
        github.workflowComparison(pr, facts),
      ));
    const { canInferPr = false, tree } = comparison || {};
    if (!facts.mergeHead && !tree) return;
    const source = facts.mergeHead ?? `${facts.head}:${facts.baseHead}:${tree}:${facts.staleMerge}`;
    const files = await cached(workflowFiles, `${source}:${facts.defaultHead}:${canInferPr}`, () =>
      github.workflowFiles(pr, { ...facts, canInferPr, tree }),
    );
    if (!files) return;
    if (!facts.mergeHead) facts.workflowTree = tree;
    const inputs = {
      files,
      baseRef: facts.baseRef,
      prNumber: pr.number,
      runs,
      required: view.expected.required,
      checks,
    };
    view.expected = expectedChecks(inputs);
    if (view.expected.needsPathProof || view.expected.unassociatedUndetermined) {
      const diffKey = `${facts.baseRef}\0${facts.baseHead}\0${facts.baseSnapshot}\0${facts.head}\0${facts.changedFilesCount}`;
      const diff = await cached(prChangedFiles, diffKey, () => github.pullRequestFiles(pr, facts)).catch(() => null);
      if (diff) view.expected = expectedChecks(inputs, diff);
    }
    // Disabling a workflow stops new dispatches, not existing runs or required checks.
    const missing = view.expected.missingWorkflows;
    if (missing.length) {
      const disabled = await github.disabledWorkflowPaths(pr);
      const excluded = new Set(missing.filter((name) => disabled.has(`.github/workflows/${name}`)));
      view.expected.missingWorkflows = missing.filter((name) => !excluded.has(name));
      view.expected.workflows = view.expected.workflows.filter((name) => !excluded.has(name));
    }
  }

  const sleep = (deadline = nextPollAt(elapsed(), interval)) => waitUntilElapsed(deadline, { elapsed, remaining });
  const log = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const logProgress = createProgressLogger(log, elapsed);
  function queryBlocked(exitCode, reason) {
    const outcome = { kind: "blocked", exitCode, reason };
    const url = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
    const verdict = `BLOCKED: ${reason}`;
    return {
      fields: { ...outcome, verdict, pr: url, githubCli: { executable, source } },
      text: `${verdict}\npr: ${url}\ngithub cli: ${executable} (${source})\n`,
    };
  }
  const backoff = createRateLimitBackoff({ interval, maxFailures: MAX_QUERY_FAILURES });
  const seen = new Set();
  for (;;) {
    let view;
    let outcome;
    try {
      view = await observe();
      if (supersededShaMove) {
        const [from, to, requested] = displayShas(supersededShaMove.from, supersededShaMove.to, sha);
        supersededShaMove = null;
        logProgress(`head moved from ${from} to ${to} while waiting for ${requested}; following ${to}`);
      }
      if (view.waitingForHead) {
        const [requested, current] = displayShas(sha, view.facts.head);
        const reason = `the head to reach ${requested}: now ${current}`;
        let outcome =
          once || timedOut() ? stillWaiting([reason], once ? "not ready" : `timed out after ${timeout} s`) : null;
        if (
          !outcome &&
          view.repeatedWaitingHead &&
          !checkedMissingCommit &&
          sha.length === 40 &&
          sha.startsWith(view.facts.head.slice(0, 7))
        ) {
          const exists = await github.commitExists(pr, sha);
          checkedMissingCommit = true;
          if (!exists) {
            outcome = {
              kind: "blocked",
              exitCode: EXIT.timeout,
              reason: `--sha ${sha} does not exist on GitHub; PR head is ${view.facts.head} (pass --sha HEAD or a git-provided commit ID)`,
            };
          }
        }
        if (outcome) {
          const fields = { ...verdictFields(view, outcome), expectedHead: sha };
          return { fields, text: `${fields.verdict}\npr: ${fields.pr}\n` };
        }
        logProgress(`waiting for ${reason}`);
        backoff.reset();
        await sleep();
        continue;
      }
      outcome = immediateOutcome(view);
      if (!outcome) {
        if (workflowRefs) await discoverWorkflows(view);
        outcome = assessReadiness(view, { firstLook: !once && !seen.has(view.facts.head) });
      }
      // A push or base retarget during the reads would make READY describe a stale PR diff.
      if (outcome.kind === "ready") {
        const current = await github.diffIdentity(pr, { workflowRefs });
        if (current.head !== view.facts.head) {
          if (once || timedOut()) {
            view.confirmedHead = current.head;
            outcome = { kind: "waiting", waiting: ["PR head changed during the read"] };
          } else {
            continue;
          }
        } else if (
          current.baseRef !== view.facts.baseRef ||
          current.baseHead !== view.facts.baseHead ||
          current.baseSnapshot !== view.facts.baseSnapshot
        ) {
          outcome = { kind: "waiting", waiting: ["PR base changed during the read"] };
        } else if (
          workflowRefs &&
          (current.mergeHead !== view.facts.mergeHead ||
            current.defaultHead !== view.facts.defaultHead ||
            (view.facts.workflowTree && current.staleMerge !== view.facts.staleMerge))
        ) {
          outcome = { kind: "waiting", waiting: ["workflow revision changed during the read"] };
        }
      }
      seen.add(view.facts.head);
      backoff.reset();
    } catch (error) {
      if (!(error instanceof QueryError)) throw error;
      if (error.rateLimit) {
        const decision = backoff.onRateLimit(error.rateLimit, { once, timedOut: timedOut(), timeout });
        if (decision.action === "abort") {
          return queryBlocked(EXIT[decision.kind], decision.message);
        }
        const wake = elapsed() + decision.waitSeconds;
        log(
          `${decision.description}; ${decision.waitSeconds >= remaining() ? "waiting for the watch timeout" : `next poll in ${Math.ceil(decision.waitSeconds)} s`}`,
        );
        await waitUntilElapsed(wake, { elapsed, remaining });
        if (timedOut()) {
          return queryBlocked(EXIT.timeout, `timed out after ${timeout} s; ${decision.description}`);
        }
        continue;
      }
      const decision = backoff.onFailure(error, { once, timedOut: timedOut(), timeout });
      if (decision.action === "abort") {
        return queryBlocked(EXIT[decision.kind], decision.message);
      }
      log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
      await sleep();
      continue;
    }
    if (outcome.kind === "waiting" && (once || timedOut())) {
      outcome = stillWaiting(outcome.waiting, once ? "not ready" : `timed out after ${timeout} s`);
    }
    if (outcome.kind !== "waiting") {
      const fields = verdictFields(view, outcome);
      return { fields, text: render(fields, view) };
    }
    const line = `waiting on ${view.facts.head.slice(0, 7)}: ${outcome.waiting.join("; ")}`;
    logProgress(line);
    let wake = nextPollAt(elapsed(), interval);
    if (outcome.onlyTimedWaits) {
      const firstSeen = headFirstSeenAt.get(view.facts.head);
      const deadlines = view.reviewers
        .filter((reviewer) => reviewer.state === "pending" && reviewer.timeoutSeconds !== undefined)
        .map((reviewer) => firstSeen + reviewer.timeoutSeconds);
      if (deadlines.length) wake = Math.min(wake, Math.max(...deadlines));
    }
    await sleep(wake);
  }
}

export async function runWatchPr(argv, env = process.env) {
  try {
    return await main(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof ConfigError)) throw error;
    process.stderr.write(`watch-pr: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    return EXIT.usage;
  }
}

if (import.meta.main) {
  process.exitCode = await runWatchPr(process.argv.slice(2), process.env);
}
