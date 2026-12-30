// Replays GitHub REST/GraphQL and Depot CLI snapshots at the process boundary.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function record(value) {
  assert.ok(isRecord(value));
  return value;
}

/** @param {string[]} argv */
function githubKey(argv) {
  if (argv[0] !== "api") {
    return argv.join(" ");
  }
  const key = argv[argv[1] === "--allow-escape-sequences" ? 2 : 1];
  assert.ok(key !== undefined, "Missing GitHub API endpoint");
  return key;
}

const argv = process.argv.slice(2);
const executable = process.argv[1];
assert.ok(executable !== undefined);
const cli = basename(executable);
if (argv[0] === "auth") {
  process.exit(1); // Keep the offline GitHub client on the CLI path.
}
const blockedEnvTokens = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  ...(cli === "depot" ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] : []),
];
const leakedTokens = blockedEnvTokens.filter((name) => name in process.env);
if (leakedTokens.length > 0) {
  throw new Error(`Unexpected ambient GitHub credentials: ${leakedTokens.join(", ")}`);
}
const { PR_LOGS_FIXTURE: scenario, PR_LOGS_FIXTURE_LOG: log } = process.env;
assert.ok(scenario !== undefined && log !== undefined);
const key = cli === "depot" ? argv.join(" ") : githubKey(argv);
const call = { cli, key, argv };
const fixture = record(JSON.parse(readFileSync(scenario, "utf8")));
const prior = readFileSync(log, "utf8")
  .split("\n")
  .filter(Boolean)
  .filter((line) => {
    const { cli: loggedCli, key: loggedKey, finished } = record(JSON.parse(line));
    return loggedCli === cli && loggedKey === key && finished !== true;
  }).length;
appendFileSync(log, `${JSON.stringify(call)}\n`);
const response = record(fixture[cli] ?? {})[key];
assert.ok(response !== undefined, `Unexpected ${cli} invocation: ${key}`);
const fallback = record(response);
const { sequence } = fallback;
assert.ok(sequence === undefined || Array.isArray(sequence));
/** @type {readonly unknown[] | undefined} */
const entries = sequence;
const { delayMs, stderr, code, pages, data, text } = record(entries?.[prior] ?? fallback);
if (typeof delayMs === "number" && delayMs !== 0) {
  await delay(delayMs);
  appendFileSync(log, `${JSON.stringify({ ...call, finished: true })}\n`);
}
if (typeof stderr === "string" && stderr !== "") {
  console.error(stderr);
}
if (typeof code === "number" && code !== 0) {
  process.exit(code);
}
if (argv.includes("--include")) {
  assert.ok(pages === undefined || Array.isArray(pages));
  /** @type {readonly unknown[]} */
  const output = pages ?? [data];
  for (const page of output) {
    process.stdout.write(`HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(page)}\n`);
  }
} else {
  assert.ok(text === undefined || typeof text === "string");
  process.stdout.write(text ?? JSON.stringify(data));
}
