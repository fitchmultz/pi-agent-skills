import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const collector = join(repoRoot, "skills/code-smells/scripts/collect.py");
const structure = join(repoRoot, "skills/code-smells/scripts/structure.mjs");
const tools = process.env["CODE_SMELLS_TOOLS_DIR"] ?? repoRoot;

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
export function record(value) {
  assert.ok(isRecord(value), "Expected an evidence object");
  return value;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
export function rows(value) {
  assert.ok(Array.isArray(value), "Expected an evidence array");
  return value.map(record);
}

/**
 * @param {string} filename
 * @returns {Record<string, unknown>}
 */
export function readEvidence(filename) {
  return record(parseJson(readFileSync(filename, "utf8")));
}

/**
 * @param {import("node:test").TestContext} t
 * @param {Record<string, string | Uint8Array>} [sources]
 */
export function fixture(t, sources = {}) {
  const workspace = mkdtempDisposableSync(join(realpathSync(tmpdir()), "code-smells-"));
  t.after(() => workspace.remove());
  const directory = workspace.path;
  const root = join(directory, "source");
  const inventory = join(directory, "inventory.json");
  const reportDir = join(directory, "structure");
  mkdirSync(root);

  /** @type {Map<string, string | Uint8Array>} */
  const written = new Map();

  /** @param {string} name @param {string | Uint8Array} content */
  function write(name, content) {
    const filename = join(root, name);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
    written.set(name, content);
    return filename;
  }

  for (const [name, content] of Object.entries(sources)) {
    write(name, content);
  }

  /**
   * @param {Record<string, { path?: string, status?: string, encoding?: string }>} [overrides]
   * @param {boolean} [inventoryComplete]
   */
  function writeInventory(overrides = {}, inventoryComplete = true) {
    const files = [...written.entries()].map(([name, content]) => ({
      path: overrides[name]?.path ?? name,
      sha256: createHash("sha256").update(content).digest("hex"),
      status: overrides[name]?.status ?? "analyzed",
      encoding: overrides[name]?.encoding ?? "utf-8",
    }));
    writeFileSync(
      inventory,
      JSON.stringify({ root, scopes: ["."], files, coverage: { inventory_complete: inventoryComplete } }),
    );
    return files;
  }

  /** @param {...string} args */
  function git(...args) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }

  /** @param {string[]} [args] @param {string} [output] @param {string} [cwd] */
  function runCollect(args = [], output = inventory, cwd = root) {
    const result = spawnSync("uv", ["run", "--script", collector, ...args, "--output", output], {
      cwd,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    return result;
  }

  /** @param {string[]} [args] @param {string} [output] @param {string} [cwd] */
  function collect(args = [], output = inventory, cwd = root) {
    const result = runCollect(args, output, cwd);
    assert.equal(result.status, 0, result.stderr);
    return readEvidence(output);
  }

  /** @param {string[]} [args] @param {string} [output] @param {string} [toolsDir] */
  function runStructure(args = [], output = reportDir, toolsDir = tools) {
    const result = spawnSync(
      process.execPath,
      [structure, "--inventory", inventory, "--output", output, "--tools-dir", toolsDir, ...args],
      { cwd: root, encoding: "utf8" },
    );
    assert.ifError(result.error);
    return result;
  }

  /** @param {0 | 2} status @param {string[]} [args] */
  function analyze(status, args = []) {
    const result = runStructure(args);
    assert.equal(result.status, status, result.stderr);
    return readEvidence(join(reportDir, "structure.json"));
  }

  return {
    directory,
    root,
    inventory,
    reportDir,
    write,
    writeInventory,
    git,
    runCollect,
    collect,
    runStructure,
    analyze,
  };
}

export { collector };
