import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "skills", "pi-development", "scripts", "resolve_pi.py");
const overridePackage = realpathSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent"));
const systemPath = ["/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter);
const skill = readFileSync(path.join(root, "skills", "pi-development", "SKILL.md"), "utf8");
const officialMatch = /^  last-verified-pi: "(.+)"$/m.exec(skill);
const forkMatch = /^  fork-source: "(.+)"$/m.exec(skill);
assert.ok(
  officialMatch?.[1] !== undefined && forkMatch?.[1] !== undefined,
  "skills/pi-development/SKILL.md must declare stamp metadata",
);
const stamp = {
  official: officialMatch[1],
  fork: forkMatch[1],
};

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} stdout
 */
function parseResolveOutput(stdout) {
  /** @type {unknown} */
  const parsed = JSON.parse(stdout);
  assert.ok(isRecord(parsed), "resolve_pi.py must print a JSON object");
  assert.ok(typeof parsed.packageResolution === "string");
  assert.ok(typeof parsed.launcherResolution === "string");
  assert.ok(typeof parsed.packageRoot === "string");
  assert.ok(parsed.piBin === null || typeof parsed.piBin === "string");
  assert.ok(parsed.piExecutable === null || typeof parsed.piExecutable === "string");
  assert.ok(typeof parsed.packageVersion === "string");
  assert.ok(typeof parsed.stampPiVersion === "string");
  assert.ok(typeof parsed.stampForkCommit === "string");
  assert.ok(parsed.forkCommit === null || typeof parsed.forkCommit === "string");
  assert.ok(typeof parsed.stampMatch === "boolean");
  assert.ok(parsed.changelog === null || typeof parsed.changelog === "string");
  assert.ok(typeof parsed.stampNote === "string");
  return {
    packageResolution: parsed.packageResolution,
    launcherResolution: parsed.launcherResolution,
    packageRoot: parsed.packageRoot,
    piBin: parsed.piBin,
    piExecutable: parsed.piExecutable,
    packageVersion: parsed.packageVersion,
    stampPiVersion: parsed.stampPiVersion,
    stampForkCommit: parsed.stampForkCommit,
    forkCommit: parsed.forkCommit,
    stampMatch: parsed.stampMatch,
    changelog: parsed.changelog,
    stampNote: parsed.stampNote,
  };
}

/**
 * @param {readonly string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {string} pathValue
 */
function resolvePi(args, env, pathValue) {
  const python =
    process.env.PYTHON ??
    process.env.PATH?.split(path.delimiter)
      .map((directory) => path.join(directory, process.platform === "win32" ? "python.exe" : "python3"))
      .find((candidate) => existsSync(candidate));
  assert.ok(python !== undefined && python.length > 0, "python3 is required for resolve_pi.py tests");
  const fullEnv = { ...process.env, ...env, PATH: pathValue };
  return spawnSync(python, [script, "--json", ...args], { encoding: "utf8", env: fullEnv });
}

await test("resolver honors PI_PACKAGE_DIR without pi on PATH", () => {
  const result = resolvePi([], { PI_PACKAGE_DIR: overridePackage }, systemPath);
  assert.equal(result.status, 0, result.stderr);
  const output = parseResolveOutput(result.stdout);
  assert.equal(output.packageResolution, "PI_PACKAGE_DIR");
  assert.equal(output.launcherResolution, "skipped-PI_PACKAGE_DIR");
  assert.equal(output.packageRoot, overridePackage);
  assert.equal(output.piBin, null);
  assert.equal(output.piExecutable, null);
  assert.equal(typeof output.packageVersion, "string");
  assert.equal(output.stampPiVersion, stamp.official);
  assert.equal(output.stampForkCommit, stamp.fork);
  assert.equal(output.forkCommit, null, "an npm install has no fork release receipt");
});

// The layout that the fork installer writes: <release>/fork-release.json beside
// <release>/node_modules/@earendil-works/pi-coding-agent.
/**
 * @param {import("node:test").TestContext} t
 * @param {{ version: string, forkCommit?: string, split?: boolean }} options
 */
function installedHost(t, { version, forkCommit, split = false }) {
  const release = realpathSync(mkdtempSync(path.join(os.tmpdir(), "resolve-pi-release-")));
  t.after(() => rmSync(release, { recursive: true, force: true }));
  const packageRoot = path.join(release, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(path.join(packageRoot, "docs"), { recursive: true });
  writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", version }),
  );
  writeFileSync(path.join(packageRoot, "docs", "extensions.md"), "# Extensions\n");
  writeFileSync(path.join(packageRoot, "CHANGELOG.md"), `# Changelog\n\n## [Unreleased]\n\n## [${version}]\n`);
  if (split) {
    writeFileSync(path.join(packageRoot, "FORK_CHANGELOG.md"), "# Fork changes\n\n## [Unreleased]\n");
  }
  if (forkCommit !== undefined && forkCommit.length > 0) {
    writeFileSync(path.join(release, "fork-release.json"), JSON.stringify({ commit: forkCommit }));
  }
  const result = resolvePi([], { PI_PACKAGE_DIR: packageRoot }, systemPath);
  assert.equal(result.status, 0, result.stderr);
  return { packageRoot, output: parseResolveOutput(result.stdout) };
}

await test("resolver compares the installed host with the stamp and names its changelog when they differ", (t) => {
  const same = installedHost(t, { version: stamp.official, forkCommit: stamp.fork }).output;
  assert.equal(same.forkCommit, stamp.fork);
  assert.equal(same.stampMatch, true);
  assert.equal(same.changelog, null);

  const other = "0123456789abcdef0123456789abcdef01234567";
  const moved = installedHost(t, { version: stamp.official, forkCommit: other });
  assert.equal(moved.output.forkCommit, other);
  assert.equal(moved.output.stampMatch, false);
  const expectedChangelog = path.join(moved.packageRoot, "CHANGELOG.md");
  assert.equal(moved.output.changelog, expectedChangelog);
  assert.ok(moved.output.stampNote.includes(expectedChangelog), moved.output.stampNote);

  const newer = installedHost(t, { version: "999.0.0" });
  assert.equal(newer.output.forkCommit, null);
  assert.equal(newer.output.stampMatch, false);
  assert.equal(newer.output.changelog, path.join(newer.packageRoot, "CHANGELOG.md"));
});

await test("a changed fork points to its own notes and names upstream releases when the version also advances", (t) => {
  const forkCommit = "0123456789abcdef0123456789abcdef01234567";
  for (const version of [stamp.official, "999.0.0"]) {
    const { output, packageRoot } = installedHost(t, { version, forkCommit, split: true });
    assert.equal(output.stampMatch, false);
    const expectedChangelog = path.join(packageRoot, "FORK_CHANGELOG.md");
    assert.equal(output.changelog, expectedChangelog);
    assert.ok(output.stampNote.includes(expectedChangelog), output.stampNote);
    assert.match(output.stampNote, /\[Unreleased\]/);
    assert.equal(output.stampNote.includes(path.join(packageRoot, "CHANGELOG.md")), version !== stamp.official);
  }
});

await test("a fork changelog alone does not identify a fork or change a matching stamp", (t) => {
  const same = installedHost(t, { version: stamp.official, forkCommit: stamp.fork, split: true }).output;
  assert.equal(same.stampMatch, true);
  assert.equal(same.changelog, null);
  assert.doesNotMatch(same.stampNote, /CHANGELOG/);

  const { output, packageRoot } = installedHost(t, { version: "999.0.0", split: true });
  assert.equal(output.forkCommit, null);
  assert.equal(output.changelog, path.join(packageRoot, "CHANGELOG.md"));
  assert.doesNotMatch(output.stampNote, /FORK_CHANGELOG/);
});

await test("resolver tells the user to update a host that is older than the stamp", (t) => {
  const { output } = installedHost(t, { version: "0.0.1" });
  assert.equal(output.stampMatch, false);
  assert.match(output.stampNote, /older than the stamp .* `pi update`/);
});

await test("resolver fails closed on an invalid PI_PACKAGE_DIR", () => {
  const bogus = mkdtempSync(path.join(os.tmpdir(), "resolve-pi-"));
  try {
    const result = resolvePi([], { PI_PACKAGE_DIR: bogus }, systemPath);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PI_PACKAGE_DIR does not contain a verified/);
  } finally {
    rmSync(bogus, { recursive: true, force: true });
  }
});

await test("resolver ignores PI_PACKAGE_DIR for an explicit --pi", (t) => {
  const explicit = path.join(root, "node_modules", ".bin", "pi");
  const probe = spawnSync(explicit, ["--version"], { encoding: "utf8" });
  if (probe.error) {
    t.skip(`no pi executable at ${explicit}`);
    return;
  }
  const result = resolvePi(["--pi", explicit], { PI_PACKAGE_DIR: overridePackage }, systemPath);
  assert.equal(result.status, 0, result.stderr);
  const output = parseResolveOutput(result.stdout);
  assert.equal(output.piBin, explicit);
  assert.notEqual(output.packageResolution, "PI_PACKAGE_DIR");
});
