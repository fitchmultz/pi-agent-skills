// Shared log-inspection primitives and GitHub Actions run/job/step log
// inspection helpers for `pr-logs.mjs` and `pr-logs-depot.mjs`.

import { Readable } from "node:stream";
import { DepotError } from "./depot.mjs";
import { QueryError, formatRateLimit, rateLimitOf, readTogether, samlSsoOf } from "./gh-client.mjs";

/**
 * @typedef {import("./depot.mjs").DepotRun} DepotRun
 * @typedef {import("./depot.mjs").DepotStatus} DepotStatus
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./github.mjs").RawCheckRun} RawCheckRun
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

export const CONCURRENCY = 6;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapConcurrent(items, concurrency, fn) {
  /** @type {R[]} */
  const results = [];
  /** @param {[number, T]} entry */
  async function mapEntry([index, item]) {
    results[index] = await fn(item);
  }
  await Readable.from(items.entries()).forEach(mapEntry, { concurrency });
  return results;
}

/** @param {RepoRef} ref */
export const repoPath = ({ owner, repo }) => `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

/** @param {{ status?: string | undefined, conclusion?: string | null | undefined }} item */
export const githubFailed = ({ status, conclusion }) =>
  status === "completed" &&
  conclusion !== null &&
  conclusion !== undefined &&
  conclusion.length > 0 &&
  !["success", "neutral", "skipped"].includes(conclusion);

/**
 * @param {string} text
 * @param {number} count
 * @returns {string[]}
 */
export const tail = (text, count) =>
  text
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .slice(-count);

/**
 * @param {unknown} error
 * @returns {error is QueryError | DepotError}
 */
export function isReadFailure(error) {
  return error instanceof QueryError || error instanceof DepotError;
}

/**
 * @param {QueryError | DepotError} error
 * @returns {string}
 */
export const formatReadFailure = (error) =>
  error instanceof QueryError && error.rateLimit !== undefined ? formatRateLimit(error.rateLimit) : error.message;

/**
 * @template T
 * @param {string[]} errors
 * @param {() => Promise<T>} read
 * @param {T} fallback
 * @returns {Promise<T>}
 */
export async function collect(errors, read, fallback) {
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
export function annotationsFor(context, client, repo, checkId) {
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
    typeof raw["id"] !== "number" ||
    typeof raw["run_id"] !== "number" ||
    typeof raw["name"] !== "string" ||
    typeof raw["status"] !== "string"
  ) {
    return null;
  }
  const steps = Array.isArray(raw["steps"])
    ? raw["steps"]
        .filter(isRecord)
        .filter((step) => typeof step["status"] === "string")
        .map((step) => {
          /** @type {{ name?: string, number?: number, status: string, conclusion: string | null }} */
          const item = {
            status: typeof step["status"] === "string" ? step["status"] : "",
            conclusion: typeof step["conclusion"] === "string" ? step["conclusion"] : null,
          };
          if (typeof step["name"] === "string") {
            item.name = step["name"];
          }
          if (typeof step["number"] === "number") {
            item.number = step["number"];
          }
          return item;
        })
    : undefined;
  return {
    id: raw["id"],
    run_id: raw["run_id"],
    name: raw["name"],
    status: raw["status"],
    conclusion: typeof raw["conclusion"] === "string" ? raw["conclusion"] : null,
    ...(typeof raw["html_url"] === "string" ? { html_url: raw["html_url"] } : {}),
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
    ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
    status: typeof record["status"] === "string" ? record["status"] : "unknown",
    conclusion: typeof record["conclusion"] === "string" ? record["conclusion"] : null,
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
        if (isRecord(page) && Array.isArray(page["jobs"])) {
          for (const entry of page["jobs"]) {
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
export async function inspectActions(client, target, report, maxLines, context) {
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
