import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

export const installer = fileURLToPath(new URL("../../scripts/install-roam-skills.mjs", import.meta.url));
export const marker = ".pi-agent-skills-managed.json";
export const manifest = ".pi-agent-skills-manifest.json";
export const linkType = process.platform === "win32" ? "junction" : "dir";

/**
 * @param {import("node:test").TestContext} t
 * @returns {{source: string, target: string}}
 */
export function fixture(t) {
  const workspace = mkdtempDisposableSync(join(tmpdir(), "roam-skills-"));
  t.after(() => workspace.remove());
  const source = join(workspace.path, "source");
  mkdirSync(source);
  return { source, target: join(workspace.path, "target") };
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} [body]
 * @returns {string}
 */
export function skill(dir, name, body = "bundled") {
  const path = join(dir, name, "SKILL.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: ${name}\ndescription: Example\n---\n${body}`);
  return path;
}

/**
 * @param {string[]} args
 * @returns {string}
 */
export function cli(...args) {
  return execFileSync(process.execPath, [installer, ...args], { encoding: "utf8" });
}

/**
 * @param {string[]} args
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
export function runCli(...args) {
  return spawnSync(process.execPath, [installer, ...args], { encoding: "utf8" });
}

/**
 * @param {string[]} args
 * @returns {Record<string, unknown>}
 */
export function json(...args) {
  const result = parseJson(cli(...args, "--json"));
  assert.ok(isRecord(result));
  return result;
}
