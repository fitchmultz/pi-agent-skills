import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cases, routingTools } from "./cases.mjs";
import { isRecord, parseJson } from "./inputs.mjs";
import { createHost, runCase, skillDigest, supportedThinkingLevels } from "./runtime.mjs";

/**
 * @typedef {import("./runtime.mjs").EvalCase} EvalCase
 * @typedef {import("./runtime.mjs").EvalRecord} CaseRecord
 * @typedef {{
 *   query: string,
 *   should_trigger: boolean,
 *   skill?: string,
 * }} RawTriggerEntry
 * @typedef {{
 *   name: string,
 *   skillsDir: string,
 *   withoutSkills?: boolean,
 *   digest?: string,
 * }} Variant
 */

/**
 * @param {unknown} value
 * @returns {RawTriggerEntry[]}
 */
function parseTriggerEntries(value) {
  assert(Array.isArray(value), "Expected trigger JSON array");
  return value.map((item) => {
    assert(isRecord(item), "Expected trigger entry object");
    assert(typeof item["query"] === "string", "Expected string query");
    assert(typeof item["should_trigger"] === "boolean", "Expected boolean should_trigger");
    /** @type {RawTriggerEntry} */
    const entry = { query: item["query"], should_trigger: item["should_trigger"] };
    if (typeof item["skill"] === "string") {
      entry.skill = item["skill"];
    }
    return entry;
  });
}

/**
 * @param {string} suite
 * @param {string} skillsDir
 * @returns {Promise<EvalCase[]>}
 */
async function selectSuiteCases(suite, skillsDir) {
  if (suite === "routing") {
    /** @type {EvalCase[]} */
    const selected = [];
    const directories = (await readdir(skillsDir, { withFileTypes: true }))
      .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const directory of directories) {
      const skill = directory.name;
      const file = join(skillsDir, skill, "evals", "trigger-evals.json");
      /** @type {string} */
      let content;
      try {
        content = await readFile(file, "utf8");
      } catch (error) {
        if (isRecord(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")) {
          continue;
        }
        throw error;
      }
      const prompts = parseTriggerEntries(parseJson(content, file));
      selected.push(
        ...prompts.map((prompt, index) => ({
          id: `${skill}:${index + 1}`,
          skill,
          mode: "routing",
          prompt: prompt.query,
          shouldTrigger: prompt.should_trigger,
          tools: routingTools,
        })),
      );
    }
    return selected;
  }
  if (suite === "held-out") {
    const file = fileURLToPath(new URL("./held-out.json", import.meta.url));
    const raw = parseJson(await readFile(file, "utf8"), file);
    return parseTriggerEntries(raw).map((entry, index) => {
      assert(typeof entry.skill === "string", "held-out entry requires skill");
      return {
        id: `held-out:${index + 1}`,
        skill: entry.skill,
        mode: "routing",
        prompt: entry.query,
        shouldTrigger: entry.should_trigger,
        tools: routingTools,
      };
    });
  }
  return cases;
}

const USAGE =
  "Run native Pi skill evaluations. Requires configured model access.\n\nnode evals/run.mjs [--suite behavior|routing|held-out] [--skills PATH] [--baseline PATH]\n  [--no-skills-control] [--case ID ...] [--skill NAME] [--repeat N] [--jobs N]\n  [--provider openai-codex|openai] [--model ID] [--thinking LEVEL]\n  [--profile FILE] [--auth FILE] [--out JSONL] [--timeout MS]\n  [-h | --help]\n\nPI_HOST_INDEX selects another installed Pi SDK; each host keeps its own dependencies.\nReports contain synthetic task outputs and tool traces, never headers or credentials.";

/**
 * @param {unknown} error
 * @returns {never}
 */
function failUsage(error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`evals/run.mjs: ${message}\n\n${USAGE}`);
  process.exit(2);
}

/**
 * @param {boolean} valid
 * @param {string} message
 */
function requireOption(valid, message) {
  if (!valid) {
    failUsage(message);
  }
}

function parseCli() {
  try {
    return parseArgs({
      options: {
        suite: { type: "string", default: "behavior" },
        skills: { type: "string", default: fileURLToPath(new URL("../skills", import.meta.url)) },
        baseline: { type: "string" },
        "no-skills-control": { type: "boolean", default: false },
        case: { type: "string", multiple: true },
        skill: { type: "string" },
        repeat: { type: "string", default: "1" },
        jobs: { type: "string", default: "1" },
        provider: { type: "string", default: "openai-codex" },
        model: { type: "string", default: "gpt-6.3-astra" },
        thinking: { type: "string", default: "max" },
        profile: { type: "string" },
        auth: { type: "string" },
        out: { type: "string" },
        timeout: { type: "string", default: "300000" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (error) {
    failUsage(error);
  }
}

async function harnessDigest() {
  const directory = new URL("./", import.meta.url);
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && (entry.name.endsWith(".mjs") || entry.name === "held-out.json"))
    .map((entry) => entry.name)
    .sort();
  const inputs = await Promise.all(files.map((file) => readFile(new URL(file, directory))));
  return createHash("sha256").update(inputs.join("\0")).digest("hex");
}

/**
 * @param {ReturnType<typeof parseCli>} values
 */
function parseRunOptions(values) {
  requireOption(["behavior", "routing", "held-out"].includes(values.suite), "Unknown suite");
  const repeat = Number(values.repeat);
  const timeoutMs = Number(values.timeout);
  const jobs = Number(values.jobs);
  requireOption(Number.isSafeInteger(repeat) && repeat > 0, "repeat must be a positive integer");
  requireOption(Number.isSafeInteger(jobs) && jobs > 0 && jobs <= 8, "jobs must be an integer from 1 to 8");
  requireOption(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "timeout must be positive milliseconds");
  const hasNoSkillsControl = values["no-skills-control"];
  requireOption(
    values.suite === "behavior" || !hasNoSkillsControl,
    "No-skills controls measure task quality, not skill selection",
  );
  return { repeat, timeoutMs, jobs, hasNoSkillsControl };
}

/**
 * @param {ReturnType<typeof parseCli>} values
 * @param {string} skillsDir
 */
async function selectRunCases(values, skillsDir) {
  let selected = await selectSuiteCases(values.suite, skillsDir);
  if (values.skill !== undefined && values.skill.length > 0) {
    selected = selected.filter((item) => item.skill === values.skill);
  }
  const caseIds = values.case;
  if (caseIds !== undefined && caseIds.length > 0) {
    for (const id of caseIds) {
      requireOption(
        selected.some((item) => item.id === id),
        `Unknown case: ${id}`,
      );
    }
    selected = selected.filter((item) => caseIds.includes(item.id));
  }
  requireOption(selected.length > 0, "No evaluation cases selected");
  return selected;
}

/**
 * @param {ReturnType<typeof parseCli>} values
 * @param {string} skillsDir
 * @param {boolean} hasNoSkillsControl
 * @returns {Variant[]}
 */
function createVariants(values, skillsDir, hasNoSkillsControl) {
  return [
    ...(values.baseline !== undefined ? [{ name: "baseline", skillsDir: resolve(values.baseline) }] : []),
    ...(hasNoSkillsControl ? [{ name: "no-skills", skillsDir, withoutSkills: true }] : []),
    { name: "candidate", skillsDir },
  ];
}

/**
 * @param {ReturnType<typeof parseCli>} values
 */
async function prepareRun(values) {
  const { repeat, timeoutMs, jobs, hasNoSkillsControl } = parseRunOptions(values);
  const skillsDir = resolve(values.skills);
  const selected = await selectRunCases(values, skillsDir);
  const host = await createHost({
    provider: values.provider,
    modelId: values.model,
    ...(values.auth !== undefined ? { authPath: values.auth } : {}),
  });
  requireOption(
    supportedThinkingLevels(host.model).some((level) => level === values.thinking),
    `Unsupported thinking level: ${values.thinking}`,
  );
  const available = await host.modelRuntime.getAvailable(values.provider, { signal: AbortSignal.timeout(15000) });
  assert(
    available.some((model) => model.id === values.model),
    `Authentication unavailable for ${values.provider}/${values.model}`,
  );
  const profile = values.profile !== undefined ? await readFile(values.profile, "utf8") : "";
  const harnessSha256 = await harnessDigest();
  const variants = createVariants(values, skillsDir, hasNoSkillsControl);
  for (const variant of variants) {
    variant.digest = await skillDigest(variant.skillsDir);
  }
  const output = resolve(
    values.out ?? `.eval-results/${new Date().toISOString().replaceAll(":", "-")}-${process.pid}.jsonl`,
  );
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, "", { flag: "wx" });
  return { repeat, timeoutMs, jobs, selected, host, profile, harnessSha256, variants, output };
}

async function main() {
  const values = parseCli();
  if (values.help === true) {
    console.log(USAGE);
    return;
  }
  const { repeat, timeoutMs, jobs, selected, host, profile, harnessSha256, variants, output } =
    await prepareRun(values);

  let writes = Promise.resolve();
  /** @param {Record<string, unknown>} value */
  const emit = (value) => {
    const write = writes.then(() => appendFile(output, `${JSON.stringify(value)}\n`));
    writes = write.catch(() => undefined);
    return write;
  };
  await emit({
    type: "run",
    startedAt: new Date().toISOString(),
    host: host.identity,
    suite: values.suite,
    thinking: values.thinking,
    repeat,
    jobs,
    timeoutMs,
    harnessSha256,
    profileSha256: createHash("sha256").update(profile).digest("hex"),
    cases: selected.map((item) => item.id),
    variants,
  });
  /** @type {CaseRecord[]} */
  const results = [];
  const pending = Array.from({ length: repeat }, (_, iteration) =>
    selected.map((testCase) => ({ iteration, testCase })),
  ).flat();
  /** @type {{ error: Error | undefined }} */
  const failure = { error: undefined };
  const stopped = () => failure.error !== undefined;
  await Promise.allSettled(
    Array.from({ length: jobs }, async () => {
      try {
        while (!stopped() && pending.length > 0) {
          const nextItem = pending.shift();
          if (!nextItem) {
            break;
          }
          const { iteration, testCase } = nextItem;
          const orderedVariants = iteration % 2 === 1 ? [...variants].reverse() : variants;
          for (const variant of orderedVariants) {
            if (stopped()) {
              break;
            }
            const record = await runCase(host, testCase, {
              ...variant,
              thinking: values.thinking,
              timeoutMs,
              profile,
              artifactDir: `${output}.artifacts/${variant.name}/${iteration + 1}/${testCase.id.replaceAll(/[^a-zA-Z0-9_.-]/g, "-")}`,
            });
            Object.assign(record, { type: "case", variant: variant.name, iteration: iteration + 1 });
            results.push(record);
            await emit(record);
            const failureSuffix =
              record.failure !== undefined && record.failure.length > 0 ? `: ${record.failure}` : "";
            console.log(
              `${record.passed ? "PASS" : "FAIL"} ${variant.name} ${testCase.id} #${iteration + 1}${failureSuffix}`,
            );
            assert.equal(record.skillsDigest, variant.digest, "Source changed between cases; discard this comparison");
          }
        }
      } catch (error) {
        failure.error ??= error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    }),
  );
  if (failure.error !== undefined) {
    throw failure.error;
  }
  const summary = Object.fromEntries(
    variants.map((variant) => {
      const rows = results.filter((row) => row.variant === variant.name);
      return [
        variant.name,
        {
          passed: rows.filter((row) => row.passed).length,
          total: rows.length,
          tokens: rows.reduce((sum, row) => sum + (row.usage?.tokens.total ?? 0), 0),
          elapsedMs: rows.reduce((sum, row) => sum + row.elapsedMs, 0),
          toolCalls: rows.reduce((sum, row) => sum + row.events.filter((event) => event.type === "call").length, 0),
        },
      ];
    }),
  );
  assert((await harnessDigest()) === harnessSha256, "Evaluation code changed during the run; discard this comparison");
  await emit({ type: "summary", summary });
  console.log(JSON.stringify({ output, summary }, null, 2));
  if (results.some((row) => row.variant === "candidate" && !row.passed)) {
    process.exitCode = 1;
  }
}

await main();
