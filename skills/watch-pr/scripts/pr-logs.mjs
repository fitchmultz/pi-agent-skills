#!/usr/bin/env node
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import {
  DepotError,
  depotGitHubRepo,
  depotJson,
  depotStatus,
  parseDepotUrl,
  resolveDepotRun,
  selectDepotTarget,
} from "./depot.mjs";
import { QueryError, createGhClient, formatRateLimit, rateLimitOf, readTogether, samlSsoOf } from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import { ConfigError, configPath, loadConfig, parsePrTarget, resolveGitHubCli, settingsFor } from "./repo-config.mjs";
import { BLOCK_LINES, EXIT } from "./verdict.mjs";

/**
 * @typedef {import("./depot.mjs").DepotRun} DepotRun
 * @typedef {import("./depot.mjs").DepotStatus} DepotStatus
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").RawCheckRun} RawCheckRun
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").RepoRef} RepoRef
 * @typedef {{
 *   provider: "depot",
 *   url: string,
 *   org: string,
 *   id: string,
 *   jobId: string | null,
 *   attemptId: string | null,
 *   check?: CheckRef | undefined,
 *   checkRepo?: RepoRef | undefined,
 * }} DepotLogTarget
 * @typedef {{
 *   provider: "github",
 *   owner: string,
 *   repo: string,
 *   runId: string,
 *   attempt: string | undefined,
 *   jobId: string | undefined,
 *   host: string,
 *   url: string,
 *   check?: CheckRef | undefined,
 *   checkRepo?: RepoRef | undefined,
 * }} GithubLogTarget
 * @typedef {{
 *   provider: "check",
 *   owner: string,
 *   repo: string,
 *   checkId: string,
 *   host: string,
 *   url: string,
 *   check?: CheckRef | undefined,
 *   checkRepo?: RepoRef | undefined,
 * }} CheckLogTarget
 * @typedef {{
 *   provider: "unsupported",
 *   url: string,
 *   check?: CheckRef | undefined,
 *   checkRepo?: RepoRef | undefined,
 * }} UnsupportedLogTarget
 * @typedef {DepotLogTarget | GithubLogTarget | CheckLogTarget | UnsupportedLogTarget} LogTarget
 * @typedef {{ id?: number | undefined, name: string, detail: string | null, link: string, detailsUrl?: string | null | undefined }} CheckRef
 * @typedef {Record<string, unknown>} Annotation
 * @typedef {{
 *   id: string,
 *   name: string,
 *   status: string | null,
 *   url: string | undefined,
 *   failedSteps: string[],
 *   annotations: Annotation[],
 *   logTail: string[],
 *   errorMessage?: string,
 *   omitted?: string,
 *   stepsUnavailable?: boolean,
 *   stepsTruncated?: boolean,
 * }} JobDetail
 * @typedef {{
 *   provider: string,
 *   url: string,
 *   name?: string,
 *   status?: string | null,
 *   runId?: string,
 *   jobs: JobDetail[],
 *   annotations: Annotation[],
 *   workflowErrors: Array<{ name: string, message: string }>,
 *   rerunCommands: string[][],
 *   errors: string[],
 * }} TargetReport
 * @typedef {{
 *   id: number,
 *   run_id: number,
 *   name: string,
 *   status: string,
 *   conclusion: string | null,
 *   html_url?: string,
 *   steps?: Array<{ name?: string, number?: number, status: string, conclusion: string | null }>,
 * }} ActionsJob
 * @typedef {{
 *   name?: string,
 *   status: string,
 *   conclusion: string | null,
 * }} ActionsRun
 * @typedef {{
 *   maxLines: number,
 *   clientFor: (target: { owner: string, repo: string, host?: string | undefined }) => GhClient,
 *   runs: Map<string, Promise<{ run: DepotRun, workflowId: string | null }>>,
 *   statuses: Map<string, Promise<DepotStatus>>,
 *   checks: Map<string, Promise<RawCheckRun[]>>,
 *   diagnoses: Map<string, Promise<unknown>>,
 *   failedJobsByRun: Map<string, Set<string>>,
 *   annotations: Map<string, Promise<Annotation[]>>,
 *   actionRuns: Map<string, Promise<{ run: ActionsRun, jobs: ActionsJob[] }>>,
 *   limit: <T>(task: () => Promise<T>) => Promise<T>,
 * }} InspectContext
 */

const USAGE = `Usage: pr-logs.mjs <PR URL|number> [--repo OWNER/NAME] [--max-lines N] [--json]
       pr-logs.mjs <GitHub Actions, GitHub check, or Depot CI URL> ... [--max-lines N] [--json]

Reads failed checks on a PR's current head or inspects the supplied URLs. Prints
failed jobs, steps, annotations, and rerun commands without rerunning anything.
--max-lines limits the error log tail per job (default ${BLOCK_LINES}).

Exit: 0 inspection complete, 7 a request failed, 64 usage or configuration error.
`;

class UsageError extends Error {}

const CONCURRENCY = 6;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapConcurrent(items, concurrency, fn) {
  /** @type {R[]} */
  const results = [];
  /** @param {[number, T]} entry */
  async function mapEntry([index, item]) {
    results[index] = await fn(item);
  }
  await Readable.from(items.entries()).forEach(mapEntry, { concurrency });
  return results;
}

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

/** @param {RepoRef} ref */
const repoPath = ({ owner, repo }) => `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
/** @param {{ status?: string | undefined, conclusion?: string | null | undefined }} item */
const githubFailed = ({ status, conclusion }) =>
  status === "completed" &&
  conclusion !== null &&
  conclusion !== undefined &&
  conclusion.length > 0 &&
  !["success", "neutral", "skipped"].includes(conclusion);
/** @param {string} status */
const depotFailed = (status) => status === "failed" || status === "cancelled";

/**
 * @param {unknown} diagnosis
 * @returns {boolean}
 */
function hasOmittedDuplicates(diagnosis) {
  if (!isRecord(diagnosis)) {
    return false;
  }
  const bounds = isRecord(diagnosis.bounds) ? diagnosis.bounds : undefined;
  const omittedGroups =
    typeof bounds?.omitted_failure_group_count === "number" ? bounds.omitted_failure_group_count : 0;
  const omittedAttempts = typeof bounds?.omitted_attempt_count === "number" ? bounds.omitted_attempt_count : 0;
  const groups = Array.isArray(diagnosis.failure_groups) ? diagnosis.failure_groups : [];
  return (
    omittedGroups > 0 ||
    omittedAttempts > 0 ||
    groups.some(
      (group) =>
        isRecord(group) &&
        typeof group.omitted_representative_count === "number" &&
        group.omitted_representative_count > 0,
    )
  );
}

/**
 * @param {string} text
 * @param {number} count
 * @returns {string[]}
 */
const tail = (text, count) =>
  text
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .slice(-count);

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
 * @param {unknown} error
 * @returns {error is QueryError | DepotError}
 */
function isReadFailure(error) {
  return error instanceof QueryError || error instanceof DepotError;
}

/**
 * @param {QueryError | DepotError} error
 * @returns {string}
 */
const formatReadFailure = (error) =>
  error instanceof QueryError && error.rateLimit !== undefined ? formatRateLimit(error.rateLimit) : error.message;

/**
 * @template T
 * @param {string[]} errors
 * @param {() => Promise<T>} read
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function collect(errors, read, fallback) {
  try {
    return await read();
  } catch (error) {
    if (!isReadFailure(error)) {
      throw error;
    }
    const message = formatReadFailure(error);
    if (!errors.includes(message)) {
      errors.push(message);
    }
    return fallback;
  }
}

/**
 * @param {GhClient} client
 * @param {RepoRef} repo
 * @param {number | string} checkId
 * @returns {Promise<Annotation[]>}
 */
async function annotations(client, repo, checkId) {
  const raw = await client.rest(`${repoPath(repo)}/check-runs/${checkId}/annotations?per_page=100`);
  const pages = Array.isArray(raw) ? raw : [];
  return pages.flat().filter(isRecord);
}

/**
 * @param {InspectContext} context
 * @param {GhClient} client
 * @param {RepoRef} repo
 * @param {number | string} checkId
 * @returns {Promise<Annotation[]>}
 */
function annotationsFor(context, client, repo, checkId) {
  const key = `${repoPath(repo)}\0${checkId}`;
  const existing = context.annotations.get(key);
  if (existing !== undefined) {
    return existing;
  }
  /** @type {Promise<Annotation[]>} */
  const pending = annotations(client, repo, checkId).catch((/** @type {unknown} */ error) => {
    if (context.annotations.get(key) === pending) {
      context.annotations.delete(key);
    }
    throw error;
  });
  context.annotations.set(key, pending);
  return pending;
}

/** @param {string} text */
const scrubUrls = (text) => text.replace(/https?:\/\/\S+/gi, "");

/**
 * @param {number | undefined} status
 * @param {string} diagnostic
 * @returns {boolean}
 */
const isFallbackRateLimit = (status, diagnostic) =>
  status === 429 ||
  ((status === 403 || status === undefined) && /\b(?:api\s+)?rate limit\s+exceeded\b/i.test(diagnostic));

/**
 * @param {string} executable
 * @param {number} jobId
 * @param {number} code
 * @param {string} stderr
 * @returns {QueryError}
 */
function classifyRunViewFailure(executable, jobId, code, stderr) {
  const detail = stderr.trim().split(/\r?\n/, 1)[0] ?? "";
  const message = `${executable} run view --job ${jobId}: ${detail.length > 0 ? detail : `exit ${code}`}`;
  const httpStatus = /\bHTTP\s+(\d{3})\b/i.exec(stderr)?.[1];
  const status = httpStatus === undefined ? undefined : Number(httpStatus);
  const diagnostic = scrubUrls(stderr);
  /** @type {Map<string, string>} */
  const headers = new Map();
  const sso = samlSsoOf({ status, headers, body: { message: diagnostic } });
  if (sso !== undefined) {
    return new QueryError(message, { retryable: false, status: status ?? 403, sso });
  }
  if (code === 4 || status === 401) {
    return new QueryError(message, { retryable: true, status: 401, authError: true });
  }
  const rateLimit = rateLimitOf({ status, headers, body: { message: diagnostic } });
  if (rateLimit !== undefined) {
    return new QueryError(message, { status, rateLimit });
  }
  if (isFallbackRateLimit(status, diagnostic)) {
    const kind = status === 429 ? null : "primary";
    return new QueryError(message, { status, rateLimit: { kind, notBefore: Date.now() + 60_000 } });
  }
  return new QueryError(message, { status, retryable: status === undefined || ![403, 404, 410, 422].includes(status) });
}

/**
 * @param {QueryError} error
 * @param {string} text
 * @returns {boolean}
 */
const isAuthOrRateLimit = (error, text) => {
  if (
    error.authError ||
    error.sso !== undefined ||
    error.rateLimit !== undefined ||
    error.status === 401 ||
    error.status === 403
  ) {
    return true;
  }
  if (error.status === 404) {
    return false;
  }
  return /\b(?:unauthorized|forbidden|bad credentials|resource not accessible|saml\s+(?:enforcement|sso)|sso\s+(?:enforcement|required)|rate limit(?:ed|\s+exceeded)?|secondary rate limit|authentication\s+required|not\s+authenticated|authorization\s+required)\b/i.test(
    scrubUrls(text),
  );
};

/**
 * @param {QueryError} error
 * @param {string} text
 * @returns {boolean}
 */
const isUnavailableLog = (error, text) =>
  !isAuthOrRateLimit(error, text) &&
  (error.status === 404 || /(?:not available|log not found)/i.test(text) || /\b404\s+Not Found\b/i.test(text));

/**
 * @param {unknown} raw
 * @returns {ActionsJob | null}
 */
function asActionsJob(raw) {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "number" ||
    typeof raw.run_id !== "number" ||
    typeof raw.name !== "string" ||
    typeof raw.status !== "string"
  ) {
    return null;
  }
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .filter(isRecord)
        .filter((step) => typeof step.status === "string")
        .map((step) => {
          /** @type {{ name?: string, number?: number, status: string, conclusion: string | null }} */
          const item = {
            status: typeof step.status === "string" ? step.status : "",
            conclusion: typeof step.conclusion === "string" ? step.conclusion : null,
          };
          if (typeof step.name === "string") {
            item.name = step.name;
          }
          if (typeof step.number === "number") {
            item.number = step.number;
          }
          return item;
        })
    : undefined;
  return {
    id: raw.id,
    run_id: raw.run_id,
    name: raw.name,
    status: raw.status,
    conclusion: typeof raw.conclusion === "string" ? raw.conclusion : null,
    ...(typeof raw.html_url === "string" ? { html_url: raw.html_url } : {}),
    ...(steps !== undefined ? { steps } : {}),
  };
}

/**
 * @param {unknown} raw
 * @returns {ActionsRun}
 */
function asActionsRun(raw) {
  const record = isRecord(raw) ? raw : {};
  return {
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    status: typeof record.status === "string" ? record.status : "unknown",
    conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
  };
}

/**
 * @param {GhClient} client
 * @param {GithubLogTarget} target
 * @param {InspectContext} context
 * @returns {Promise<{ run: ActionsRun, jobs: ActionsJob[] }>}
 */
function actionRun(client, target, context) {
  const cacheKey = `${repoPath(target)}\0${target.runId}\0${target.attempt ?? ""}`;
  const existing = context.actionRuns.get(cacheKey);
  if (existing !== undefined) {
    return existing;
  }
  const runPath = `${repoPath(target)}/actions/runs/${target.runId}`;
  const snapshotPath = target.attempt !== undefined ? `${runPath}/attempts/${target.attempt}` : runPath;
  /** @type {Promise<{ run: ActionsRun, jobs: ActionsJob[] }>} */
  const pending = readTogether([
    client.rest(snapshotPath, { paginate: false }),
    client.rest(`${snapshotPath}/jobs?per_page=100`),
  ])
    .then(([rawRun, rawPages]) => {
      const pages = Array.isArray(rawPages) ? rawPages : [];
      /** @type {ActionsJob[]} */
      const jobs = [];
      for (const page of pages) {
        if (isRecord(page) && Array.isArray(page.jobs)) {
          for (const entry of page.jobs) {
            const job = asActionsJob(entry);
            if (job) {
              jobs.push(job);
            }
          }
        }
      }
      return { run: asActionsRun(rawRun), jobs };
    })
    .catch((/** @type {unknown} */ error) => {
      if (context.actionRuns.get(cacheKey) === pending) {
        context.actionRuns.delete(cacheKey);
      }
      throw error;
    });
  context.actionRuns.set(cacheKey, pending);
  return pending;
}

/**
 * @param {GhClient} client
 * @param {ActionsJob} job
 * @param {Array<{ name?: string, number?: number, status: string, conclusion: string | null }>} failedSteps
 * @param {string} base
 * @param {string} githubRepo
 * @param {number} maxLines
 * @param {string[]} logErrors
 * @returns {Promise<string[]>}
 */
async function readActionsJobLogTail(client, job, failedSteps, base, githubRepo, maxLines, logErrors) {
  try {
    const { code, stdout, stderr } = await client.run([
      "run",
      "view",
      "--repo",
      githubRepo,
      "--job",
      String(job.id),
      "--log-failed",
    ]);
    if (code === 0) {
      return tail(stdout, maxLines);
    }
    const failure = classifyRunViewFailure(client.executable, job.id, code ?? 1, stderr);
    const inProgress = !isAuthOrRateLimit(failure, stderr) && /still in progress/i.test(stderr);
    if (inProgress || isUnavailableLog(failure, stderr)) {
      const jobPath = `${base}/jobs/${job.id}`;
      const numberedSteps = failedSteps.filter((step) => step.number !== undefined);
      /** @type {string[]} */
      let paths = [];
      if (numberedSteps.length > 0) {
        paths = numberedSteps.map((step) => `${jobPath}/steps/${String(step.number)}/logs`);
      } else if (inProgress) {
        paths = [`${jobPath}/logs`];
      }
      if (paths.length > 0) {
        /** @type {string[]} */
        const logs = [];
        for (const path of paths) {
          logs.push(await collect(logErrors, () => client.text(path), ""));
        }
        return tail(logs.join("\n"), maxLines);
      }
    }
    throw failure;
  } catch (error) {
    if (!isReadFailure(error)) {
      throw error;
    }
    logErrors.push(formatReadFailure(error));
    return [];
  }
}

/**
 * @param {GhClient} client
 * @param {GithubLogTarget} target
 * @param {TargetReport} report
 * @param {number} maxLines
 * @param {InspectContext} context
 */
async function inspectActions(client, target, report, maxLines, context) {
  const repo = `${target.owner}/${target.repo}`;
  const base = `${repoPath(target)}/actions`;
  /** @type {ActionsJob[]} */
  let jobs;
  /** @type {ActionsRun | undefined} */
  let run;
  if (target.jobId !== undefined) {
    const job = asActionsJob(await client.rest(`${base}/jobs/${target.jobId}`, { paginate: false }));
    if (!job || String(job.run_id) !== target.runId) {
      throw new QueryError(`job ${target.jobId} does not belong to run ${target.runId}`);
    }
    jobs = [job];
    report.status = job.conclusion ?? job.status;
  } else {
    ({ run, jobs } = await actionRun(client, target, context));
    report.status = run.conclusion ?? run.status;
    if (report.name === undefined && run.name !== undefined) {
      report.name = run.name;
    }
  }
  report.runId = target.runId;
  const githubRepo = `${target.host}/${repo}`;
  const failed = jobs.filter(githubFailed);
  if (failed.length > 0 || (run !== undefined && githubFailed(run))) {
    report.rerunCommands.push([client.executable, "run", "rerun", target.runId, "--failed", "--repo", githubRepo]);
  }
  report.jobs = await mapConcurrent(failed, CONCURRENCY, (job) =>
    context.limit(async () => {
      const failedSteps = (job.steps ?? []).filter(githubFailed);
      /** @type {string[]} */
      const annotationErrors = [];
      /** @type {string[]} */
      const logErrors = [];
      /** @type {Annotation[]} */
      let jobAnnotations = [];
      /** @type {string[]} */
      let logTail = [];
      await Promise.all([
        (async () => {
          if (target.check?.id === job.id) {
            return;
          }
          jobAnnotations = await collect(annotationErrors, () => annotationsFor(context, client, target, job.id), []);
        })(),
        (async () => {
          logTail = await readActionsJobLogTail(client, job, failedSteps, base, githubRepo, maxLines, logErrors);
        })(),
      ]);
      report.errors.push(...annotationErrors, ...logErrors);
      return {
        id: String(job.id),
        name: job.name,
        status: job.conclusion,
        url: job.html_url,
        failedSteps: failedSteps.map((step) => step.name ?? ""),
        annotations: jobAnnotations,
        logTail,
      };
    }),
  );
}

/**
 * @param {DepotLogTarget} target
 * @param {DepotRun} run
 */
const depotRunKey = (target, run) => `${target.org}/${run.run_id}`;

/**
 * @param {DepotLogTarget} target
 * @param {Map<string, Promise<{ run: DepotRun, workflowId: string | null }>>} runs
 */
function getDepotRun(target, runs) {
  const key = `${target.org}/${target.id}`;
  const existing = runs.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const pending = resolveDepotRun(target);
  runs.set(key, pending);
  return pending;
}

/**
 * @param {unknown} raw
 * @param {string} attemptId
 * @returns {Record<string, unknown> | undefined}
 */
function findAttemptDiagnosis(raw, attemptId) {
  if (!isRecord(raw) || !Array.isArray(raw.representative_attempts)) {
    return;
  }
  for (const item of raw.representative_attempts) {
    if (isRecord(item) && item.attempt_id === attemptId) {
      return item;
    }
  }
  return;
}

/**
 * @param {DepotLogTarget} target
 * @param {DepotRun} run
 * @param {import("./depot.mjs").DepotWorkflow} workflow
 * @param {import("./depot.mjs").DepotJob} job
 * @param {TargetReport} report
 * @param {InspectContext} context
 * @returns {Promise<Annotation[]>}
 */
async function readDepotAnnotations(target, run, workflow, job, report, context) {
  const repo = depotGitHubRepo(run.repo);
  const sha = run.head_sha ?? run.sha;
  if (target.check !== undefined || repo === null || sha === undefined || sha.length === 0) {
    return [];
  }
  return collect(
    report.errors,
    async () => {
      const client = context.clientFor(repo);
      const key = `${repoPath(repo)}@${sha}`;
      const existing = context.checks.get(key) ?? createGitHub(client).commitCheckRuns(repo, sha);
      context.checks.set(key, existing);
      const match = (await existing).find((check) => {
        const link = check.details_url !== null ? parseDepotUrl(check.details_url) : null;
        return link?.org === target.org && link.id === workflow.workflow_id && link.jobId === job.job_id;
      });
      return match ? annotationsFor(context, client, repo, match.id) : [];
    },
    [],
  );
}

/**
 * Matches Depot CLI's truncation marker.
 * @param {boolean} truncated
 * @param {unknown} originalLength
 * @returns {string}
 */
function truncatedSuffix(truncated, originalLength) {
  if (!truncated) {
    return "";
  }
  return typeof originalLength === "number" && originalLength > 0
    ? ` (truncated from ${originalLength} chars)`
    : " (truncated)";
}

/**
 * @param {Record<string, unknown> | undefined} failure
 * @returns {{ relevantLines: string, failureMessage: string }}
 */
function depotFailureText(failure) {
  const relevantLines = Array.isArray(failure?.relevant_lines)
    ? failure.relevant_lines
        .filter(isRecord)
        .map((line) => {
          const content = typeof line.content === "string" ? line.content : "";
          return `${content}${truncatedSuffix(line.content_truncated === true, line.content_original_length)}`;
        })
        .join("\n")
    : "";
  const failureMessage =
    typeof failure?.error_message === "string"
      ? `${failure.error_message}${truncatedSuffix(
          failure.error_message_truncated === true,
          failure.error_message_original_length,
        )}`
      : "";
  return { relevantLines, failureMessage };
}

/**
 * @param {JobDetail} detail
 * @param {unknown} stepsPayload
 */
function applyDepotSteps(detail, stepsPayload) {
  const stepsRecord = isRecord(stepsPayload) ? stepsPayload : null;
  if (stepsRecord?.available === false) {
    detail.stepsUnavailable = true;
  }
  if (stepsRecord?.truncated === true) {
    detail.stepsTruncated = true;
  }
  const stepsList = stepsRecord !== null && Array.isArray(stepsRecord.steps) ? stepsRecord.steps : [];
  detail.failedSteps = stepsList
    .filter(isRecord)
    .filter((step) =>
      githubFailed({
        status: typeof step.status === "string" ? step.status : undefined,
        conclusion: typeof step.conclusion === "string" ? step.conclusion : null,
      }),
    )
    .map((step) => (typeof step.name === "string" ? step.name : ""));
}

/**
 * @param {{
 *   target: DepotLogTarget,
 *   run: DepotRun,
 *   workflowId: string | null,
 *   attemptId: string,
 *   statusKey: string,
 *   diagnoseRun: boolean,
 *   report: TargetReport,
 *   context: InspectContext,
 * }} input
 * @returns {Promise<{ failure: Record<string, unknown> | undefined, omitted: boolean }>}
 */
async function fetchDepotFailureDiagnosis({
  target,
  run,
  workflowId,
  attemptId,
  statusKey,
  diagnoseRun,
  report,
  context,
}) {
  /** @type {Record<string, unknown> | undefined} */
  let failure;
  if (diagnoseRun) {
    const diagnosisKey =
      workflowId !== null && target.jobId === null ? `${statusKey}\0workflow\0${workflowId}` : statusKey;
    const diagnosticArgs =
      workflowId !== null && target.jobId === null
        ? ["diagnose", "--workflow", workflowId]
        : ["diagnose", "--run", run.run_id];
    const existingDiag = context.diagnoses.get(diagnosisKey) ?? depotJson(target.org, diagnosticArgs);
    context.diagnoses.set(diagnosisKey, existingDiag);
    const runDiagnosis = await collect(report.errors, () => existingDiag, null);
    failure = findAttemptDiagnosis(runDiagnosis, attemptId);
    if (!failure && hasOmittedDuplicates(runDiagnosis)) {
      return { failure: undefined, omitted: true };
    }
  }
  if (!failure) {
    const attemptDiag = await collect(
      report.errors,
      () => depotJson(target.org, ["diagnose", "--attempt", attemptId]),
      null,
    );
    failure = findAttemptDiagnosis(attemptDiag, attemptId);
  }
  return { failure, omitted: false };
}

/**
 * @param {{
 *   target: DepotLogTarget,
 *   run: DepotRun,
 *   workflowId: string | null,
 *   workflow: import("./depot.mjs").DepotWorkflow,
 *   job: import("./depot.mjs").DepotJob,
 *   jobAttempt: import("./depot.mjs").DepotAttempt | null,
 *   statusKey: string,
 *   diagnoseRun: boolean,
 *   report: TargetReport,
 *   context: InspectContext,
 * }} input
 * @returns {Promise<JobDetail>}
 */
async function inspectDepotJob({
  target,
  run,
  workflowId,
  workflow,
  job,
  jobAttempt,
  statusKey,
  diagnoseRun,
  report,
  context,
}) {
  /** @type {JobDetail} */
  const detail = {
    id: job.job_id,
    name: job.job_display_name,
    status: jobAttempt?.status ?? job.status,
    url: jobAttempt?.view_url,
    failedSteps: [],
    logTail: [],
    annotations: await readDepotAnnotations(target, run, workflow, job, report, context),
  };
  if (!jobAttempt || jobAttempt.status === "cancelled") {
    return detail;
  }
  const { attempt_id: attemptId } = jobAttempt;
  const { failure, omitted } = await fetchDepotFailureDiagnosis({
    target,
    run,
    workflowId,
    attemptId,
    statusKey,
    diagnoseRun,
    report,
    context,
  });
  if (omitted) {
    detail.omitted = "Omitted by Depot run diagnosis after representative failures.";
    return detail;
  }
  const stepsPayload = await collect(report.errors, () => depotJson(target.org, ["steps", attemptId]), null);
  applyDepotSteps(detail, stepsPayload);
  const { relevantLines, failureMessage } = depotFailureText(failure);
  if (relevantLines.length > 0 && failure?.error_message_truncated === true && failureMessage.length > 0) {
    detail.errorMessage = failureMessage;
  }
  detail.logTail = tail(relevantLines.length > 0 ? relevantLines : failureMessage, context.maxLines);
  return detail;
}

/**
 * @param {DepotLogTarget} target
 * @param {TargetReport} report
 * @param {InspectContext} context
 */
async function inspectDepot(target, report, context) {
  const { runs, statuses, failedJobsByRun } = context;
  const { run, workflowId } = await getDepotRun(target, runs);
  report.runId = run.run_id;
  const statusKey = depotRunKey(target, run);
  const existingStatus = statuses.get(statusKey) ?? depotStatus(target.org, run.run_id);
  statuses.set(statusKey, existingStatus);
  const snapshot = await existingStatus;
  const { workflows, status, attempt } = selectDepotTarget(snapshot, { ...target, workflowId });
  report.status = status;
  const retry = ["depot", "ci", "retry", run.run_id, "--org", target.org];
  const diagnoseRun = target.jobId === null || (failedJobsByRun.get(statusKey)?.size ?? 0) > 1;
  /** @type {Array<{ workflow: import("./depot.mjs").DepotWorkflow, job: import("./depot.mjs").DepotJob }>} */
  const failedJobs = [];
  for (const workflow of workflows) {
    const failures = workflow.jobs.filter((job) => depotFailed(attempt?.status ?? job.status));
    failedJobs.push(...failures.map((job) => ({ workflow, job })));
    if (workflow.error_message !== undefined && workflow.error_message.length > 0) {
      report.workflowErrors.push({ name: workflow.name, message: workflow.error_message });
    }
    if (target.jobId !== null) {
      for (const job of failures) {
        if (depotFailed(job.status)) {
          report.rerunCommands.push([...retry, "--job", job.job_id]);
        }
      }
    } else if (failures.length > 0) {
      report.rerunCommands.push([...retry, "--failed", "--workflow", workflow.workflow_id]);
    }
  }
  report.jobs = await mapConcurrent(failedJobs, CONCURRENCY, ({ workflow, job }) =>
    context.limit(() => {
      const jobAttempt =
        attempt ??
        (job.attempts ?? []).reduce(
          (/** @type {import("./depot.mjs").DepotAttempt | null} */ latest, item) =>
            latest === null || item.attempt > latest.attempt ? item : latest,
          null,
        );
      return inspectDepotJob({
        target,
        run,
        workflowId,
        workflow,
        job,
        jobAttempt,
        statusKey,
        diagnoseRun,
        report,
        context,
      });
    }),
  );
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
        let detail = typeof raw.status === "string" ? raw.status : null;
        if (typeof raw.conclusion === "string") {
          detail = raw.conclusion;
        }
        /** @type {CheckRef} */
        const check = {
          ...(typeof raw.id === "number" ? { id: raw.id } : {}),
          name: typeof raw.name === "string" ? raw.name : "",
          detail,
          link: typeof raw.html_url === "string" ? raw.html_url : "",
          detailsUrl: typeof raw.details_url === "string" ? raw.details_url : null,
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
    const level = typeof note.annotation_level === "string" ? note.annotation_level : "";
    const filePath = typeof note.path === "string" ? note.path : "";
    const line = typeof note.start_line === "number" ? String(note.start_line) : "";
    const message = typeof note.message === "string" ? note.message : "";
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
