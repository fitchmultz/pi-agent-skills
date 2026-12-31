import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

export const scripts = fileURLToPath(new URL("../../skills/dogfood/scripts/", import.meta.url));
export const vfr = join(scripts, "vfr.py");
const pythonCommand = process.env["PYTHON"] ?? (process.platform === "win32" ? "python" : "python3");
const probe = spawnSync(pythonCommand, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
export const python = probe.stdout.trim();

/** @param {string} source */
export function jsonObject(source) {
  const value = parseJson(source);
  assert.ok(isRecord(value));
  return value;
}

/** @param {readonly string[]} args @param {import("node:child_process").SpawnSyncOptionsWithStringEncoding} [options] */
export function runVfr(args, options = { encoding: "utf8" }) {
  return spawnSync(python, ["-B", vfr, ...args], options);
}

/** @param {import("node:test").TestContext} t */
export function workspace(t) {
  const dir = mkdtempDisposableSync(join(realpathSync(tmpdir()), "dogfood-test-"));
  t.after(() => dir.remove());
  return dir.path;
}
