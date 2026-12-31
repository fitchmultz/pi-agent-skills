import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const sizeGate = fileURLToPath(new URL("../test-support/check-size.sh", import.meta.url));
const waiverGate = fileURLToPath(new URL("../test-support/check-waivers.mjs", import.meta.url));

/** @import { TestContext } from "node:test" */

/** @param {TestContext} context */
function fixture(context) {
  const temp = mkdtempSync(join(tmpdir(), "baseline-gates-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "repository ");
  mkdirSync(root);

  /** @param {string} command @param {...string} args */
  function run(command, ...args) {
    const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
    if (result.error !== undefined) {
      throw result.error;
    }
    assert.equal(result.signal, null);
    return result;
  }

  /** @param {string} file @param {string} content */
  function write(file, content) {
    writeFileSync(join(root, file), content);
  }

  const initialized = run("git", "init", "-q");
  assert.equal(initialized.status, 0, initialized.stderr);
  return { root, run, write };
}

await test("size gate measures exact bytes and physical lines under the Git attribute policy", (context) => {
  const { run, write } = fixture(context);
  write(".gitattributes", "generated.mjs linguist-generated=yEs\nowned.mjs linguist-generated=false\n");
  write("generated.mjs", "x".repeat(49_153));
  write("owned.mjs", "é".repeat(24_576));
  assert.equal(run("sh", sizeGate).status, 0);

  write("owned.mjs", `${"é".repeat(24_576)}x`);
  write("line\nbreak.sh", `${"\n".repeat(600)}# no trailing newline`);
  const over = run("sh", sizeGate);
  assert.equal(over.status, 1);
  assert.match(over.stderr, /owned\.mjs: 49153 bytes \(limit 49152\), 1 lines/u);
  assert.match(over.stderr, /line\nbreak\.sh: .* 601 lines \(limit 600\)/u);
});

await test("waiver gate checks exact tracked workflow scope and delegated metadata before probing", (context) => {
  const { root, run, write } = fixture(context);
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  write(".github/workflows/ci.yml", "name: Test\n");
  const tracked = run("git", "add", ".github/workflows/ci.yml");
  assert.equal(tracked.status, 0, tracked.stderr);

  const waiver = {
    id: "workflow-pin",
    rule: "agent-baseline/workflow-pin",
    scope: ".github/workflows/ci.yml",
    approvedBy: "Owner",
    decidedBy: "Delegate",
    decisionRef: "decision-123",
    program: "fixture",
    approvedAt: "2026-12-30",
    reason: "Fixture",
    compensatingCheck: "Fixture",
    expiresOn: "2027-01-01",
    removalCommand: "exit 1",
  };

  /** @param {Partial<typeof waiver>} changes @param {string} [url] */
  function check(changes, url = "https://example.com/agent-baseline/v1.9.md") {
    write(
      "record.json",
      JSON.stringify({
        standards: [{ slug: "agent-baseline", version: "v1.9", url }],
        waivers: [{ ...waiver, ...changes }],
      }),
    );
    return run(process.execPath, waiverGate, "--file", "record.json", "--today", "2027-01-01", "--probe");
  }

  assert.equal(check({}).status, 0);

  const invalidScope = check({ scope: ".github/workflows", removalCommand: "exit 0" });
  assert.equal(invalidScope.status, 1);
  assert.match(invalidScope.stderr, /requires an exact/u);
  assert.doesNotMatch(invalidScope.stderr, /removalCommand exited 0/u);

  assert.match(check({ scope: ".github/workflows/untracked.yml" }).stderr, /not a Git-tracked workflow file/u);
  assert.match(check({ decisionRef: "" }).stderr, /decisionRef: must be a non-empty string/u);
  assert.match(check({}, "https:example.com").stderr, /must be a valid https:/u);
  assert.match(check({ expiresOn: "2026-12-31" }).stderr, /expired on 2026-12-31/u);
  assert.match(check({ removalCommand: "exit 0" }).stderr, /stale: removalCommand exited 0/u);
  assert.match(check({ removalCommand: "exit 2" }).stderr, /broken removalCommand exited 2/u);
  assert.match(check({ removalCommand: "kill -TERM $$" }).stderr, /broken removalCommand was terminated by SIGTERM/u);
});
