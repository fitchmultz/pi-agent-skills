import assert from "node:assert/strict";
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { BUNDLED_SKILLS_DIR } from "../durable/index.mjs";
import { installRoamSkills } from "../scripts/install-roam-skills.mjs";
import { compareStrings, skillNames } from "../test-support/source-files.mjs";
import { cli, fixture, json, linkType, manifest, runCli, skill } from "./fixtures/roam-install.mjs";

await test("default installer links every bundled skill, and repeating the command preserves the links", (t) => {
  const { target } = fixture(t);
  const names = skillNames(BUNDLED_SKILLS_DIR);
  const paths = names.map((name) => join(target, name));
  assert.ok(names.length > 0);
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
  for (const name of names) {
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
  const excluded = ["evals/fixture", "scripts/__pycache__/helper.pyc"];
  for (const name of [...excluded, "scripts/helper.mjs", "assets/page.html"]) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name);
  }
  const args = ["--source", source, "--target", target, "--mode", "copy"];
  assert.deepEqual(json(...args)["installed"], [dest]);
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
  assert.deepEqual(readdirSync(dirname(file)), ["SKILL.md"]);
  assert.ok(lstatSync(join(target, "demo")).isDirectory());
  skill(original, "demo", "changed");
  assert.match(readFileSync(join(target, "demo", "SKILL.md"), "utf8"), /bundled$/);
});

await test("conflicts are preserved on partial install; only selected replacements move to recoverable hidden backups", (t) => {
  const { source, target } = fixture(t);
  for (const name of ["a", "b", "c", "d", "e"]) {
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
  const result = json(...args, "--replace", "a,b", "--replace", "c");
  assert.deepEqual(result["conflicts"], [join(target, "d")]);
  assert.deepEqual(
    result["updated"],
    ["a", "b", "c"].map((name) => join(target, name)),
  );
  const backups = readdirSync(target)
    .filter((name) => name.includes(".backup-"))
    .sort(compareStrings);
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

for (const [label, filename] of /** @type {const} */ ([
  ["the new skill", "demo"],
  ["ownership metadata", manifest],
])) {
  await test(`a failed publication of ${label} restores the existing install cleanly`, (t) => {
    const { source, target } = fixture(t);
    const dest = join(target, "demo");
    skill(source, "demo", "previous");
    installRoamSkills({ source, target, mode: "copy" });
    skill(source, "demo", "new");
    failRename(t, join(target, filename), () => installRoamSkills({ source, target }));
    assert.deepEqual(new Set(readdirSync(target)), new Set([manifest, "demo"]));
    assert.ok(lstatSync(dest).isDirectory());
    assert.match(readFileSync(join(dest, "SKILL.md"), "utf8"), /previous$/);
    assert.deepEqual(installRoamSkills({ source, target, uninstall: true }).removed, [dest]);
    assert.deepEqual(readdirSync(target), []);
  });
}

await test("a failed first ownership publication cannot leave an untracked install", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  failRename(t, join(target, manifest), () => installRoamSkills({ source, target }));
  assert.deepEqual(readdirSync(target), []);
});

await test("copy mode dereferences in-tree file and directory links into a self-contained install", (t) => {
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
});

/** @type {readonly [string, (dir: string) => string, RegExp, "file" | typeof linkType][]} */
const invalidCopyLinks = [
  ["an escaping", (dir) => join(dirname(dirname(dir)), "outside.txt"), /outside/, "file"],
  ["a dangling", (dir) => join(dir, "missing.txt"), /Broken symlink/, "file"],
  ["a cyclic", (dir) => dir, /Cyclic symlink/, linkType],
];

for (const [label, destination, message, type] of invalidCopyLinks) {
  await test(`copy mode refuses ${label} link before installing the skill`, (t) => {
    const { source, target } = fixture(t);
    const dir = dirname(skill(source, "demo"));
    const path = destination(dir);
    if (label === "an escaping") {
      writeFileSync(path, "must not be copied");
    }
    symlinkSync(path, join(dir, "alias"), type);
    assert.throws(() => installRoamSkills({ source, target, mode: "copy" }), message);
    assert.equal(existsSync(join(target, "demo")), false);
  });
}

/** @type {readonly [string, (source: string, target: string, file: string) => string[], RegExp][]} */
const cliArgErrors = [
  [
    "a file path for --target",
    (source, _target, file) => ["--source", source, "--target", file],
    /^Target is not a directory: /,
  ],
  [
    "a file path for --source",
    (_source, target, file) => ["--source", file, "--target", target],
    /^Source is not a directory: /,
  ],
  [
    "a missing --source directory",
    (source, target) => ["--source", join(dirname(source), "missing"), "--target", target],
    /^Source directory does not exist: /,
  ],
  [
    "an unknown --mode",
    (source, target) => ["--source", source, "--target", target, "--mode", "invalid"],
    /^--mode must be symlink or copy/,
  ],
];

for (const [label, buildArgs, expected] of cliArgErrors) {
  await test(`installer rejects ${label} cleanly without a stack trace`, (t) => {
    const { source, target } = fixture(t);
    skill(source, "demo");
    const file = join(dirname(source), "not-a-dir");
    writeFileSync(file, "not a directory");
    const result = runCli(...buildArgs(source, target, file));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /^\s+at /m);
  });
}

await test("installer help is available from either flag", () => {
  assert.match(cli("--help"), /Usage:.*install-roam-skills/);
  assert.match(cli("-h"), /--replace/);
});
