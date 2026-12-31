import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const script = path.resolve(import.meta.dirname, "../test-support/audit_pep723_locks.py");
const python = execFileSync("uv", ["python", "find", ">=3.12"], { encoding: "utf8" }).trim();

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "script audit "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd });
  writeFileSync(
    path.join(cwd, "uv"),
    `#!/bin/sh
set -eu
case "$1" in
  export)
    [ "$2" = --locked ] && [ "$6" = --output-file ] || exit 3
    printf '%s\\n' "$LOCK" > "$7" ;;
  tool)
    [ "$6" = --strict ] && [ "$7" = --locked ] || exit 3
    printf '%s\\n' "$REPORT"
    exit "$STATUS" ;;
  *) exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  /** @param {string[]} args @param {Record<string, string>} env */
  function run(args, env) {
    return spawnSync(python, [script, ...args], {
      cwd,
      env: { ...process.env, PATH: `${cwd}${path.delimiter}${process.env["PATH"] ?? ""}`, ...env },
      encoding: "utf8",
    });
  }
  return { cwd, run };
}

await test("the Pillow waiver only recognizes the one unfixed finding on its locked version", (t) => {
  const { run } = fixture(t);
  const blocker = { id: "CVE-2026-137940", aliases: [], fix_versions: [] };
  const unrelated = { ...blocker, id: "CVE-2026-0000" };
  /** @param {unknown[]} vulns @param {number} status @param {string} [version] */
  function probe(vulns, status, version = "13.0.0") {
    const result = run(["--probe-pillow"], {
      LOCK: `[[packages]]\nname = "pillow"\nversion = "${version}"`,
      REPORT: JSON.stringify({ dependencies: [{ name: "pillow", version, vulns }] }),
      STATUS: String(status),
    });
    assert.equal(result.signal, null);
    return result.status;
  }
  assert.equal(probe([], 0), 0);
  assert.equal(probe([blocker], 1), 42);
  assert.equal(probe([{ ...blocker, id: "GHSA-rr9w-vmjp-9cg9", aliases: [blocker.id] }], 1), 42);
  assert.equal(probe([blocker.id], 1), 2);
  assert.equal(probe([unrelated], 1), 2);
  assert.equal(probe([blocker, unrelated], 1), 2);
  assert.equal(probe([blocker], 1, "13.0.1"), 2);
  assert.equal(probe([{ ...blocker, fix_versions: ["13.0.1"] }], 1), 2);
  assert.equal(probe([], 1), 2);
});

await test("accepting the active Pillow finding requires the matching lock waiver", (t) => {
  const { cwd, run } = fixture(t);
  const lock = "skills/dogfood/scripts/analyze-video.py.lock";
  mkdirSync(path.join(cwd, path.dirname(lock)), { recursive: true });
  writeFileSync(path.join(cwd, lock), "");
  mkdirSync(path.join(cwd, ".fitchhub"));
  const waiver = {
    id: "pip-audit-pillow-cve-2026-137940",
    rule: "python/5.2-pip-audit-clean",
    scope: lock,
    decisionRef: "V19-PAS-12",
  };
  const pillow = { name: "pillow", version: "13.0.0", vulns: [{ id: "CVE-2026-137940", fix_versions: [] }] };
  /** @param {unknown[]} waivers */
  function audit(waivers) {
    writeFileSync(path.join(cwd, ".fitchhub/standards-record.json"), JSON.stringify({ waivers }));
    return run([], {
      LOCK: '[[packages]]\nname = "pillow"\nversion = "13.0.0"',
      REPORT: JSON.stringify({ dependencies: [pillow] }),
      STATUS: "1",
    });
  }
  assert.equal(audit([waiver]).status, 0);
  assert.equal(audit([]).status, 2);
  for (const key of Object.keys(waiver)) {
    assert.equal(audit([{ ...waiver, [key]: "other" }]).status, 2, key);
  }
});

await test("the lock audit discovers nested paths and only skips verified empty exports", (t) => {
  const { cwd, run } = fixture(t);
  mkdirSync(path.join(cwd, "sub dir"));
  writeFileSync(path.join(cwd, "sub dir/script name.py.lock"), "");
  const empty = run([], { LOCK: "packages = []" });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stderr, /sub dir\/script name\.py: packages = \[\]/u);
  execFileSync("git", ["add", "sub dir"], { cwd });
  for (const LOCK of ["broken", "other = []", "packages = 1"]) {
    assert.equal(run(["--offline"], { LOCK }).status, 2);
  }
  const populated = { LOCK: 'packages = [{ name = "demo", version = "1" }]', REPORT: "" };
  assert.equal(run([], { ...populated, STATUS: "0" }).status, 0);
  assert.equal(run([], { ...populated, STATUS: "1" }).status, 2);
});
