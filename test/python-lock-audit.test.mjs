import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const audit = path.resolve(import.meta.dirname, "../test-support/audit_pep723_locks.py");
const uv = execFileSync("sh", ["-c", "command -v uv"], { encoding: "utf8" }).trim();
const uvEnv = { ...process.env, UV_OFFLINE: "1", UV_NO_CACHE: "1", UV_NO_PYTHON_DOWNLOADS: "1" };
const python = execFileSync(uv, ["python", "find", ">=3.12"], { env: uvEnv, encoding: "utf8" }).trim();
const video = "skills/dogfood/scripts/analyze-video.py";
const advisory = { id: "CVE-2026-137940", aliases: [], fix_versions: [] };
const pillowVersion = "13.0.0";

/** @param {string} cwd @param {string} file @param {{ version?: string; stale?: boolean }} [options] */
function writeLock(cwd, file, { version, stale = false } = {}) {
  const script = path.join(cwd, file);
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(
    script,
    `# /// script\n# requires-python = "${stale ? ">=3.12.1" : ">=3.12"}"\n# dependencies = ${JSON.stringify(version === undefined ? [] : [`pillow==${version}`])}\n# ///\n`,
  );
  const packages =
    version === undefined
      ? ""
      : `
[manifest]
requirements = [{ name = "pillow", specifier = "==${version}" }]

[[package]]
name = "pillow"
version = "${version}"
source = { registry = "https://pypi.org/simple" }
`;
  writeFileSync(`${script}.lock`, `version = 1\nrevision = 5\nrequires-python = ">=3.12"\n${packages}`);
}

/**
 * Exercise the real offline UV export. Stub only the network-facing audit result.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ status?: number; report?: unknown }} [auditResult]
 */
function run(cwd, args, { status, report } = {}) {
  writeFileSync(
    path.join(cwd, "uv"),
    `#!/bin/sh
set -eu
case "$1" in
  export) exec "$REAL_UV" "$@" ;;
  tool)
    strict= locked= last=
    for arg do
      case "$arg" in
        --strict) strict=1 ;;
        --locked) locked=1 ;;
      esac
      last=$arg
    done
    [ "$strict$locked" = 11 ] && [ -s "$last/pylock.toml" ] || exit 3
    touch audit-ran
    printf '%s\\n' "$PIP_AUDIT_REPORT"
    exit "$PIP_AUDIT_STATUS" ;;
  *) exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync(python, [audit, ...args], {
    cwd,
    env: {
      ...uvEnv,
      PATH: `${cwd}${path.delimiter}${process.env["PATH"] ?? ""}`,
      REAL_UV: uv,
      PIP_AUDIT_REPORT: JSON.stringify(report ?? {}),
      PIP_AUDIT_STATUS: String(status ?? 3),
    },
    encoding: "utf8",
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  assert.equal(result.signal, null, result.stderr);
  return result;
}

await test("the Pillow probe distinguishes a clean audit, the active advisory, and failures", async (t) => {
  const unrelated = { ...advisory, id: "PYSEC-2026-123" };
  for (const { name, status, vulns, version = pillowVersion, expected } of [
    { name: "clean audit lifts the waiver", status: 0, vulns: [], expected: 0 },
    { name: "only the known unfixed CVE", status: 1, vulns: [advisory], expected: 42 },
    {
      name: "the same advisory under a GHSA alias",
      status: 1,
      vulns: [{ ...advisory, id: "GHSA-rr9w-vmjp-9cg9", aliases: [advisory.id] }],
      expected: 42,
    },
    { name: "a different advisory", status: 1, vulns: [unrelated], expected: 2 },
    { name: "an additional advisory", status: 1, vulns: [advisory, unrelated], expected: 2 },
    { name: "an upgraded locked version", status: 1, vulns: [advisory], version: "13.0.1", expected: 2 },
    { name: "a fix becomes available", status: 1, vulns: [{ ...advisory, fix_versions: ["13.0.1"] }], expected: 2 },
    { name: "audit fails without findings", status: 1, vulns: [], expected: 2 },
  ]) {
    await t.test(name, () => {
      using dir = mkdtempDisposableSync(path.join(tmpdir(), "pillow-probe-"));
      writeLock(dir.path, video, { version });
      const report = { dependencies: [{ name: "pillow", version, vulns }] };
      const result = run(dir.path, ["--probe-pillow"], { status, report });
      assert.equal(result.status, expected, result.stderr);
      if (expected === 2) {
        assert.match(result.stderr, /unexpected audit findings or tool failure/u);
      }
    });
  }
});

await test("the active finding is accepted only with an exact waiver entry", async (t) => {
  const waiver = {
    id: "pip-audit-pillow-cve-2026-137940",
    rule: "python/5.2-pip-audit-clean",
    scope: `${video}.lock`,
    decisionRef: "V19-PAS-12",
  };
  const nearMatches = [
    { ...waiver, id: "older-pillow-finding" },
    { ...waiver, rule: "python/unrelated-rule" },
    { ...waiver, scope: "another.py.lock" },
    { ...waiver, decisionRef: "older-decision" },
  ];
  for (const exactWaiver of [true, false]) {
    await t.test(exactWaiver ? "exact entry among other waivers" : "only near matches", () => {
      using dir = mkdtempDisposableSync(path.join(tmpdir(), "pillow-waiver-"));
      const cwd = dir.path;
      execFileSync("git", ["init", "-q"], { cwd });
      writeLock(cwd, video, { version: pillowVersion });
      mkdirSync(path.join(cwd, ".fitchhub"));
      writeFileSync(
        path.join(cwd, ".fitchhub/standards-record.json"),
        JSON.stringify({ waivers: exactWaiver ? [...nearMatches, waiver] : nearMatches }),
      );
      const report = { dependencies: [{ name: "pillow", version: pillowVersion, vulns: [advisory] }] };
      const result = run(cwd, [], { status: 1, report });
      assert.equal(result.status, exactWaiver ? 0 : 2, result.stderr);
      assert.match(result.stderr, exactWaiver ? /covered by V19-PAS-12/u : /has no matching waiver/u);
    });
  }
});

await test("lock discovery handles nested paths and audits only populated, current locks", async (t) => {
  const file = "sub dir/script name.py";
  for (const { name, lock, auditResult, expected, diagnostic } of [
    { name: "untracked dependency-free script", expected: 0, diagnostic: /sub dir\/script name\.py: packages = \[\]/u },
    {
      name: "tracked stale lock fails offline",
      lock: { stale: true },
      expected: 2,
      diagnostic: /needs to be updated/u,
    },
    {
      name: "populated lock with a clean audit",
      lock: { version: pillowVersion },
      auditResult: { status: 0 },
      expected: 0,
    },
    { name: "an unwaived audit finding", lock: { version: pillowVersion }, auditResult: { status: 1 }, expected: 2 },
  ]) {
    await t.test(name, () => {
      using dir = mkdtempDisposableSync(path.join(tmpdir(), "lock audit "));
      const cwd = dir.path;
      execFileSync("git", ["init", "-q"], { cwd });
      writeLock(cwd, file, lock);
      if (lock?.stale === true) {
        execFileSync("git", ["add", `${file}.lock`], { cwd });
      }
      const result = run(cwd, lock?.stale === true ? ["--offline"] : [], auditResult);
      assert.equal(result.status, expected, result.stderr);
      assert.equal(existsSync(path.join(cwd, "audit-ran")), auditResult !== undefined);
      if (diagnostic !== undefined) {
        assert.match(result.stderr, diagnostic);
      }
    });
  }
});
