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
  write("starter.html", "x".repeat(49_153));
  write("line\nbreak.sh", `${"\n".repeat(600)}# no trailing newline`);
  const over = run("sh", sizeGate);
  assert.equal(over.status, 1);
  assert.match(over.stderr, /owned\.mjs: 49153 bytes \(limit 49152\), 1 lines/u);
  assert.match(over.stderr, /starter\.html: 49153 bytes \(limit 49152\)/u);
  assert.match(over.stderr, /line\nbreak\.sh: .* 601 lines \(limit 600\)/u);
});

await test("a compatibility caller cannot float or run scripts from a different commit", (context) => {
  const { run, write } = fixture(context);
  const gate = fileURLToPath(new URL("../test-support/check-workflow-pins.mjs", import.meta.url));
  const sha = "a".repeat(40);
  /** @param {string} ref @param {string} automation */
  function check(ref, automation) {
    write(
      "ci.yml",
      `permissions: { contents: read }
jobs:
  compatibility:
    uses: fitchmultz/.github/.github/workflows/pi-compatibility.yml@${ref}
    with: { automation-ref: "${automation}" }
`,
    );
    return run(process.execPath, gate, "ci.yml");
  }
  assert.equal(check(sha, sha).status, 0);
  assert.match(check("main", sha).stderr, /40-character commit SHA/u);
  assert.match(check(sha, "b".repeat(40)).stderr, /automation-ref: must match/u);
});

await test("compiler comments cannot silently opt checked files out of type checks", (context) => {
  const { root, write } = fixture(context);
  const lint = fileURLToPath(new URL("../node_modules/oxlint/bin/oxlint", import.meta.url));
  const cases = {
    "checked.mjs": "// @ts-ignore",
    "triple.js": "/// @TS-NOCHECK",
    "case.ts": "// @TS-NOCHECKK",
    "cr.ts": "/* text\r * @ts-ignore */",
    "line.ts": "/* text\u2028 * @ts-ignore */",
    "paragraph.ts": "/* text\u2029 * @ts-ignore */",
    "bom.ts": "/* text\n * \ufeff@ts-ignore */",
  };
  for (const [name, prefix] of Object.entries(cases)) {
    write(name, `${prefix}\nexport const value = 1;\n`);
  }
  write(
    "allowed.test-d.ts",
    '// @ts-expect-error: string is not a number\nexport const x: number = "// @ts-ignore";\n',
  );
  const result = spawnSync(process.execPath, [lint, "-c", ".oxlintrc.json", "--format=unix", root], {
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stdout, /allowed\.test-d\.ts:/u);
  for (const name of Object.keys(cases)) {
    assert.ok(
      result.stdout.split("\n").some((line) => line.includes(`${name}:`) && line.includes("compiler-comments")),
      result.stdout,
    );
  }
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
