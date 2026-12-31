import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findChrome } from "../../skills/diagram-creation/scripts/html_setup.mjs";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
export const DIAGRAM_SKILL_DIR = path.join(REPO_ROOT, "skills/diagram-creation");
export const RENDER_D2_SCRIPT = path.join(DIAGRAM_SKILL_DIR, "scripts/render_diagram.sh");
export const RENDER_SVG_SCRIPT = path.join(DIAGRAM_SKILL_DIR, "scripts/render_svg.sh");
export const RENDER_HTML_SCRIPT = path.join(DIAGRAM_SKILL_DIR, "scripts/render_html.mjs");
export const VERIFY_PNG_SCRIPT = path.join(DIAGRAM_SKILL_DIR, "scripts/verify_png.mjs");
export const FILE_OPS_SCRIPT = path.join(DIAGRAM_SKILL_DIR, "scripts/file_ops.mjs");
export const HTML_STARTER = path.join(DIAGRAM_SKILL_DIR, "assets/html-starter.html");
export const SVG_STARTER = path.join(DIAGRAM_SKILL_DIR, "assets/modern-svg-starter.svg");
export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const HAS_POSIX_SHELL = process.platform !== "win32";

/**
 * @typedef {{ status: number, signal: NodeJS.Signals | null, stdout: string, stderr: string }} ScriptAsyncResult
 * @typedef {{ cwd?: string | undefined, env?: NodeJS.ProcessEnv | undefined }} ScriptRunOptions
 */

/**
 * @param {string} command
 * @returns {boolean}
 */
export function hasCommand(command) {
  return HAS_POSIX_SHELL && spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
}

/**
 * @param {string} prefix
 * @returns {import("node:fs").DisposableTempDir}
 */
export function createTempWorkspace(prefix) {
  return mkdtempDisposableSync(path.join(os.tmpdir(), prefix));
}

/**
 * @param {string} binDir
 * @returns {string}
 */
export function prependPath(binDir) {
  const searchPath = process.env["PATH"] ?? "";
  return searchPath === "" ? binDir : `${binDir}:${searchPath}`;
}

/**
 * Fast valid SVG/PNG shims for CLI, allocation, signal, locking, and rollback tests.
 * Real D2 and rsvg-convert pipelines are exercised in the live render tests.
 * @param {string} binDir
 * @returns {void}
 */
export function installFastRenderTools(binDir) {
  const pngFile = path.join(binDir, "tiny.png");
  writeFileSync(pngFile, Buffer.from(TINY_PNG_BASE64, "base64"));
  writeFileSync(
    path.join(binDir, "d2"),
    `#!/bin/sh
case "$1" in
  --version) printf '0.9.0\\n'; exit 0 ;;
esac
for last do :; done
printf '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>\\n' >"$last"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(binDir, "rsvg-convert"),
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    cp ${JSON.stringify(pngFile)} "$2"
    exit 0
  fi
  shift
done
exit 1
`,
    { mode: 0o755 },
  );
}

/**
 * @param {string} script
 * @param {readonly string[]} args
 * @param {ScriptRunOptions} [options]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
export function runScript(script, args, options = {}) {
  return spawnSync(script, args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    encoding: "utf8",
    env: { ...process.env, BASH_ENV: "/dev/null", ...options.env },
  });
}

/**
 * @param {string} script
 * @param {readonly string[]} args
 * @param {ScriptRunOptions} [options]
 * @returns {Promise<ScriptAsyncResult>}
 */
export function runScriptAsync(script, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      script,
      args,
      {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        encoding: "utf8",
        env: { ...process.env, BASH_ENV: "/dev/null", ...options.env },
      },
      (/** @type {(Error & import("node:child_process").ExecException) | null} */ error, stdout, stderr) => {
        if (error && typeof error.code !== "number" && typeof error.signal !== "string") {
          reject(error);
          return;
        }
        let status = 0;
        if (error) {
          status = typeof error.code === "number" ? error.code : 1;
        }
        resolve({
          status,
          signal: typeof error?.signal === "string" ? error.signal : null,
          stdout,
          stderr,
        });
      },
    );
  });
}

/**
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
export function runHtml(args, env) {
  return spawnSync(process.execPath, [RENDER_HTML_SCRIPT, ...args], {
    encoding: "utf8",
    env: env === undefined ? process.env : { ...process.env, ...env },
  });
}

/**
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
export function renderHtmlOk(args, env) {
  const result = runHtml(args, env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result;
}

/** @returns {{ skip: false | string }} */
export function htmlBrowserSkip() {
  const chrome = findChrome();
  if (process.env["CI"] !== undefined && process.env["CI"].length > 0) {
    assert.ok(
      chrome !== undefined && chrome.length > 0,
      "CI requires Chrome or Chromium. Set DIAGRAM_CHROME to its executable.",
    );
  }
  return { skip: chrome !== undefined && chrome.length > 0 ? false : "No Chromium browser installed" };
}
