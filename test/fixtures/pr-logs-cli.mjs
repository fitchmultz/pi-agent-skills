// Replays GitHub and Depot CLI responses at the process boundary.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";

/**
 * @typedef {{ code?: number, stderr?: string, text?: string, data?: unknown, pages?: unknown[] }} Outcome
 * @typedef {Outcome & { sequence?: Outcome[] }} Response
 * @typedef {{ cli: string, key: string, argv: string[] }} Call
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
export function record(value) {
  assert.ok(isRecord(value), "expected a JSON object");
  return value;
}

/** @param {string} cli @param {readonly string[]} argv @returns {Call} */
export function cliCall(cli, argv) {
  const key =
    cli !== "depot" && argv[0] === "api" ? argv[argv[1] === "--allow-escape-sequences" ? 2 : 1] : argv.join(" ");
  assert.ok(key !== undefined && key.length > 0, "expected a CLI command or GitHub API endpoint");
  return { cli, key, argv: [...argv] };
}

/** @param {Call} call @param {unknown} env */
export function assertSanitizedEnv({ cli }, env) {
  const blocked = ["GH_TOKEN", "GITHUB_TOKEN"];
  if (cli === "depot") {
    blocked.push("GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN");
  }
  for (const name of blocked) {
    assert.ok(!(name in record(env)), `${cli} received ambient ${name}`);
  }
}

/** @param {readonly string[]} argv @param {unknown} value */
export function formatOutcome(argv, value) {
  const { code = 0, stderr, pages, data, text } = record(value);
  assert.ok(typeof code === "number");
  assert.ok(stderr === undefined || typeof stderr === "string");
  assert.ok(text === undefined || typeof text === "string");
  assert.ok(pages === undefined || Array.isArray(pages));
  let stdout = "";
  if (code === 0) {
    stdout = argv.includes("--include")
      ? (pages ?? [data])
          .map((/** @type {unknown} */ page) => `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(page)}\n`)
          .join("")
      : (text ?? JSON.stringify(data));
  }
  return { code, stdout, stderr: stderr !== undefined && stderr.length > 0 ? `${stderr}\n` : "" };
}

/** @param {string} line @returns {Call} */
export function readCall(line) {
  const { cli, key, argv } = record(JSON.parse(line));
  assert.ok(typeof cli === "string" && typeof key === "string");
  assert.ok(Array.isArray(argv) && argv.every((/** @type {unknown} */ arg) => typeof arg === "string"));
  return { cli, key, argv };
}

if (import.meta.main) {
  const executable = process.argv[1];
  const { PR_LOGS_FIXTURE: scenario, PR_LOGS_FIXTURE_LOG: log } = process.env;
  assert.ok(executable !== undefined && scenario !== undefined && log !== undefined);
  const call = cliCall(basename(executable), process.argv.slice(2));
  assertSanitizedEnv(call, process.env);
  const fixture = record(JSON.parse(readFileSync(scenario, "utf8")));
  const response = record(fixture[call.cli])[call.key];
  if (response === undefined && call.key === "auth token --hostname github.com") {
    process.exit(1); // No token by default: exercise GitHub's CLI path.
  }
  appendFileSync(log, `${JSON.stringify(call)}\n`);
  assert.ok(response !== undefined, `Unexpected ${call.cli} invocation: ${call.key}`);
  const { code, stdout, stderr } = formatOutcome(call.argv, response);
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
