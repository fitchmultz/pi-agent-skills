import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { collector, fixture, record, rows } from "./fixtures/code-smells.mjs";

const simple = "def tiny():\n    return 1\n";

await test("Git inventory analyzes working bytes and distinguishes ignored, deleted, and sparse-checkout paths", (t) => {
  const f = fixture(t, {
    ".gitignore": "ignored/\n*.cache\n",
    "src/current.py": "def staged():\n    pass\n",
    "src/deleted.py": simple,
    "src/sparse.py": simple,
    "ignored/tracked.py": simple,
  });
  f.git("init", "--quiet");
  f.git("add", "--force", ".");
  f.git("update-index", "--skip-worktree", "src/sparse.py");
  unlinkSync(join(f.root, "src/deleted.py"));
  unlinkSync(join(f.root, "src/sparse.py"));
  const current =
    "# Working contents\n\ndef choose(value, fallback):\n    if value:\n        return value\n    return fallback\n\n" +
    simple;
  f.write("src/current.py", current);
  f.write("ignored/untracked.py", simple);
  f.write("ignored.cache", "cached");
  f.write(".maintained/tool.py", simple);
  const unusual = process.platform === "win32" ? "odd,name.py" : "odd\tname\n.py";
  f.write(unusual, simple);

  const evidence = f.collect();
  assert.equal(evidence["inventory"], "git");
  const files = rows(evidence["files"]);
  assert.deepEqual(Object.fromEntries(files.map((file) => [file["path"], file["status"]])), {
    ".gitignore": "unsupported",
    ".maintained/tool.py": "analyzed",
    "ignored/tracked.py": "analyzed",
    [unusual]: "analyzed",
    "src/current.py": "analyzed",
    "src/deleted.py": "deleted",
    "src/sparse.py": "skip_worktree",
  });
  const source = record(files.find((file) => file["path"] === "src/current.py"));
  assert.equal(source["sha256"], createHash("sha256").update(current).digest("hex"));
  assert.equal(source["bytes"], Buffer.byteLength(current));
  assert.equal(source["lines"], 9);
  assert.equal(source["nloc"], 6);
  assert.deepEqual(
    rows(source["functions"]).map(
      ({ name, start_line, end_line, cyclomatic_complexity, parameters, parameter_count, nloc }) => ({
        name,
        start_line,
        end_line,
        cyclomatic_complexity,
        parameters,
        parameter_count,
        nloc,
      }),
    ),
    [
      {
        name: "choose",
        start_line: 3,
        end_line: 6,
        cyclomatic_complexity: 2,
        parameters: ["value", "fallback"],
        parameter_count: 2,
        nloc: 4,
      },
      {
        name: "tiny",
        start_line: 8,
        end_line: 9,
        cyclomatic_complexity: 1,
        parameters: [],
        parameter_count: 0,
        nloc: 2,
      },
    ],
  );
  const exclusions = new Map(rows(evidence["exclusions"]).map((entry) => [entry["path"], entry["reason"]]));
  assert.equal(exclusions.get("ignored/untracked.py"), "git_ignored");
  assert.equal(exclusions.get("ignored.cache"), "git_ignored");
  assert.equal(exclusions.get(".git"), "git_metadata");
  assert.equal(record(evidence["coverage"])["inventory_complete"], false);
});

await test("collection distinguishes unsupported text, binary bytes, bad encoding, and unfollowed links", (t) => {
  const f = fixture(t, {
    "logic.hs": "identity x = x\n",
    "binary.py": Buffer.from([0, 1, 2, 3]),
    "undecodable.py": Buffer.from([0xff, 0xfe, 0xff]),
  });
  const external = join(f.directory, "external.py");
  writeFileSync(external, simple);
  f.git("init", "--quiet");
  symlinkSync(external, join(f.root, "external.py"));
  symlinkSync(f.directory, join(f.root, "external-directory"), "dir");
  symlinkSync("missing-target", join(f.root, "broken.py"));

  const evidence = f.collect();
  const files = rows(evidence["files"]);
  assert.deepEqual(Object.fromEntries(files.map((file) => [file["path"], file["status"]])), {
    "logic.hs": "unsupported",
    "binary.py": "binary",
    "undecodable.py": "decode_error",
    "external.py": "symlink",
    "external-directory": "symlink",
    "broken.py": "symlink",
  });
  for (const file of files.filter((row) => row["status"] === "symlink")) {
    assert.equal(file["sha256"], null);
    assert.deepEqual(file["functions"], []);
  }
  const unsupported = record(files.find((file) => file["path"] === "logic.hs"));
  assert.equal(unsupported["lines"], 1);
  assert.equal(record(evidence["coverage"])["inventory_complete"], true);
});

await test("Git root discovery, repeated scopes, and explicit roots select different files", async (t) => {
  for (const { name, args, explicit, scopes, files } of [
    {
      name: "default from a subdirectory",
      args: [],
      explicit: false,
      scopes: ["."],
      files: ["one/a.py", "one/nested/b.py", "two/c.py"],
    },
    {
      name: "root-relative file and directory scopes",
      args: ["--scope", "one/a.py", "--scope", "two"],
      explicit: false,
      scopes: ["one/a.py", "two"],
      files: ["one/a.py", "two/c.py"],
    },
    { name: "explicit subtree", args: ["--root", "."], explicit: true, scopes: ["."], files: ["a.py", "nested/b.py"] },
  ]) {
    await t.test(name, (subtest) => {
      const f = fixture(subtest, { "one/a.py": simple, "one/nested/b.py": simple, "two/c.py": simple });
      f.git("init", "--quiet");
      const cwd = join(f.root, "one");
      const evidence = f.collect(args, f.inventory, cwd);
      assert.equal(evidence["root"], explicit ? cwd : f.root);
      assert.deepEqual(evidence["scopes"], scopes);
      assert.deepEqual(new Set(rows(evidence["files"]).map((file) => file["path"])), new Set(files));
    });
  }
});

await test("a scope inside a checked-out submodule preserves the unexpanded repository boundary", (t) => {
  const f = fixture(t);
  const remote = join(f.directory, "module");
  mkdirSync(join(remote, "src"), { recursive: true });
  writeFileSync(join(remote, "src/logic.py"), simple);
  f.git("-C", remote, "init", "--quiet");
  f.git("-C", remote, "add", "src/logic.py");
  f.git(
    "-C",
    remote,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--quiet",
    "-m",
    "Add source",
  );
  f.git("init", "--quiet");
  f.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", remote, "packages/module");

  const evidence = f.collect(["--scope", "packages/module/src"]);
  assert.deepEqual(
    rows(evidence["files"]).map((file) => [file["path"], file["status"]]),
    [["packages/module", "submodule"]],
  );
  assert.equal(record(evidence["coverage"])["inventory_complete"], false);
});

await test("filesystem inventory honors nested ignore anchors, negation, and excluded parent directories", (t) => {
  const f = fixture(t, {
    ".gitignore": "ignored/\n*.tmp\nsrc/*.py\n!src/keep.py\n",
    "src/.gitignore": "!local.py\n/nested-only/\n",
    "src/keep.py": simple,
    "src/local.py": simple,
    "src/excluded.py": simple,
    "src/nested-only/excluded.py": simple,
    "elsewhere/nested-only/kept.py": simple,
    ".hidden/tool.py": simple,
    "ignored/.gitignore": "!secret.py\n",
    "ignored/secret.py": simple,
    "notes.tmp": "ignored",
    "nested/.git/config": "never read metadata",
    "nested/source.py": simple,
  });

  const evidence = f.collect();
  assert.equal(evidence["inventory"], "filesystem");
  assert.deepEqual(
    new Set(rows(evidence["files"]).map((file) => file["path"])),
    new Set([
      ".gitignore",
      ".hidden/tool.py",
      "elsewhere/nested-only/kept.py",
      "nested/source.py",
      "src/.gitignore",
      "src/keep.py",
      "src/local.py",
    ]),
  );
  const exclusions = new Map(rows(evidence["exclusions"]).map((entry) => [entry["path"], entry["reason"]]));
  assert.equal(exclusions.get("nested/.git"), "git_metadata");
  assert.ok(exclusions.has("ignored/"));
});

await test("collection includes small functions across a large file and a wide source tree", (t) => {
  const names = Array.from({ length: 1201 }, (_, index) => `small_${index}`);
  const large = `# ${"large comment ".repeat(100000)}\n${names.map((name) => `def ${name}():\n    return 1\n`).join("\n")}`;
  const others = Object.fromEntries(Array.from({ length: 151 }, (_, index) => [`src/file-${index}.py`, simple]));
  const f = fixture(t, { ...others, "large.py": large });
  const evidence = f.collect();
  const files = rows(evidence["files"]);
  assert.equal(files.length, 152);
  const source = record(files.find((file) => file["path"] === "large.py"));
  assert.equal(source["bytes"], Buffer.byteLength(large));
  assert.deepEqual(
    rows(source["functions"]).map((fn) => fn["name"]),
    names,
  );
  assert.equal(record(evidence["coverage"])["functions"], 1352);
});

await test("collection rejects invalid scopes and unsafe outputs without replacing evidence", async (t) => {
  const cases = [
    { name: "missing root", args: ["--root", "missing"], error: /Root is not a directory/ },
    { name: "missing scope", args: ["--scope", "missing"], error: /Scope does not exist/ },
    { name: "escaping scope", args: ["--scope", ".."], error: /Scope is outside root/ },
    { name: "metadata scope", args: ["--scope", ".git"], error: /Scope is Git metadata/ },
    { name: "symlinked scope", args: ["--scope", "escape/source/src/a.py"], error: /Scope traverses a symlink/ },
    { name: "output in scope", target: "source/inside.json", error: /outside the source scopes/ },
    { name: "missing output parent", target: "missing/new.json", error: /Output parent does not exist/ },
    { name: "existing output", error: /Output already exists/ },
    { name: "symlinked output", error: /Output already exists/ },
  ];
  for (const { name, args, error, target } of cases) {
    await t.test(name, (subtest) => {
      const f = fixture(subtest, { "src/a.py": simple });
      f.git("init", "--quiet");
      const output = target === undefined ? f.inventory : join(f.directory, target);
      const linkTarget = join(f.directory, "missing.json");
      if (name === "symlinked scope") {
        symlinkSync(f.directory, join(f.root, "escape"), "dir");
      } else if (name === "existing output") {
        writeFileSync(output, "previous evidence");
      } else if (name === "symlinked output") {
        symlinkSync(linkTarget, output);
      }
      const result = f.runCollect(args, output);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, error);
      if (name === "existing output") {
        assert.equal(readFileSync(output, "utf8"), "previous evidence");
      } else if (name === "symlinked output") {
        assert.equal(readlinkSync(output), linkTarget);
        assert.equal(existsSync(linkTarget), false);
      } else {
        assert.equal(existsSync(output), false);
      }
    });
  }

  await t.test("output inside the root but outside a narrow scope", (subtest) => {
    const f = fixture(subtest, { "src/a.py": simple });
    const selected = f.collect(["--scope", "src"], join(f.root, "evidence.json"));
    assert.deepEqual(
      rows(selected["files"]).map((file) => file["path"]),
      ["src/a.py"],
    );
  });
});

await test("scopes and output boundaries follow the checkout filesystem's casing", (t) => {
  const f = fixture(t, { "Src/Deep/A.py": simple });
  f.git("init", "--quiet");
  f.git("add", ".");
  const alternate = "src/deep/a.py";
  const caseInsensitive = existsSync(join(f.root, alternate));

  for (const [kind, scope] of Object.entries({
    relative: alternate,
    absolute: join(f.root.toUpperCase(), alternate),
  })) {
    const output = join(f.directory, `${kind}.json`);
    if (caseInsensitive) {
      const evidence = f.collect(["--scope", scope], output);
      assert.deepEqual(evidence["scopes"], ["Src/Deep/A.py"]);
      assert.deepEqual(
        rows(evidence["files"]).map((file) => file["path"]),
        ["Src/Deep/A.py"],
      );
    } else {
      const result = f.runCollect(["--scope", scope], output);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Scope (?:does not exist|is outside root)/);
    }
  }
  if (caseInsensitive) {
    const output = join(f.root.toUpperCase(), "inside.json");
    const result = f.runCollect([], output);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /outside the source scopes/);
    assert.equal(existsSync(join(f.root, "inside.json")), false);
  }
});

await test("collector help works without loading third-party Python packages", () => {
  const result = spawnSync("python3", ["-S", collector, "--help"], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /usage: collect\.py/);
});

await test(
  "unreadable files and directories are coverage gaps, without losing readable siblings",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  (t) => {
    const f = fixture(t, { "unreadable.py": simple, "good.py": simple, "private/child.py": simple });
    const unreadable = join(f.root, "unreadable.py");
    const privateDirectory = join(f.root, "private");
    chmodSync(unreadable, 0);
    chmodSync(privateDirectory, 0);
    try {
      const evidence = f.collect();
      assert.deepEqual(Object.fromEntries(rows(evidence["files"]).map((file) => [file["path"], file["status"]])), {
        "good.py": "analyzed",
        "unreadable.py": "unreadable",
      });
      assert.deepEqual(
        rows(evidence["inventory_errors"]).map((entry) => entry["path"]),
        ["private"],
      );
      const coverage = record(evidence["coverage"]);
      assert.equal(coverage["inventory_complete"], false);
      assert.equal(coverage["functions"], 1);
    } finally {
      chmodSync(unreadable, 0o600);
      chmodSync(privateDirectory, 0o700);
    }
  },
);
