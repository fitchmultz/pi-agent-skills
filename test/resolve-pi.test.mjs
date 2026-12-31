import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isRecord, parseJson } from "../test-support/source-files.mjs";
import { readPiDevelopmentStamp, repoRoot } from "./fixtures/pi-development.mjs";

const script = path.join(repoRoot, "skills", "pi-development", "scripts", "resolve_pi.py");
const systemPath = ["/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter);
const stamp = readPiDevelopmentStamp();

/**
 * @param {string} stdout
 */
function parseResolveOutput(stdout) {
  const parsed = parseJson(stdout);
  assert.ok(isRecord(parsed), "resolve_pi.py must print a JSON object");
  assert.ok(typeof parsed["packageResolution"] === "string");
  assert.ok(typeof parsed["launcherResolution"] === "string");
  assert.ok(typeof parsed["packageRoot"] === "string");
  assert.ok(parsed["piBin"] === null || typeof parsed["piBin"] === "string");
  assert.ok(parsed["piExecutable"] === null || typeof parsed["piExecutable"] === "string");
  assert.ok(typeof parsed["packageVersion"] === "string");
  assert.ok(typeof parsed["stampPiVersion"] === "string");
  assert.ok(typeof parsed["stampForkCommit"] === "string");
  assert.ok(parsed["forkCommit"] === null || typeof parsed["forkCommit"] === "string");
  assert.ok(typeof parsed["stampMatch"] === "boolean");
  assert.ok(parsed["changelog"] === null || typeof parsed["changelog"] === "string");
  assert.ok(typeof parsed["stampNote"] === "string");
  return {
    packageResolution: parsed["packageResolution"],
    launcherResolution: parsed["launcherResolution"],
    packageRoot: parsed["packageRoot"],
    piBin: parsed["piBin"],
    piExecutable: parsed["piExecutable"],
    packageVersion: parsed["packageVersion"],
    stampPiVersion: parsed["stampPiVersion"],
    stampForkCommit: parsed["stampForkCommit"],
    forkCommit: parsed["forkCommit"],
    stampMatch: parsed["stampMatch"],
    changelog: parsed["changelog"],
    stampNote: parsed["stampNote"],
  };
}

/**
 * @param {readonly string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {string} [pathValue]
 */
function resolvePi(args, env, pathValue = systemPath) {
  const python =
    process.env["PYTHON"] ??
    process.env["PATH"]
      ?.split(path.delimiter)
      .map((directory) => path.join(directory, process.platform === "win32" ? "python.exe" : "python3"))
      .find((candidate) => existsSync(candidate));
  assert.ok(python !== undefined && python.length > 0, "python3 is required for resolve_pi.py tests");
  const fullEnv = { ...process.env, ...env, PATH: pathValue };
  return spawnSync(python, [script, "--json", ...args], { encoding: "utf8", env: fullEnv });
}

/**
 * Create a verified @earendil-works/pi-coding-agent package layout in a disposable directory.
 * @param {string} packageRoot
 * @param {{ version: string, forkCommit?: string, releaseDir?: string, split?: boolean }} options
 */
function writePiPackage(packageRoot, { version, forkCommit, releaseDir, split = false }) {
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
    const receiptDir = releaseDir ?? path.resolve(packageRoot, "..", "..", "..");
    writeFileSync(path.join(receiptDir, "fork-release.json"), JSON.stringify({ commit: forkCommit }));
  }
}

/**
 * Create an official managed install layout: <agent>/bin/pi + <agent>/install/current-version.
 * @param {string} agentDir
 * @param {string} version
 */
function writeManagedInstall(agentDir, version) {
  const binDir = path.join(agentDir, "bin");
  const releaseDir = path.join(agentDir, "install", "releases", version);
  const packageRoot = path.join(releaseDir, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(binDir, { recursive: true });
  writePiPackage(packageRoot, { version, releaseDir });
  const launcher = path.join(binDir, "pi");
  writeFileSync(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(agentDir, "install", "current-version"), `${version}\n`);
  return { launcher, packageRoot };
}

await test("PI_PACKAGE_DIR overrides PATH lookup for raw paths and file URLs", () => {
  const installedSdk = realpathSync(path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent"));
  for (const override of [installedSdk, pathToFileURL(installedSdk).href]) {
    const result = resolvePi([], { PI_PACKAGE_DIR: override });
    assert.equal(result.status, 0, result.stderr);
    const output = parseResolveOutput(result.stdout);
    assert.equal(output.packageResolution, "PI_PACKAGE_DIR");
    assert.equal(output.launcherResolution, "skipped-PI_PACKAGE_DIR");
    assert.equal(output.packageRoot, installedSdk);
    assert.equal(output.piBin, null);
    assert.equal(output.piExecutable, null);
    assert.equal(output.stampPiVersion, stamp.official);
    assert.equal(output.stampForkCommit, stamp.fork);
    assert.equal(output.forkCommit, null, "an npm install has no fork release receipt");
  }
});

await test("PI_PACKAGE_DIR fails closed on invalid directories and remote file URLs", () => {
  using emptyDir = mkdtempDisposableSync(path.join(realpathSync(os.tmpdir()), "resolve-pi-invalid-"));
  /** @type {Array<{ value: string, error: RegExp }>} */
  const cases = [
    { value: emptyDir.path, error: /PI_PACKAGE_DIR does not contain a verified/ },
    { value: "file://remote.example/tmp/pi", error: /unsupported file URL host/ },
  ];
  for (const { value, error } of cases) {
    const result = resolvePi([], { PI_PACKAGE_DIR: value });
    assert.equal(result.status, 1, `expected failure for PI_PACKAGE_DIR=${value}`);
    assert.match(result.stderr, error);
  }
});

await test("launcher discovery resolves managed-install, npm-global symlink, and explicit --pi precedence", () => {
  using managed = mkdtempDisposableSync(path.join(realpathSync(os.tmpdir()), "resolve-pi-managed-"));
  const { launcher: managedLauncher, packageRoot: managedRoot } = writeManagedInstall(managed.path, "1.2.3");

  // Managed install without PI_PACKAGE_DIR.
  const managedResult = resolvePi(["--pi", managedLauncher], { PI_PACKAGE_DIR: "" });
  assert.equal(managedResult.status, 0, managedResult.stderr);
  const managedOutput = parseResolveOutput(managedResult.stdout);
  assert.equal(managedOutput.packageResolution, "managed-install");
  assert.equal(managedOutput.packageRoot, managedRoot);
  assert.equal(managedOutput.piBin, managedLauncher);
  assert.equal(managedOutput.packageVersion, "1.2.3");

  // Explicit --pi must ignore PI_PACKAGE_DIR even when PI_PACKAGE_DIR names a different valid package.
  using otherPackage = mkdtempDisposableSync(path.join(realpathSync(os.tmpdir()), "resolve-pi-other-"));
  writePiPackage(otherPackage.path, { version: "9.9.9" });
  const precedenceResult = resolvePi(["--pi", managedLauncher], { PI_PACKAGE_DIR: otherPackage.path });
  assert.equal(precedenceResult.status, 0, precedenceResult.stderr);
  const precedenceOutput = parseResolveOutput(precedenceResult.stdout);
  assert.equal(precedenceOutput.packageResolution, "managed-install");
  assert.equal(precedenceOutput.packageRoot, managedRoot);
  assert.equal(precedenceOutput.packageVersion, "1.2.3");

  // npm-global symlink resolved through PATH.
  using prefix = mkdtempDisposableSync(path.join(realpathSync(os.tmpdir()), "resolve-pi-prefix-"));
  const symlinkRoot = path.join(prefix.path, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  const binDir = path.join(prefix.path, "bin");
  writePiPackage(symlinkRoot, { version: "1.2.3" });
  mkdirSync(path.join(symlinkRoot, "dist"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const target = path.join(symlinkRoot, "dist", "cli.js");
  writeFileSync(target, "#!/usr/bin/env node\n");
  chmodSync(target, 0o755);
  const symlinkLauncher = path.join(binDir, "pi");
  symlinkSync(target, symlinkLauncher);

  const symlinkResult = resolvePi([], { PI_PACKAGE_DIR: "" }, `${binDir}${path.delimiter}${systemPath}`);
  assert.equal(symlinkResult.status, 0, symlinkResult.stderr);
  const symlinkOutput = parseResolveOutput(symlinkResult.stdout);
  assert.equal(symlinkOutput.packageResolution, "executable-ancestor");
  assert.equal(symlinkOutput.packageRoot, symlinkRoot);
  assert.equal(symlinkOutput.piBin, symlinkLauncher);
  assert.equal(symlinkOutput.piExecutable, target);
});

await test("stamp comparison selects match status, changelog, and update guidance", () => {
  const movedCommit = "0123456789abcdef0123456789abcdef01234567";
  /**
   * @type {Array<{
   *   label: string,
   *   version: string,
   *   forkCommit?: string,
   *   split?: boolean,
   *   expectedMatch: boolean,
   *   expectedForkCommit: string | null,
   *   expectedChangelog: "CHANGELOG.md" | "FORK_CHANGELOG.md" | null,
   *   noteMustInclude?: RegExp[],
   *   noteMustExclude?: RegExp[],
   *   noteMentionsUpstreamChangelog?: boolean,
   * }>}
   */
  const cases = [
    {
      label: "matching fork commit without split",
      version: stamp.official,
      forkCommit: stamp.fork,
      expectedMatch: true,
      expectedForkCommit: stamp.fork,
      expectedChangelog: null,
    },
    {
      label: "matching fork commit with split changelog",
      version: stamp.official,
      forkCommit: stamp.fork,
      split: true,
      expectedMatch: true,
      expectedForkCommit: stamp.fork,
      expectedChangelog: null,
      noteMustExclude: [/CHANGELOG/],
    },
    {
      label: "moved fork commit without split",
      version: stamp.official,
      forkCommit: movedCommit,
      expectedMatch: false,
      expectedForkCommit: movedCommit,
      expectedChangelog: "CHANGELOG.md",
      noteMentionsUpstreamChangelog: true,
    },
    {
      label: "moved fork commit with split at stamped version",
      version: stamp.official,
      forkCommit: movedCommit,
      split: true,
      expectedMatch: false,
      expectedForkCommit: movedCommit,
      expectedChangelog: "FORK_CHANGELOG.md",
      noteMustInclude: [/\[Unreleased\]/],
      noteMentionsUpstreamChangelog: false,
    },
    {
      label: "moved fork commit with split and newer upstream version",
      version: "999.0.0",
      forkCommit: movedCommit,
      split: true,
      expectedMatch: false,
      expectedForkCommit: movedCommit,
      expectedChangelog: "FORK_CHANGELOG.md",
      noteMustInclude: [/\[Unreleased\]/],
      noteMentionsUpstreamChangelog: true,
    },
    {
      label: "newer official release without fork receipt",
      version: "999.0.0",
      expectedMatch: false,
      expectedForkCommit: null,
      expectedChangelog: "CHANGELOG.md",
    },
    {
      label: "stray FORK_CHANGELOG.md without fork receipt stays official",
      version: "999.0.0",
      split: true,
      expectedMatch: false,
      expectedForkCommit: null,
      expectedChangelog: "CHANGELOG.md",
      noteMustExclude: [/FORK_CHANGELOG/],
    },
    {
      label: "host older than stamp advises pi update",
      version: "0.0.1",
      expectedMatch: false,
      expectedForkCommit: null,
      expectedChangelog: "CHANGELOG.md",
      noteMustInclude: [/pi update/],
    },
  ];

  for (const scenario of cases) {
    using release = mkdtempDisposableSync(path.join(realpathSync(os.tmpdir()), "resolve-pi-stamp-"));
    const packageRoot = path.join(release.path, "node_modules", "@earendil-works", "pi-coding-agent");
    writePiPackage(packageRoot, {
      version: scenario.version,
      releaseDir: release.path,
      ...(scenario.forkCommit !== undefined ? { forkCommit: scenario.forkCommit } : {}),
      ...(scenario.split !== undefined ? { split: scenario.split } : {}),
    });
    const result = resolvePi([], { PI_PACKAGE_DIR: packageRoot });
    assert.equal(result.status, 0, `${scenario.label}: ${result.stderr}`);
    const output = parseResolveOutput(result.stdout);
    assert.equal(output.forkCommit, scenario.expectedForkCommit, scenario.label);
    assert.equal(output.stampMatch, scenario.expectedMatch, scenario.label);
    const expectedChangelog =
      scenario.expectedChangelog === null ? null : path.join(packageRoot, scenario.expectedChangelog);
    assert.equal(output.changelog, expectedChangelog, scenario.label);
    if (expectedChangelog !== null && scenario.expectedChangelog === "FORK_CHANGELOG.md") {
      assert.ok(output.stampNote.includes(expectedChangelog), `${scenario.label}: ${output.stampNote}`);
    }
    if (scenario.noteMentionsUpstreamChangelog !== undefined) {
      assert.equal(
        output.stampNote.includes(path.join(packageRoot, "CHANGELOG.md")),
        scenario.noteMentionsUpstreamChangelog,
        `${scenario.label}: ${output.stampNote}`,
      );
    }
    for (const pattern of scenario.noteMustInclude ?? []) {
      assert.match(output.stampNote, pattern, scenario.label);
    }
    for (const pattern of scenario.noteMustExclude ?? []) {
      assert.doesNotMatch(output.stampNote, pattern, scenario.label);
    }
  }
});

await test("explicit --pi errors fail closed without suggesting --pi PATH", () => {
  /** @type {Array<{ label: string, arg: string, error: RegExp }>} */
  const cases = [
    { label: "empty --pi value", arg: "", error: /--pi requires a non-empty/ },
    { label: "missing command name", arg: "missing-pi-command-for-test", error: /does not exist/ },
    { label: "missing absolute path", arg: "/missing/pi-for-test", error: /does not exist/ },
  ];
  for (const { label, arg, error } of cases) {
    const result = resolvePi(["--pi", arg], { PI_PACKAGE_DIR: "" });
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, error, label);
    assert.doesNotMatch(result.stderr, /pass --pi PATH/, label);
  }
});
