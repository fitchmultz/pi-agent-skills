import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLED_SKILLS_DIR } from "../durable/index.mjs";
import { installRoamSkills } from "../scripts/install-roam-skills.mjs";
import { isRecord, parseJson, skillNames } from "../test-support/source-files.mjs";

const installer = fileURLToPath(new URL("../scripts/install-roam-skills.mjs", import.meta.url));
const marker = ".pi-agent-skills-managed.json";
const manifest = ".pi-agent-skills-manifest.json";
const linkType = process.platform === "win32" ? "junction" : "dir";

/**
 * @param {import("node:test").TestContext} t
 * @returns {{source: string, target: string}}
 */
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "roam-skills-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = join(temp, "source");
  mkdirSync(source);
  return { source, target: join(temp, "target") };
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} [body]
 * @returns {string}
 */
function skill(dir, name, body = "bundled") {
  const path = join(dir, name, "SKILL.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: ${name}\ndescription: Example\n---\n${body}`);
  return path;
}

/**
 * @param {string[]} args
 * @returns {string}
 */
function cli(...args) {
  return execFileSync(process.execPath, [installer, ...args], { encoding: "utf8" });
}

/**
 * @param {string[]} args
 * @returns {Record<string, unknown>}
 */
function json(...args) {
  const result = parseJson(cli(...args, "--json"));
  assert.ok(isRecord(result));
  return result;
}

await test("default installer links every bundled skill, and repeating the command preserves the links", (t) => {
  const { target } = fixture(t);
  const paths = skillNames(BUNDLED_SKILLS_DIR).map((name) => join(target, name));
  assert.equal(paths.length, 13);
  assert.deepEqual(json("--target", target), {
    action: "install",
    mode: "symlink",
    target,
    source: BUNDLED_SKILLS_DIR,
    installed: paths,
    updated: [],
    removed: [],
    skipped: [],
    conflicts: [],
    backups: [],
  });
  for (const name of skillNames(BUNDLED_SKILLS_DIR)) {
    const path = join(target, name);
    assert.ok(lstatSync(path).isSymbolicLink());
    assert.equal(realpathSync(path), realpathSync(join(BUNDLED_SKILLS_DIR, name)));
  }
  assert.deepEqual(installRoamSkills({ target }).skipped, paths);
});

await test("copy mode includes runtime files, removes stale managed files, and omits checkout-only assets", (t) => {
  const { source, target } = fixture(t);
  const dir = join(source, "demo");
  const dest = join(target, "demo");
  skill(source, "demo");
  const excluded = [
    ".DS_Store",
    "scripts/.DS_Store",
    "evals/fixture",
    "tests/input",
    "assets/tsconfig.json",
    "scripts/tsconfig.json",
    "scripts/self-test.mjs",
    "scripts/test_helper.py",
    "scripts/helper.test.mjs",
    "scripts/__pycache__/resolve_pi.cpython-315.pyc",
    "scripts/generated.pyc",
  ];
  for (const name of [...excluded, "scripts/helper.mjs", "assets/page.html"]) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name);
  }
  const args = ["--source", source, "--target", target, "--mode", "copy"];
  assert.deepEqual(json(...args)["installed"], [dest]);
  assert.deepEqual(parseJson(readFileSync(join(dest, marker), "utf8")), {
    managedBy: "@fitchmultz/pi-agent-skills",
    skill: "demo",
    source: dir,
  });
  for (const name of excluded) {
    assert.equal(existsSync(join(dest, name)), false, name);
  }
  assert.equal(readFileSync(join(dest, "scripts/helper.mjs"), "utf8"), "scripts/helper.mjs");
  assert.ok(existsSync(join(dest, "assets/page.html")));
  rmSync(join(dir, "assets/page.html"));
  skill(source, "demo", "new");
  assert.deepEqual(json(...args)["updated"], [dest]);
  assert.equal(existsSync(join(dest, "assets/page.html")), false);
  assert.match(readFileSync(join(dest, "SKILL.md"), "utf8"), /new$/);
});

await test("copying a symlinked source directory never writes into or links back to the original", (t) => {
  const { source, target } = fixture(t);
  const original = join(dirname(source), "outside");
  const file = skill(original, "demo");
  symlinkSync(dirname(file), join(source, "demo"), linkType);
  installRoamSkills({ source, target, mode: "copy" });
  assert.equal(existsSync(join(dirname(file), marker)), false);
  assert.ok(lstatSync(join(target, "demo")).isDirectory());
  skill(original, "demo", "changed");
  assert.match(readFileSync(join(target, "demo", "SKILL.md"), "utf8"), /bundled$/);
});

await test("conflicts are preserved on partial install; only selected replacements move to recoverable hidden backups", (t) => {
  const { source, target } = fixture(t);
  const names = ["a", "b", "c", "d", "e"];
  for (const name of names) {
    skill(source, name);
    if (name !== "e") {
      skill(target, name, "mine");
    }
  }
  const args = ["--source", source, "--target", target];
  const initial = json(...args);
  assert.deepEqual(initial["installed"], [join(target, "e")]);
  assert.deepEqual(
    initial["conflicts"],
    ["a", "b", "c", "d"].map((name) => join(target, name)),
  );
  assert.match(cli(...args), /Conflicting skills were preserved.*--replace a,b,c,d/);
  const replace = [...args, "--replace", "a,b", "--replace", "c"];
  const result = json(...replace);
  assert.deepEqual(result["conflicts"], [join(target, "d")]);
  assert.deepEqual(
    result["updated"],
    ["a", "b", "c"].map((name) => join(target, name)),
  );
  const backups = readdirSync(target)
    .filter((name) => name.includes(".backup-"))
    .sort((a, b) => a.localeCompare(b));
  assert.equal(backups.length, 3);
  assert.deepEqual(
    result["backups"],
    backups.map((name) => join(target, name)),
  );
  for (const name of backups) {
    assert.match(name, /^\.[abc]\.backup-/);
    assert.match(readFileSync(join(target, name, "SKILL.md"), "utf8"), /mine$/);
  }
  assert.match(readFileSync(join(target, "a", "SKILL.md"), "utf8"), /bundled$/);
  assert.match(readFileSync(join(target, "d", "SKILL.md"), "utf8"), /mine$/);
  assert.match(cli(...args, "--replace", "d"), /\.d\.backup-/);
});

await test("dry runs predict installs, replacements, and removals without mutating either directory", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  const args = ["--source", source, "--target", target, "--dry-run"];
  assert.deepEqual(json(...args)["installed"], [join(target, "demo")]);
  assert.equal(existsSync(target), false);
  const file = skill(target, "demo", "mine");
  assert.deepEqual(json(...args, "--replace", "demo")["updated"], [join(target, "demo")]);
  assert.deepEqual(readdirSync(target), ["demo"]);
  assert.match(readFileSync(file, "utf8"), /mine$/);
  installRoamSkills({ source, target, replace: ["demo"] });
  assert.deepEqual(json(...args, "--uninstall")["removed"], [join(target, "demo")]);
  assert.ok(existsSync(file));
});

await test("replacing into the source itself cannot turn a skill into a circular link", (t) => {
  const { source, target } = fixture(t);
  const file = skill(source, "demo");
  symlinkSync(source, target, linkType);
  assert.throws(() => installRoamSkills({ source, target, replace: ["demo"] }), /different directories/);
  assert.match(readFileSync(file, "utf8"), /bundled$/);
});

await test("a link to the same physical directory through a different path remains user-owned", (t) => {
  const { source, target } = fixture(t);
  const original = dirname(skill(dirname(source), "outside"));
  mkdirSync(target);
  const dest = join(target, "demo");
  symlinkSync(original, join(source, "demo"), linkType);
  symlinkSync(original, dest, linkType);
  assert.deepEqual(installRoamSkills({ source, target }).conflicts, [dest]);
  assert.deepEqual(installRoamSkills({ source, target, uninstall: true }).skipped, [dest]);
  assert.equal(realpathSync(dest), realpathSync(original));
});

/**
 * @param {import("node:test").TestContext} t
 * @param {string} dest
 * @param {() => void} install
 * @returns {void}
 */
function failRename(t, dest, install) {
  const rename = renameSync;
  let failed = false;
  /** @type {typeof renameSync} */
  const rejectStagedMove = (from, to) => {
    if (to === dest && !failed) {
      failed = true;
      throw new Error("Cannot publish staged file");
    }
    rename(from, to);
  };
  const mock = t.mock.method(fs, "renameSync", rejectStagedMove);
  syncBuiltinESMExports();
  try {
    assert.throws(install, /Cannot publish staged file/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

await test("a failed final rename restores the previously installed skill", (t) => {
  const { source, target } = fixture(t);
  const dest = join(target, "demo");
  skill(source, "demo", "previous");
  installRoamSkills({ source, target, mode: "copy" });
  skill(source, "demo", "new");
  failRename(t, dest, () => installRoamSkills({ source, target, mode: "copy" }));
  assert.deepEqual(new Set(readdirSync(target)), new Set([manifest, "demo"]));
  assert.match(readFileSync(join(dest, "SKILL.md"), "utf8"), /previous$/);
});

await test("a failed manifest update cannot publish an untracked link or overwrite a previous copy", (t) => {
  const { source, target } = fixture(t);
  const file = join(target, manifest);
  skill(source, "demo", "previous");
  failRename(t, file, () => installRoamSkills({ source, target }));
  assert.deepEqual(readdirSync(target), []);
  installRoamSkills({ source, target, mode: "copy" });
  const previous = readFileSync(file, "utf8");
  skill(source, "demo", "new");
  failRename(t, file, () => installRoamSkills({ source, target }));
  assert.deepEqual(new Set(readdirSync(target)), new Set([manifest, "demo"]));
  assert.equal(readFileSync(file, "utf8"), previous);
  assert.ok(lstatSync(join(target, "demo")).isDirectory());
  assert.match(readFileSync(join(target, "demo", "SKILL.md"), "utf8"), /previous$/);
});

await test("the manifest tracks copies and links across installs, even after the whole source disappears", (t) => {
  const { source, target } = fixture(t);
  skill(source, "copy");
  installRoamSkills({ source, target, mode: "copy" });
  rmSync(join(source, "copy"), { recursive: true });
  skill(source, "link");
  installRoamSkills({ source, target });
  const manifestPath = join(target, manifest);
  assert.deepEqual(parseJson(readFileSync(manifestPath, "utf8")), {
    managedBy: "@fitchmultz/pi-agent-skills",
    entries: { copy: { mode: "copy" }, link: { mode: "symlink", target: join(source, "link") } },
  });
  symlinkSync(join(source, "mine"), join(target, "mine"), linkType);
  rmSync(source, { recursive: true });
  const result = json("--target", target, "--source", source, "--uninstall");
  assert.deepEqual(result["removed"], [join(target, "copy"), join(target, "link")]);
  assert.deepEqual(result["skipped"], [join(target, "mine")]);
  assert.deepEqual(readdirSync(target), ["mine"]);
});

await test("manual links to real bundled skills and retargeted links are not managed", (t) => {
  const { source, target } = fixture(t);
  skill(source, "manual");
  skill(source, "changed");
  mkdirSync(target);
  symlinkSync(join(source, "manual"), join(target, "manual"), linkType);
  assert.deepEqual(installRoamSkills({ source, target }).conflicts, [join(target, "manual")]);
  rmSync(join(target, "changed"), { recursive: true });
  symlinkSync(join(source, "manual"), join(target, "changed"), linkType);
  const result = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.skipped, [join(target, "changed"), join(target, "manual")]);
  assert.deepEqual(new Set(readdirSync(target)), new Set(["changed", "manual"]));
});

await test("uninstall works after a copy's source disappears and a linked skill loses its frontmatter", (t) => {
  const { source, target } = fixture(t);
  skill(source, "copy");
  installRoamSkills({ source, target, mode: "copy" });
  rmSync(join(source, "copy"), { recursive: true });
  const file = skill(source, "link");
  installRoamSkills({ source, target });
  writeFileSync(file, "No frontmatter");
  const result = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(result.removed, [join(target, "copy"), join(target, "link")]);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(readFileSync(file, "utf8"), "No frontmatter");
});

await test("uninstall preserves unrelated links, including dangling links into the source and links to non-skills", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target });
  mkdirSync(join(source, "other"));
  for (const name of ["dangling", "other"]) {
    symlinkSync(join(source, name), join(target, name), linkType);
  }
  const result = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(result.removed, [join(target, "demo")]);
  assert.deepEqual(result.skipped, [join(target, "dangling"), join(target, "other")]);
  assert.deepEqual(
    readdirSync(target).sort((a, b) => a.localeCompare(b)),
    ["dangling", "other"],
  );
});

await test("without a manifest, uninstall removes marked copies and preserves links and foreign markers", (t) => {
  const { source, target } = fixture(t);
  skill(source, "copy");
  installRoamSkills({ source, target, mode: "copy" });
  rmSync(join(source, "copy"), { recursive: true });
  skill(source, "link");
  installRoamSkills({ source, target });
  rmSync(join(target, manifest));
  skill(source, "mine");
  const foreign = skill(target, "mine", "mine");
  writeFileSync(join(target, "mine", marker), JSON.stringify({ managedBy: "someone-else" }));
  const result = json("--target", target, "--source", source, "--uninstall", "--replace", "mine");
  assert.equal(result["action"], "uninstall");
  assert.deepEqual(result["removed"], [join(target, "copy")]);
  assert.deepEqual(result["skipped"], [join(target, "link"), join(target, "mine")]);
  assert.match(readFileSync(foreign, "utf8"), /mine$/);
  assert.deepEqual(new Set(readdirSync(target)), new Set(["link", "mine"]));
  assert.ok(lstatSync(join(target, "link")).isSymbolicLink());
  assert.ok(existsSync(join(source, "link", "SKILL.md")));
});

await test("duplicated copy forks with an inherited marker and conflicting manifest entries are preserved", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target, mode: "copy" });
  const fork = join(target, "my-demo");
  cpSync(join(target, "demo"), fork, { recursive: true });
  writeFileSync(join(fork, "SKILL.md"), "---\nname: my-demo\ndescription: Custom fork\n---\ncustom\n");
  const withManifest = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(withManifest.removed, [join(target, "demo")]);
  assert.deepEqual(withManifest.skipped, [fork]);
  assert.match(readFileSync(join(fork, "SKILL.md"), "utf8"), /custom\n$/);

  installRoamSkills({ source, target, mode: "copy" });
  rmSync(join(target, manifest));
  const withoutManifest = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(withoutManifest.removed, [join(target, "demo")]);
  assert.deepEqual(withoutManifest.skipped, [fork]);
  assert.match(readFileSync(join(fork, "SKILL.md"), "utf8"), /custom\n$/);

  // Conflicting manifest record: manifest tracks a symlink, disk has a copy carrying a matching marker.
  installRoamSkills({ source, target, mode: "symlink" });
  rmSync(join(target, "demo"));
  mkdirSync(join(target, "demo"), { recursive: true });
  writeFileSync(join(target, "demo", "SKILL.md"), "---\nname: demo\ndescription: Replaced\n---\nmanual\n");
  writeFileSync(
    join(target, "demo", marker),
    JSON.stringify({ managedBy: "@fitchmultz/pi-agent-skills", skill: "demo", source: join(source, "demo") }),
  );
  assert.deepEqual(installRoamSkills({ source, target, mode: "copy" }).conflicts, [join(target, "demo")]);
  const conflictUninstall = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(conflictUninstall.removed, []);
  assert.deepEqual(conflictUninstall.skipped, [join(target, "demo"), fork]);
  // Repeating uninstall or reinstalling must keep the conflicting manual copy protected.
  const repeatUninstall = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(repeatUninstall.removed, []);
  assert.deepEqual(repeatUninstall.skipped, [join(target, "demo"), fork]);
  assert.deepEqual(installRoamSkills({ source, target, mode: "copy" }).conflicts, [join(target, "demo")]);
  assert.match(readFileSync(join(target, "demo", "SKILL.md"), "utf8"), /manual\n$/);
});

await test("copy mode dereferences in-tree nested symlinks and rejects escaping, broken, or cyclic links", (t) => {
  const { source, target } = fixture(t);
  const shared = join(source, ".shared");
  mkdirSync(join(shared, "lib"), { recursive: true });
  writeFileSync(join(shared, "helper.mjs"), "export const ok = true;\n");
  writeFileSync(join(shared, "lib", "nested.mjs"), "export const nested = 1;\n");
  writeFileSync(join(shared, "lib", ".DS_Store"), "ignore");
  const dir = dirname(skill(source, "demo"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  symlinkSync(join(shared, "helper.mjs"), join(dir, "scripts", "helper.mjs"));
  symlinkSync(join(shared, "lib"), join(dir, "lib"), linkType);

  installRoamSkills({ source, target, mode: "copy" });
  rmSync(source, { recursive: true });
  const helperDest = join(target, "demo", "scripts", "helper.mjs");
  const nestedDest = join(target, "demo", "lib", "nested.mjs");
  assert.equal(lstatSync(helperDest).isSymbolicLink(), false);
  assert.equal(readFileSync(helperDest, "utf8"), "export const ok = true;\n");
  assert.equal(lstatSync(join(target, "demo", "lib")).isSymbolicLink(), false);
  assert.equal(readFileSync(nestedDest, "utf8"), "export const nested = 1;\n");
  assert.equal(existsSync(join(target, "demo", "lib", ".DS_Store")), false);

  // Out-of-tree symlink fails closed before publishing.
  const outside = join(dirname(target), "secret.txt");
  writeFileSync(outside, "secret");
  const badOut = fixture(t);
  const badOutDir = dirname(skill(badOut.source, "escape"));
  symlinkSync(outside, join(badOutDir, "leak.txt"));
  assert.throws(() => installRoamSkills({ source: badOut.source, target: badOut.target, mode: "copy" }), /outside/);
  assert.equal(existsSync(join(badOut.target, "escape")), false);

  // Broken symlink fails closed before publishing.
  const badBroken = fixture(t);
  const badBrokenDir = dirname(skill(badBroken.source, "broken"));
  symlinkSync(join(badBrokenDir, "missing.txt"), join(badBrokenDir, "dangling.txt"));
  assert.throws(
    () => installRoamSkills({ source: badBroken.source, target: badBroken.target, mode: "copy" }),
    /Broken symlink/,
  );
  assert.equal(existsSync(join(badBroken.target, "broken")), false);

  // Cyclic directory symlink fails closed before publishing.
  const badLoop = fixture(t);
  const badLoopDir = dirname(skill(badLoop.source, "loop"));
  symlinkSync(badLoopDir, join(badLoopDir, "again"), linkType);
  assert.throws(
    () => installRoamSkills({ source: badLoop.source, target: badLoop.target, mode: "copy" }),
    /Cyclic symlink/,
  );
  assert.equal(existsSync(join(badLoop.target, "loop")), false);
});

await test("uninstall fails on a corrupt manifest instead of silently skipping managed links", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target });
  const manifestPath = join(target, manifest);
  for (const contents of [
    "{not json",
    JSON.stringify({ managedBy: "someone-else", entries: {} }),
    JSON.stringify({ managedBy: "@fitchmultz/pi-agent-skills", entries: { demo: { mode: "bogus" } } }),
  ]) {
    writeFileSync(manifestPath, contents);
    const result = spawnSync(process.execPath, [installer, "--target", target, "--uninstall"], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(manifestPath));
    assert.ok(lstatSync(join(target, "demo")).isSymbolicLink());
  }
});

await test("an unreadable ownership marker reports its filesystem error", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target, mode: "copy" });
  const markerPath = join(target, "demo", marker);
  const unreadable = Object.assign(new Error(`Permission denied: ${markerPath}`), { code: "EACCES" });
  const read = readFileSync;
  /** @param {Parameters<typeof readFileSync>} args */
  const failMarkerRead = (...args) => {
    if (args[0] === markerPath) {
      throw unreadable;
    }
    return read(...args);
  };
  const mock = t.mock.method(fs, "readFileSync", failMarkerRead);
  syncBuiltinESMExports();
  try {
    assert.throws(() => installRoamSkills({ source, target, uninstall: true }), { code: "EACCES" });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert(existsSync(markerPath));
});

await test("uninstall output omits the install mode", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target });
  const output = cli("--target", target, "--uninstall");
  assert.match(output, /^uninstall at /);
  assert.doesNotMatch(output, /\(symlink\)/);
});

await test("uninstall ignores a missing or repurposed source directory", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target });
  rmSync(source, { recursive: true });
  writeFileSync(source, "old source path is now a file");
  const result = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(result.removed, [join(target, "demo")]);
});

await test("installer rejects file paths for --source and --target cleanly", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  const directory = dirname(source);
  const targetFile = join(directory, "target-file");
  writeFileSync(targetFile, "not a directory");
  const badTarget = spawnSync(process.execPath, [installer, "--source", source, "--target", targetFile], {
    encoding: "utf8",
  });
  assert.notEqual(badTarget.status, 0);
  assert.match(badTarget.stderr, /^Target is not a directory: /);
  assert.doesNotMatch(badTarget.stderr, /^\s+at /m);

  const sourceFile = join(directory, "source-file");
  writeFileSync(sourceFile, "not a directory");
  const badSource = spawnSync(process.execPath, [installer, "--source", sourceFile, "--target", target], {
    encoding: "utf8",
  });
  assert.notEqual(badSource.status, 0);
  assert.match(badSource.stderr, /^Source is not a directory: /);
  assert.doesNotMatch(badSource.stderr, /^\s+at /m);

  const missingSource = spawnSync(
    process.execPath,
    [installer, "--source", join(directory, "missing"), "--target", target],
    { encoding: "utf8" },
  );
  assert.notEqual(missingSource.status, 0);
  assert.match(missingSource.stderr, /^Source directory does not exist: /);
});

await test("installer help is available from either flag", () => {
  assert.match(cli("--help"), /Usage:.*install-roam-skills/);
  assert.match(cli("-h"), /--replace/);
  assert.match(cli("--help"), /--replace watch-pr,dogfood/);
});
