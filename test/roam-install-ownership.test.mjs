import assert from "node:assert/strict";
import fs, {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { installRoamSkills } from "../scripts/install-roam-skills.mjs";
import { compareStrings } from "../test-support/source-files.mjs";
import { cli, fixture, json, linkType, manifest, marker, runCli, skill } from "./fixtures/roam-install.mjs";

for (const mutation of /** @type {const} */ (["deleted", "repurposed", "broken frontmatter"])) {
  await test(`uninstall removes managed copies and links when the source is ${mutation}`, (t) => {
    const { source, target } = fixture(t);
    skill(source, "copy");
    installRoamSkills({ source, target, mode: "copy" });
    rmSync(join(source, "copy"), { recursive: true });
    const linkedFile = skill(source, "link");
    installRoamSkills({ source, target });
    if (mutation === "deleted") {
      symlinkSync(join(source, "mine"), join(target, "mine"), linkType);
    }
    if (mutation === "broken frontmatter") {
      writeFileSync(linkedFile, "No frontmatter");
    } else {
      rmSync(source, { recursive: true });
      if (mutation === "repurposed") {
        writeFileSync(source, "old source path is now a file");
      }
    }
    const result = installRoamSkills({ source, target, uninstall: true });
    assert.deepEqual(result.removed, [join(target, "copy"), join(target, "link")]);
    if (mutation === "deleted") {
      assert.deepEqual(result.skipped, [join(target, "mine")]);
      assert.deepEqual(readdirSync(target), ["mine"]);
    } else {
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(readdirSync(target), []);
    }
    if (mutation === "broken frontmatter") {
      assert.equal(readFileSync(linkedFile, "utf8"), "No frontmatter");
    }
  });
}

await test("manual, retargeted, and indirectly aliased links remain user-owned", (t) => {
  const { source, target } = fixture(t);
  const external = dirname(skill(dirname(source), "outside"));
  skill(source, "manual");
  skill(source, "changed");
  symlinkSync(external, join(source, "aliased"), linkType);
  mkdirSync(target);
  symlinkSync(join(source, "manual"), join(target, "manual"), linkType);
  symlinkSync(external, join(target, "aliased"), linkType);

  assert.deepEqual(installRoamSkills({ source, target }).conflicts.sort(compareStrings), [
    join(target, "aliased"),
    join(target, "manual"),
  ]);
  rmSync(join(target, "changed"), { recursive: true });
  symlinkSync(join(source, "manual"), join(target, "changed"), linkType);

  const result = installRoamSkills({ source, target, uninstall: true });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.skipped, [join(target, "aliased"), join(target, "changed"), join(target, "manual")]);
  assert.deepEqual(readdirSync(target).sort(compareStrings), ["aliased", "changed", "manual"]);
  assert.equal(realpathSync(join(target, "aliased")), realpathSync(external));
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
  assert.deepEqual(readdirSync(target).sort(compareStrings), ["dangling", "other"]);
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
  assert.deepEqual(readdirSync(target).sort(compareStrings), ["link", "mine"]);
  assert.ok(lstatSync(join(target, "link")).isSymbolicLink());
  assert.ok(existsSync(join(source, "link", "SKILL.md")));
});

for (const withManifest of [true, false]) {
  await test(`duplicated copy forks with an inherited marker are preserved ${withManifest ? "with" : "without"} a manifest`, (t) => {
    const { source, target } = fixture(t);
    skill(source, "demo");
    installRoamSkills({ source, target, mode: "copy" });
    const fork = join(target, "my-demo");
    cpSync(join(target, "demo"), fork, { recursive: true });
    writeFileSync(join(fork, "SKILL.md"), "---\nname: my-demo\ndescription: Custom fork\n---\ncustom\n");
    if (!withManifest) {
      rmSync(join(target, manifest));
    }
    const result = installRoamSkills({ source, target, uninstall: true });
    assert.deepEqual(result.removed, [join(target, "demo")]);
    assert.deepEqual(result.skipped, [fork]);
    assert.match(readFileSync(join(fork, "SKILL.md"), "utf8"), /custom\n$/);
  });
}

await test("conflicting manifest entries keep a manual copy protected across repeated uninstalls and reinstalls", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target, mode: "symlink" });
  const dest = join(target, "demo");
  rmSync(dest);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "SKILL.md"), "---\nname: demo\ndescription: Replaced\n---\nmanual\n");
  writeFileSync(
    join(dest, marker),
    JSON.stringify({ managedBy: "@fitchmultz/pi-agent-skills", skill: "demo", source: join(source, "demo") }),
  );

  assert.deepEqual(installRoamSkills({ source, target, mode: "copy" }).conflicts, [dest]);
  for (let pass = 0; pass < 2; pass++) {
    const result = installRoamSkills({ source, target, uninstall: true });
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.skipped, [dest]);
  }
  assert.deepEqual(installRoamSkills({ source, target, mode: "copy" }).conflicts, [dest]);
  assert.match(readFileSync(join(dest, "SKILL.md"), "utf8"), /manual\n$/);
});

await test("corrupt or foreign manifests fail closed on both install and uninstall without removing managed links", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target });
  const manifestPath = join(target, manifest);
  const payloads = [
    "{not json",
    JSON.stringify({ managedBy: "someone-else", entries: {} }),
    JSON.stringify({ managedBy: "@fitchmultz/pi-agent-skills", entries: { demo: { mode: "bogus" } } }),
  ];
  for (const contents of payloads) {
    writeFileSync(manifestPath, contents);
    assert.throws(
      () => installRoamSkills({ source, target, uninstall: true }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(manifestPath));
        return true;
      },
    );
    assert.throws(
      () => installRoamSkills({ source, target }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(manifestPath));
        return true;
      },
    );
    assert.ok(lstatSync(join(target, "demo")).isSymbolicLink());
  }
  const result = runCli("--target", target, "--uninstall");
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(manifestPath));
  assert.doesNotMatch(result.stderr, /^\s+at /m);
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
  assert.ok(existsSync(markerPath));
});

await test("uninstall CLI output omits the install mode", (t) => {
  const { source, target } = fixture(t);
  skill(source, "demo");
  installRoamSkills({ source, target });
  const output = cli("--target", target, "--uninstall");
  assert.match(output, /^uninstall at /);
  assert.doesNotMatch(output, /\(symlink\)/);
});
