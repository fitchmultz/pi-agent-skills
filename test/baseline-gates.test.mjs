import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const sizeGate = join(repo, "test-support/check-size.sh");
const workflowGate = join(repo, "test-support/check-workflow-pins.mjs");
const waiverGate = join(repo, "test-support/check-waivers.mjs");

/** @param {string} cwd @param {string} command @param {...string} args */
function run(cwd, command, ...args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.error !== undefined) {
    throw result.error;
  }
  assert.equal(result.signal, null, result.stderr);
  return result;
}

await test("the size gate accepts exact limits and rejects one extra byte or physical line", async (t) => {
  for (const over of [false, true]) {
    await t.test(over ? "over limit" : "at limit", () => {
      using dir = mkdtempDisposableSync(join(tmpdir(), "size gate "));
      const { path } = dir;
      execFileSync("git", ["init", "-q"], { cwd: path });
      writeFileSync(
        join(path, ".gitattributes"),
        "generated.mjs linguist-generated=yEs\nowned.mjs linguist-generated=false\n",
      );
      writeFileSync(join(path, "generated.mjs"), "x".repeat(49_153));
      writeFileSync(join(path, "owned.mjs"), `${"é".repeat(24_576)}${over ? "x" : ""}`);
      writeFileSync(join(path, "starter.html"), "x".repeat(over ? 49_153 : 49_152));
      writeFileSync(join(path, "line\nbreak.sh"), `${"\n".repeat(600)}${over ? "# no trailing newline" : ""}`);
      const result = run(path, "sh", sizeGate);
      assert.equal(result.status, over ? 1 : 0, result.stderr);
      if (over) {
        assert.match(result.stderr, /owned\.mjs: 49153 bytes \(limit 49152\)/u);
        assert.match(result.stderr, /starter\.html: 49153 bytes \(limit 49152\)/u);
        assert.match(result.stderr, /line\nbreak\.sh: .* 601 lines \(limit 600\)/u);
      }
    });
  }
});

await test("a compatibility caller must pin the workflow and its automation to the same commit", async (t) => {
  const sha = "a".repeat(40);
  for (const { name, ref, automation, diagnostic } of [
    { name: "matching pins", ref: sha, automation: sha },
    { name: "floating workflow ref", ref: "main", automation: sha, diagnostic: /40-character commit SHA/u },
    {
      name: "different automation commit",
      ref: sha,
      automation: "b".repeat(40),
      diagnostic: /automation-ref: must match/u,
    },
  ]) {
    await t.test(name, () => {
      using dir = mkdtempDisposableSync(join(tmpdir(), "workflow-pins-"));
      writeFileSync(
        join(dir.path, "ci.yml"),
        `name: Compatibility
on: pull_request
permissions: { contents: read }
jobs:
  compatibility:
    uses: fitchmultz/.github/.github/workflows/pi-compatibility.yml@${ref}
    with: { automation-ref: "${automation}" }
`,
      );
      const result = run(dir.path, process.execPath, workflowGate, "ci.yml");
      assert.equal(result.status, diagnostic === undefined ? 0 : 1, result.stderr);
      if (diagnostic !== undefined) {
        assert.match(result.stderr, diagnostic);
      }
    });
  }
});

await test("lint rejects compiler directives that bypass checks and accepts type-test expectations", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "compiler-comments-"));
  const lint = join(repo, "node_modules/oxlint/bin/oxlint");
  const cases = {
    "checked.mjs": "// @ts-ignore",
    "triple.js": "/// @TS-NOCHECK",
    "case.ts": "// @TS-NOCHECKK",
    "cr.ts": "/* text\r * @ts-ignore */",
    "line.ts": "/* text\u2028 * @ts-ignore */",
    "paragraph.ts": "/* text\u2029 * @ts-ignore */",
    "bom.ts": "/* text\n * \ufeff@ts-ignore */",
  };
  for (const [name, comment] of Object.entries(cases)) {
    writeFileSync(join(dir.path, name), `${comment}\nexport const value = 1;\n`);
  }
  writeFileSync(
    join(dir.path, "allowed.test-d.ts"),
    '// @ts-expect-error: string is not a number\nexport const x: number = "// @ts-ignore";\n',
  );
  const result = run(repo, process.execPath, lint, "-c", ".oxlintrc.json", "--format=unix", dir.path);
  assert.equal(result.status, 1, result.stderr);
  const rejected = new Set([...result.stdout.matchAll(/[/\\]([^/\\\n]+):\d+:\d+:/gu)].map((match) => match[1]));
  assert.deepEqual(rejected, new Set(Object.keys(cases)), result.stdout);
});

await test("workflow waivers validate scope and decision metadata before running removal probes", async (t) => {
  const scope = ".github/workflows/ci.yml";
  const untracked = ".github/workflows/untracked.yml";
  const active = {
    id: "workflow-pin",
    rule: "agent-baseline/workflow-pin",
    scope,
    approvedBy: "Owner",
    decidedBy: "Delegate",
    decisionRef: "decision-123",
    program: "fixture",
    approvedAt: "2026-12-30",
    reason: "Fixture",
    compensatingCheck: "Fixture",
    expiresOn: "2027-01-01",
    removalCommand: "touch probe-ran; exit 1",
  };
  for (const { name, waivers, diagnostics, ran, url = "https://example.com/agent-baseline/v1.9.md" } of [
    { name: "active on expiration date", waivers: [active], ran: true, diagnostics: [] },
    {
      name: "invalid records prevent even otherwise valid probes",
      waivers: [
        active,
        { ...active, id: "directory", scope: ".github/workflows" },
        { ...active, id: "untracked", scope: untracked },
        { ...active, id: "delegated", decisionRef: undefined },
        { ...active, id: "expired", expiresOn: "2026-12-31" },
      ],
      url: "https:example.com",
      ran: false,
      diagnostics: [
        /requires an exact/u,
        /not a Git-tracked workflow/u,
        /decisionRef: required/u,
        /must be a valid https:/u,
        /expired on 2026-12-31/u,
      ],
    },
    {
      name: "stale and broken probes fail the gate",
      waivers: [
        { ...active, id: "stale", removalCommand: "touch probe-ran" },
        { ...active, id: "failed", removalCommand: "exit 2" },
        { ...active, id: "terminated", removalCommand: "kill -TERM $$" },
      ],
      ran: true,
      diagnostics: [
        /stale: removalCommand exited 0/u,
        /broken removalCommand exited 2/u,
        /broken removalCommand was terminated by SIGTERM/u,
      ],
    },
  ]) {
    await t.test(name, () => {
      using dir = mkdtempDisposableSync(join(tmpdir(), "workflow-waiver-"));
      const { path } = dir;
      execFileSync("git", ["init", "-q"], { cwd: path });
      mkdirSync(join(path, ".github/workflows"), { recursive: true });
      for (const file of [scope, untracked]) {
        writeFileSync(join(path, file), "name: Test\n");
      }
      execFileSync("git", ["add", scope], { cwd: path });
      writeFileSync(
        join(path, "record.json"),
        JSON.stringify({
          standards: [{ slug: "agent-baseline", version: "v1.9", url }],
          waivers,
        }),
      );
      const result = run(
        path,
        process.execPath,
        waiverGate,
        "--file",
        "record.json",
        "--today",
        "2027-01-01",
        "--probe",
      );
      assert.equal(result.status, diagnostics.length === 0 ? 0 : 1, result.stderr);
      for (const diagnostic of diagnostics) {
        assert.match(result.stderr, diagnostic);
      }
      assert.equal(existsSync(join(path, "probe-ran")), ran, result.stderr);
    });
  }
});
