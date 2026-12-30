#!/usr/bin/env node
import { parseArgs } from "node:util";
import { parseDepotUrl } from "./depot.mjs";
import { QueryError, createGhClient, formatRateLimit } from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import {
  CONCURRENCY,
  annotationsFor,
  collect,
  errorMessage,
  inspectActions,
  isReadFailure,
  isRecord,
  mapConcurrent,
  repoPath,
} from "./pr-logs-actions.mjs";
import { depotRunKey, getDepotRun, inspectDepot } from "./pr-logs-depot.mjs";
import { ConfigError, configPath, loadConfig, parsePrTarget, resolveGitHubCli, settingsFor } from "./repo-config.mjs";
import { BLOCK_LINES, EXIT } from "./verdict.mjs";

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").RepoRef} RepoRef
 * @typedef {import("./pr-logs-actions.mjs").Annotation} Annotation
 * @typedef {import("./pr-logs-actions.mjs").CheckRef} CheckRef
 * @typedef {import("./pr-logs-actions.mjs").DepotLogTarget} DepotLogTarget
 * @typedef {import("./pr-logs-actions.mjs").InspectContext} InspectContext
 * @typedef {import("./pr-logs-actions.mjs").JobDetail} JobDetail
 * @typedef {import("./pr-logs-actions.mjs").LogTarget} LogTarget
 * @typedef {import("./pr-logs-actions.mjs").TargetReport} TargetReport
 */

const USAGE = `Usage: pr-logs.mjs <PR URL|number> [--repo OWNER/NAME] [--max-lines N] [--json]
       pr-logs.mjs <GitHub Actions, GitHub check, or Depot CI URL> ... [--max-lines N] [--json]

Reads failed checks on a PR's current head or inspects the supplied URLs. Prints
failed jobs, steps, annotations, and rerun commands without rerunning anything.
--max-lines limits the error log tail per job (default ${BLOCK_LINES}).

Exit: 0 inspection complete, 7 a request failed, 64 usage or configuration error.
`;

class UsageError extends Error {}

/**
 * @param {number} concurrency
 * @returns {<T>(task: () => Promise<T>) => Promise<T>}
 */
function createConcurrencyLimit(concurrency) {
  let active = 0;
  /** @type {Array<() => void>} */
  const queue = [];
  const release = () => {
    const next = queue.shift();
    if (next !== undefined) {
      next();
    } else {
      active--;
    }
  };
  return async (task) => {
    if (active >= concurrency) {
      /** @type {Promise<void>} */
      const wait = new Promise((resolve) => {
        queue.push(() => resolve());
      });
      await wait;
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/**
 * @param {URL} url
 * @returns {LogTarget | null}
 */
function parseGithubLogUrl(url) {
  const actions = /^\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:\/job\/(\d+))?\/?$/.exec(
    url.pathname,
  );
  if (actions?.[1] !== undefined && actions[2] !== undefined && actions[3] !== undefined) {
    return {
      provider: "github",
      owner: actions[1],
      repo: actions[2],
      runId: actions[3],
      attempt: actions[4],
      jobId: actions[5],
      host: "github.com",
      url: url.href,
    };
  }
  const check = /^\/([\w.-]+)\/([\w.-]+)\/(?:runs\/(\d+)|pull\/\d+\/checks)\/?$/.exec(url.pathname);
  const checkId = check?.[3] ?? url.searchParams.get("check_run_id");
  if (check?.[1] !== undefined && check[2] !== undefined && checkId !== null && /^\d+$/.test(checkId)) {
    return { provider: "check", owner: check[1], repo: check[2], checkId, host: "github.com", url: url.href };
  }
  return null;
}

/**
 * @param {string} value
 * @returns {LogTarget | null}
 */
function parseUrl(value) {
  const depot = parseDepotUrl(value);
  if (depot) {
    return { provider: "depot", ...depot };
  }
  const url = URL.parse(value);
  if (!url) {
    return null;
  }
  if (url.origin === "https://api.github.com") {
    const match = /^\/repos\/([\w.-]+)\/([\w.-]+)\/check-runs\/(\d+)\/?$/.exec(url.pathname);
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
      return null;
    }
    return { provider: "check", owner: match[1], repo: match[2], checkId: match[3], host: "github.com", url: url.href };
  }
  return url.origin === "https://github.com" ? parseGithubLogUrl(url) : null;
}

/**
 * @param {readonly string[]} argv
 * @returns {Promise<{ pr: PrTarget, targets?: undefined, maxLines: number, json: boolean } | { targets: LogTarget[], pr?: undefined, maxLines: number, json: boolean } | null>}
 */
async function parse(argv) {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          repo: { type: "string" },
          "max-lines": { type: "string", default: String(BLOCK_LINES) },
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      throw new UsageError(errorMessage(error));
    }
  })();
  const { values, positionals } = parsed;
  if (values.help) {
    return null;
  }
  const maxLines = Number(values["max-lines"]);
  if (!/^\d+$/.test(values["max-lines"]) || !Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new UsageError("--max-lines must be a positive integer");
  }
  const first = positionals[0];
  if (first === undefined) {
    throw new UsageError("name a pull request or a check, run, or job URL");
  }
  if (
    /^(?:#?\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#].*)?)$/.test(first) &&
    parseUrl(first)?.provider !== "check"
  ) {
    if (positionals.length !== 1) {
      throw new UsageError("name one pull request or one or more CI URLs");
    }
    const resolved = await parsePrTarget(first, { repo: values.repo });
    if (resolved.error !== undefined) {
      throw new UsageError(resolved.error);
    }
    return { pr: resolved.pr, maxLines, json: values.json };
  }
  const targets = positionals.map((value) => {
    const target = parseUrl(value);
    if (!target) {
      throw new UsageError(`unrecognized CI URL: ${value}`);
    }
    return target;
  });
  return { targets, maxLines, json: values.json };
}

/**
 * @param {RepoRef} repo
 * @param {CheckRef} check
 * @returns {LogTarget}
 */
function targetForCheck(repo, check) {
  for (const url of [check.detailsUrl, check.link]) {
    if (url === null || url === undefined || url.length === 0) {
      continue;
    }
    const target = parseUrl(url);
    if (target?.provider === "depot") {
      return { ...target, check, checkRepo: repo };
    }
    if (target?.provider === "github" && repoPath(target).toLowerCase() === repoPath(repo).toLowerCase()) {
      return { ...target, check, checkRepo: repo };
    }
  }
  return { url: check.link, provider: "unsupported", check, checkRepo: repo };
}

/**
 * @param {LogTarget} initialTarget
 * @param {InspectContext} context
 * @returns {Promise<TargetReport>}
 */
async function inspect(initialTarget, context) {
  let target = initialTarget;
  /** @type {TargetReport} */
  const report = {
    provider: target.provider,
    url: target.check?.link ?? target.url,
    jobs: [],
    annotations: [],
    workflowErrors: [],
    rerunCommands: [],
    errors: [],
  };
  await collect(
    report.errors,
    async () => {
      if (target.provider === "check") {
        const client = context.clientFor(target);
        const raw = await client.rest(`${repoPath(target)}/check-runs/${target.checkId}`, { paginate: false });
        if (!isRecord(raw)) {
          throw new QueryError(`GitHub returned no check run for ${target.checkId}`);
        }
        let detail = typeof raw["status"] === "string" ? raw["status"] : null;
        if (typeof raw["conclusion"] === "string") {
          detail = raw["conclusion"];
        }
        /** @type {CheckRef} */
        const check = {
          ...(typeof raw["id"] === "number" ? { id: raw["id"] } : {}),
          name: typeof raw["name"] === "string" ? raw["name"] : "",
          detail,
          link: typeof raw["html_url"] === "string" ? raw["html_url"] : "",
          detailsUrl: typeof raw["details_url"] === "string" ? raw["details_url"] : null,
        };
        target = targetForCheck(target, check);
        report.provider = target.provider;
      }
      if (target.check !== undefined && target.checkRepo !== undefined) {
        report.name = target.check.name;
        report.status = target.check.detail;
        const checkId = target.check.id;
        const checkRepo = target.checkRepo;
        if (checkId !== undefined) {
          report.annotations = await collect(
            report.errors,
            () => annotationsFor(context, context.clientFor(checkRepo), checkRepo, checkId),
            [],
          );
        }
      }
      if (target.provider === "github") {
        await inspectActions(context.clientFor(target), target, report, context.maxLines, context);
      } else if (target.provider === "depot") {
        await inspectDepot(target, report, context);
      }
    },
    undefined,
  );
  return report;
}

/** @param {string} value */
const shellWord = (value) => (/^[\w./=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/**
 * @param {readonly Annotation[]} entries
 * @param {string} [indent]
 */
function printAnnotations(entries, indent = "  ") {
  for (const note of entries) {
    const level = typeof note["annotation_level"] === "string" ? note["annotation_level"] : "";
    const filePath = typeof note["path"] === "string" ? note["path"] : "";
    const line = typeof note["start_line"] === "number" ? String(note["start_line"]) : "";
    const message = typeof note["message"] === "string" ? note["message"] : "";
    console.log(`${indent}${level}: ${filePath}:${line} ${message}`);
  }
}

/**
 * @param {JobDetail} job
 */
function renderJob(job) {
  console.log(`  Job: ${job.name} (${job.status ?? ""})`);
  if (job.id.length > 0) {
    console.log(`    Job ID: ${job.id}`);
  }
  if (job.url !== undefined && job.url.length > 0) {
    console.log(`    Job URL: ${job.url}`);
  }
  if (job.errorMessage !== undefined) {
    console.log(`    Error: ${job.errorMessage}`);
  }
  if (job.omitted !== undefined) {
    console.log(`    ${job.omitted}`);
  }
  if (job.stepsUnavailable === true) {
    console.log("    Steps unavailable: Depot recorded no execution steps for this attempt.");
  }
  if (job.stepsTruncated === true) {
    console.log("    Steps truncated: Depot returned a partial step list.");
  }
  for (const step of job.failedSteps) {
    console.log(`    Failed step: ${step}`);
  }
  printAnnotations(job.annotations, "    ");
  for (const line of job.logTail) {
    console.log(`    ${line}`);
  }
}

/**
 * @param {TargetReport} report
 */
function renderReport(report) {
  const label = report.name ?? (report.url.length > 0 ? report.url : "Check");
  const statusText = typeof report.status === "string" && report.status.length > 0 ? ` (${report.status})` : "";
  console.log(`\n${label}${statusText}`);
  if (report.url.length > 0 && report.name !== undefined) {
    console.log(`  Check: ${report.url}`);
  }
  if (report.runId !== undefined) {
    console.log(`  Run: ${report.runId}`);
  }
  if (report.provider === "unsupported") {
    console.log("  This check does not link to GitHub Actions or Depot CI logs.");
  }
  printAnnotations(report.annotations);
  for (const { name, message } of report.workflowErrors) {
    console.log(`  ${name}: ${message}`);
  }
  for (const job of report.jobs) {
    renderJob(job);
  }
  for (const argv of report.rerunCommands) {
    console.log(`  Rerun: ${argv.map(shellWord).join(" ")}`);
  }
  for (const error of report.errors) {
    console.log(`  Read failed: ${error}`);
  }
}

/**
 * @param {{ pr?: string, head?: string, results: TargetReport[] }} payload
 */
function render({ pr, head, results }) {
  if (pr !== undefined) {
    console.log(`PR: ${pr}\nHead: ${head ?? ""}`);
  }
  if (results.length === 0) {
    console.log("No failed checks on this head.");
  }
  for (const report of results) {
    renderReport(report);
  }
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>}
 */
async function main(argv, env) {
  const options = await parse(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  /** @type {Map<string, GhClient>} */
  const clients = new Map();
  /** @param {{ owner: string, repo: string, host?: string | undefined }} target */
  function clientFor({ owner, repo, host }) {
    const { executable } = resolveGitHubCli(settingsFor(config, owner, repo), { env, settingsPath });
    const key = `${executable}\0${host ?? ""}`;
    const existing = clients.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created = createGhClient(executable, { env, host });
    clients.set(key, created);
    return created;
  }
  try {
    /** @type {InspectContext} */
    const context = {
      maxLines: options.maxLines,
      clientFor,
      runs: new Map(),
      statuses: new Map(),
      checks: new Map(),
      diagnoses: new Map(),
      failedJobsByRun: new Map(),
      annotations: new Map(),
      actionRuns: new Map(),
      limit: createConcurrencyLimit(CONCURRENCY),
    };
    /** @type {LogTarget[]} */
    let targets = options.targets ?? [];
    /** @type {{ pr?: string, head?: string, results: TargetReport[] }} */
    const payload = { results: [] };
    if (options.pr !== undefined) {
      const pr = options.pr;
      const github = createGitHub(clientFor(pr));
      payload.pr = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
      const facts = await github.diffIdentity(pr);
      payload.head = facts.head;
      const { checks } = await github.commitChecks(pr, facts.head, facts);
      const failedChecks = checks.filter((check) => check.state === "failed");
      const hasFailure = failedChecks.some((check) => check.detail !== "cancelled");
      targets = failedChecks
        .filter((check) => !hasFailure || check.detail !== "cancelled")
        .map((check) => targetForCheck(pr, check));
      const depotJobs = targets.filter(
        /** @returns {target is DepotLogTarget & { jobId: string }} */
        (target) => target.provider === "depot" && target.jobId !== null && target.check?.detail !== "cancelled",
      );
      await mapConcurrent(depotJobs, CONCURRENCY, async (target) => {
        const resolved = await collect([], () => getDepotRun(target, context.runs), null);
        if (!resolved) {
          return;
        }
        const key = depotRunKey(target, resolved.run);
        const set = context.failedJobsByRun.get(key) ?? new Set();
        set.add(target.jobId);
        context.failedJobsByRun.set(key, set);
      });
    }
    payload.results = await mapConcurrent(targets, CONCURRENCY, (target) => inspect(target, context));
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      render(payload);
    }
    return payload.results.some((result) => result.errors.length > 0) ? EXIT.queryFailed : 0;
  } finally {
    for (const client of clients.values()) {
      client.close();
    }
  }
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export async function runPrLogs(argv, env = process.env) {
  try {
    return await main(argv, env);
  } catch (error) {
    if (!(isReadFailure(error) || error instanceof ConfigError || error instanceof UsageError)) {
      throw error;
    }
    const message =
      error instanceof QueryError && error.rateLimit !== undefined ? formatRateLimit(error.rateLimit) : error.message;
    process.stderr.write(`pr-logs: ${message}\n${error instanceof UsageError ? USAGE : ""}`);
    return isReadFailure(error) ? EXIT.queryFailed : EXIT.usage;
  }
}

if (import.meta.main) {
  process.exitCode = await runPrLogs(process.argv.slice(2), process.env);
}
