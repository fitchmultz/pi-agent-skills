import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { importWatchPr, runWithHarness } from "../../test-support/watch-pr-harness.mjs";

const { runWatchRun } = await importWatchPr(() => import("../../skills/watch-pr/scripts/watch-run.mjs"));

export const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
export const OLD = "11a9aa048330dd5d4ea528e1884db45fcc7054b1";
export const REPO = "acme/app";
export const REPO_PATH = `repos/${REPO}`;
export const ACTIONS = `${REPO_PATH}/actions`;

/**
 * @import { MockCliHandler, MockCliResult } from "../../test-support/watch-pr-harness.mjs"
 * @typedef {{ program: string, argv: readonly string[] }} RecordedCall
 * @typedef {{ code: number, stdout: string, stderr: string, sleeps: number[], calls: RecordedCall[] }} WatchResult
 */

/** @param {unknown} value @returns {MockCliResult} */
export function gitHubJson(value) {
  return { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(value)}\n` };
}

/** @param {number} code @param {string} message @returns {MockCliResult} */
export function gitHubError(code, message) {
  return {
    code: 1,
    stdout: `HTTP/2.0 ${code}\r\n\r\n${JSON.stringify({ message })}\n`,
    stderr: `gh: ${message} (HTTP ${code})`,
  };
}

/** @param {unknown} value @returns {MockCliResult} */
export function json(value) {
  return { stdout: `${JSON.stringify(value)}\n` };
}

/** @param {string | undefined} raw @returns {{ path: string, params: Record<string, string> }} */
export function parseEndpoint(raw) {
  const [path = "", search = ""] = (raw ?? "").split("?", 2);
  return { path, params: Object.fromEntries(new URLSearchParams(search)) };
}

/**
 * @param {readonly string[]} args
 * @param {(program: string, argv: readonly string[]) => MockCliResult} [invoke]
 * @returns {Promise<WatchResult>}
 */
export async function watch(args, invoke) {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-run-discover-"));
  /** @type {RecordedCall[]} */
  const calls = [];
  /** @type {MockCliHandler} */
  const cliHandler = {
    accept: () => true,
    invoke(command, argv) {
      const program = basename(command);
      if (program === "gh" && argv[0] === "auth") {
        return { code: 1 };
      }
      calls.push({ program, argv });
      assert.ok(invoke, `unexpected ${program} ${argv.join(" ")}`);
      return invoke(program, argv);
    },
  };
  const env = { ...process.env, WATCH_PR_CONFIG: join(temp.path, "watch-pr.json"), WATCH_PR_GH: "gh", GH_HOST: "" };
  const result = await runWithHarness(() => runWatchRun(["--repo", REPO, ...args], env), {
    fastClock: true,
    cliHandler,
  });
  return { ...result, calls };
}
