// Local transport substitute for offline ssh-unix-ops tests.
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const skillDir = fileURLToPath(new URL("../../skills/ssh-unix-ops/", import.meta.url));
export const helperScript = join(skillDir, "scripts/ssh-unix-ops.py");
export const unix = { skip: process.platform === "win32" };

const defaultSshScript = `#!/bin/sh
set -eu
test "$#" -eq 5
test "$1" = "-o"
test "$2" = "BatchMode=yes"
test "$3" = "--"
test "$4" = "fixture.invalid"
exec /bin/sh -c "$5"
`;

/**
 * @typedef {{
 *   sshScript?: string,
 *   tarScript?: string,
 *   loginBanner?: boolean,
 * }} SshFixtureOptions
 * @typedef {{
 *   transportDir: string,
 *   workdir: string,
 *   env: Record<string, string | undefined>,
 *   runHelper: (args: readonly string[], options?: { input?: string | Buffer, timeout?: number }) => import("node:child_process").SpawnSyncReturns<string>,
 *   runBash: (scriptPath: string, args?: readonly string[], options?: { timeout?: number }) => import("node:child_process").SpawnSyncReturns<string>,
 * }} SshFixture
 */

/**
 * @param {import("node:test").TestContext} t
 * @param {SshFixtureOptions} [options]
 * @returns {SshFixture}
 */
export function createSshFixture(t, options = {}) {
  const transport = mkdtempDisposableSync(join(tmpdir(), "ssh-unix-ops-transport-"));
  const workdirHandle = mkdtempDisposableSync(join(tmpdir(), "ssh-unix-ops-self-test-bundle-"));
  t.after(() => {
    workdirHandle.remove();
    transport.remove();
  });

  writeFileSync(join(transport.path, "ssh"), options.sshScript ?? defaultSshScript, { mode: 0o755 });
  if (options.tarScript !== undefined) {
    writeFileSync(join(transport.path, "tar"), options.tarScript, { mode: 0o755 });
  }
  if (options.loginBanner === true) {
    writeFileSync(join(transport.path, ".bash_profile"), "printf 'LOGIN_BANNER\\n'\n");
  }

  /** @type {Record<string, string | undefined>} */
  const env = {
    ...process.env,
    PATH: `${transport.path}:${process.env["PATH"] ?? ""}`,
    HOME: transport.path,
    PYTHONIOENCODING: "utf-8",
  };

  /**
   * @param {readonly string[]} args
   * @param {{ input?: string | Buffer, timeout?: number }} [runOptions]
   */
  function runHelper(args, runOptions = {}) {
    return spawnSync("python3", [helperScript, ...args], {
      env,
      encoding: "utf8",
      timeout: runOptions.timeout ?? 15_000,
      ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
    });
  }

  /**
   * @param {string} scriptPath
   * @param {readonly string[]} [args]
   * @param {{ timeout?: number }} [runOptions]
   */
  function runBash(scriptPath, args = [], runOptions = {}) {
    return spawnSync("bash", [scriptPath, ...args], {
      env,
      encoding: "utf8",
      timeout: runOptions.timeout ?? 90_000,
    });
  }

  return {
    transportDir: transport.path,
    workdir: workdirHandle.path,
    env,
    runHelper,
    runBash,
  };
}
