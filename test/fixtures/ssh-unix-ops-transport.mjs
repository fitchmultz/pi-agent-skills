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
 */

/**
 * @param {import("node:test").TestContext} t
 * @param {SshFixtureOptions} [options]
 */
export function createSshFixture(t, options = {}) {
  const transport = mkdtempDisposableSync(join(tmpdir(), "ssh-unix-ops-transport-"));
  t.after(() => transport.remove());
  const workdirHandle = mkdtempDisposableSync(join(tmpdir(), "ssh-unix-ops-work-"));
  t.after(() => workdirHandle.remove());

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
   * @param {{ input?: string | Buffer }} [runOptions]
   */
  function runHelper(args, runOptions = {}) {
    return spawnSync("python3", [helperScript, ...args], {
      env,
      encoding: "utf8",
      timeout: 10_000,
      ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
    });
  }

  return {
    transportDir: transport.path,
    workdir: workdirHandle.path,
    env,
    runHelper,
  };
}
