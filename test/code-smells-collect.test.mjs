import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const collector = fileURLToPath(new URL("../skills/code-smells/scripts/collect.py", import.meta.url));

/**
 * @typedef {{
 *   name: string,
 *   start_line: number,
 *   end_line: number,
 *   cyclomatic_complexity: number,
 *   parameters: string[],
 *   parameter_count: number,
 *   nloc: number,
 * }} CollectFunction
 * @typedef {{
 *   path: string,
 *   status: string,
 *   sha256: string | null,
 *   parser: string | null,
 *   bytes: number | null,
 *   lines: number | null,
 *   nloc: number | null,
 *   functions: CollectFunction[],
 *   error?: string,
 * }} CollectFile
 * @typedef {{
 *   path: string,
 *   reason: string,
 * }} CollectExclusion
 * @typedef {{
 *   path: string,
 *   error: string,
 * }} CollectInventoryError
 * @typedef {{
 *   inventory_complete: boolean,
 *   functions: number,
 *   statuses: Record<string, number>,
 * }} CollectCoverage
 * @typedef {{
 *   root: string,
 *   scopes: string[],
 *   inventory: string,
 *   files: CollectFile[],
 *   exclusions: CollectExclusion[],
 *   inventory_errors: CollectInventoryError[],
 *   coverage: CollectCoverage,
 * }} CollectEvidence
 */

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function expectRecord(value, label) {
  assert.ok(isRecord(value), `${label} must be an object`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {unknown[]}
 */
function expectArray(value, label) {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function expectString(value, label) {
  if (typeof value !== "string") {
    assert.fail(`${label} must be a string`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string | null}
 */
function expectNullableString(value, label) {
  if (value === null) {
    return null;
  }
  return expectString(value, label);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function expectNumber(value, label) {
  if (typeof value !== "number") {
    assert.fail(`${label} must be a number`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {number | null}
 */
function expectNullableNumber(value, label) {
  if (value === null) {
    return null;
  }
  return expectNumber(value, label);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {boolean}
 */
function expectBoolean(value, label) {
  if (typeof value !== "boolean") {
    assert.fail(`${label} must be a boolean`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {CollectFunction}
 */
function parseCollectFunction(value) {
  const row = expectRecord(value, "function");
  return {
    name: expectString(row["name"], "function.name"),
    start_line: expectNumber(row["start_line"], "function.start_line"),
    end_line: expectNumber(row["end_line"], "function.end_line"),
    cyclomatic_complexity: expectNumber(row["cyclomatic_complexity"], "function.cyclomatic_complexity"),
    parameters: expectArray(row["parameters"], "function.parameters").map((item) => expectString(item, "parameter")),
    parameter_count: expectNumber(row["parameter_count"], "function.parameter_count"),
    nloc: expectNumber(row["nloc"], "function.nloc"),
  };
}

/**
 * @param {unknown} value
 * @returns {CollectFile}
 */
function parseCollectFile(value) {
  const row = expectRecord(value, "file");
  /** @type {CollectFile} */
  const file = {
    path: expectString(row["path"], "file.path"),
    status: expectString(row["status"], "file.status"),
    sha256: expectNullableString(row["sha256"], "file.sha256"),
    parser: expectNullableString(row["parser"], "file.parser"),
    bytes: expectNullableNumber(row["bytes"], "file.bytes"),
    lines: expectNullableNumber(row["lines"], "file.lines"),
    nloc: expectNullableNumber(row["nloc"], "file.nloc"),
    functions: expectArray(row["functions"], "file.functions").map(parseCollectFunction),
  };
  if (row["error"] !== undefined) {
    file.error = expectString(row["error"], "file.error");
  }
  return file;
}

/**
 * @param {unknown} raw
 * @returns {CollectEvidence}
 */
function parseEvidence(raw) {
  const record = expectRecord(raw, "evidence");
  const coverage = expectRecord(record["coverage"], "evidence.coverage");
  const rawStatuses = expectRecord(coverage["statuses"], "evidence.coverage.statuses");
  /** @type {Record<string, number>} */
  const statuses = {};
  for (const [key, value] of Object.entries(rawStatuses)) {
    statuses[key] = expectNumber(value, `evidence.coverage.statuses.${key}`);
  }
  return {
    root: expectString(record["root"], "evidence.root"),
    scopes: expectArray(record["scopes"], "evidence.scopes").map((item) => expectString(item, "scope")),
    inventory: expectString(record["inventory"], "evidence.inventory"),
    files: expectArray(record["files"], "evidence.files").map(parseCollectFile),
    exclusions: expectArray(record["exclusions"], "evidence.exclusions").map((item) => {
      const entry = expectRecord(item, "exclusion");
      return {
        path: expectString(entry["path"], "exclusion.path"),
        reason: expectString(entry["reason"], "exclusion.reason"),
      };
    }),
    inventory_errors: expectArray(record["inventory_errors"], "evidence.inventory_errors").map((item) => {
      const entry = expectRecord(item, "inventory_error");
      return {
        path: expectString(entry["path"], "inventory_error.path"),
        error: expectString(entry["error"], "inventory_error.error"),
      };
    }),
    coverage: {
      inventory_complete: expectBoolean(coverage["inventory_complete"], "evidence.coverage.inventory_complete"),
      functions: expectNumber(coverage["functions"], "evidence.coverage.functions"),
      statuses,
    },
  };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {boolean} [useGit]
 */
function fixture(t, useGit = false) {
  const temporary = realpathSync(mkdtempSync(path.join(os.tmpdir(), "code-smells-")));
  const root = path.join(temporary, "project");
  mkdirSync(root);
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  /**
   * @param {string} name
   * @param {string | Uint8Array} content
   */
  function write(name, content) {
    const filename = path.join(root, name);
    mkdirSync(path.dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  /**
   * @param {...string} args
   */
  function git(...args) {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  if (useGit) {
    git("init", "--quiet");
  }
  /**
   * @param {string[]} [args]
   * @param {string} [cwd]
   * @param {string} [output]
   */
  function run(args = [], cwd = root, output = path.join(temporary, "evidence.json")) {
    const result = spawnSync("uv", ["run", "--script", collector, ...args, "--output", output], {
      cwd,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    return { ...result, output };
  }
  /**
   * @param {string[]} [args]
   * @param {string} [cwd]
   * @returns {CollectEvidence}
   */
  function collect(args = [], cwd = root) {
    const result = run(args, cwd);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return parseEvidence(JSON.parse(readFileSync(result.output, "utf8")));
  }
  return { temporary, root, write, git, run, collect };
}

await test("Git inventory uses current bytes, retains ignored tracked files and explicit non-analysis statuses", (t) => {
  const f = fixture(t, true);
  f.write(".gitignore", "ignored/\n*.cache\n");
  f.write("src/current.py", "def old():\n    pass\n");
  f.write("src/deleted.py", "def removed():\n    pass\n");
  f.write("ignored/tracked.py", "def maintained():\n    return 1\n");
  f.git("add", "--force", ".");
  const current =
    "# Current working contents, not the index\n\ndef choose(value, fallback):\n    if value:\n        return value\n    return fallback\n\ndef tiny():\n    return 1\n";
  f.write("src/current.py", current);
  unlinkSync(path.join(f.root, "src/deleted.py"));
  f.write("ignored/skip.py", "def ignored():\n    pass\n");
  f.write("ignored.cache", "cached");
  f.write(".maintained/new.py", "def fresh():\n    return 2\n");
  f.write("odd\tname\n.py", "def unusual():\n    return 3\n");
  f.write("logic.hs", "identity x = x\n");
  f.write("binary.py", Buffer.from([0, 1, 2, 3]));
  f.write("undecodable.py", Buffer.from([0xff, 0xfe, 0xff]));
  writeFileSync(path.join(f.temporary, "external.py"), "def private_source():\n    pass\n");
  symlinkSync(path.join(f.temporary, "external.py"), path.join(f.root, "external.py"));
  symlinkSync(f.temporary, path.join(f.root, "external-directory"), "dir");
  symlinkSync("missing-target", path.join(f.root, "broken.py"));

  const evidence = f.collect();
  assert.equal(evidence.root, f.root);
  assert.deepEqual(evidence.scopes, ["."]);
  assert.equal(evidence.inventory, "git");
  const files = new Map(evidence.files.map((file) => [file.path, file]));
  assert.deepEqual(
    [...files.keys()].sort(compareStrings),
    [
      ".gitignore",
      ".maintained/new.py",
      "binary.py",
      "broken.py",
      "external-directory",
      "external.py",
      "ignored/tracked.py",
      "logic.hs",
      "odd\tname\n.py",
      "src/current.py",
      "src/deleted.py",
      "undecodable.py",
    ].sort(compareStrings),
  );
  const source = files.get("src/current.py");
  assert.ok(source !== undefined);
  assert.equal(source.sha256, createHash("sha256").update(current).digest("hex"));
  assert.equal(source.bytes, Buffer.byteLength(current));
  assert.equal(source.lines, 9);
  assert.equal(source.nloc, 6);
  assert.deepEqual(
    source.functions.map((fn) => ({
      name: fn.name,
      start: fn.start_line,
      end: fn.end_line,
      ccn: fn.cyclomatic_complexity,
      parameters: fn.parameters,
      parameterCount: fn.parameter_count,
      nloc: fn.nloc,
    })),
    [
      { name: "choose", start: 3, end: 6, ccn: 2, parameters: ["value", "fallback"], parameterCount: 2, nloc: 4 },
      { name: "tiny", start: 8, end: 9, ccn: 1, parameters: [], parameterCount: 0, nloc: 2 },
    ],
  );
  assert.equal(files.get("src/deleted.py")?.status, "deleted");
  assert.equal(files.get("ignored/tracked.py")?.status, "analyzed");
  assert.equal(files.get("logic.hs")?.status, "unsupported");
  assert.equal(files.get("logic.hs")?.parser, null);
  assert.equal(files.get("logic.hs")?.lines, 1);
  assert.equal(files.get("binary.py")?.status, "binary");
  assert.equal(files.get("undecodable.py")?.status, "decode_error");
  for (const name of ["external.py", "external-directory", "broken.py"]) {
    assert.equal(files.get(name)?.status, "symlink");
    assert.equal(files.get(name)?.sha256, null);
    assert.deepEqual(files.get(name)?.functions, []);
  }
  assert.ok(
    evidence.exclusions.some(({ path: name, reason }) => name === "ignored/skip.py" && reason === "git_ignored"),
  );
  assert.ok(evidence.exclusions.some(({ path: name, reason }) => name === ".git" && reason === "git_metadata"));
  assert.equal(evidence.coverage.inventory_complete, true);
  assert.equal(evidence.coverage.functions, 5);
  assert.equal(evidence.coverage.statuses["analyzed"], 4);
  assert.equal(readFileSync(path.join(f.root, "src/current.py"), "utf8"), current);
});

await test("default Git root and repeated scopes differ from an explicit subtree root", (t) => {
  const f = fixture(t, true);
  f.write("one/a.py", "def a():\n    pass\n");
  f.write("one/nested/b.py", "def b():\n    pass\n");
  f.write("two/c.py", "def c():\n    pass\n");
  const cwd = path.join(f.root, "one");
  const all = f.collect([], cwd);
  assert.equal(all.root, f.root);
  assert.equal(all.files.length, 3);

  const scoped = f.run(["--scope", "one/a.py", "--scope", "two"], cwd, path.join(f.temporary, "scoped.json"));
  assert.equal(scoped.status, 0, scoped.stderr);
  const selected = parseEvidence(JSON.parse(readFileSync(scoped.output, "utf8")));
  assert.deepEqual(selected.scopes, ["one/a.py", "two"]);
  assert.deepEqual(
    selected.files.map(({ path: name }) => name),
    ["one/a.py", "two/c.py"],
  );

  const subtree = f.run(["--root", cwd], f.root, path.join(f.temporary, "subtree.json"));
  assert.equal(subtree.status, 0, subtree.stderr);
  const subEvidence = parseEvidence(JSON.parse(readFileSync(subtree.output, "utf8")));
  assert.equal(subEvidence.root, cwd);
  assert.deepEqual(
    subEvidence.files.map(({ path: name }) => name),
    ["a.py", "nested/b.py"],
  );
});

await test("a scope inside a tracked submodule retains its unexpanded repository boundary", (t) => {
  const f = fixture(t, true);
  f.write("packages/module/src/logic.py", "def maintained():\n    return 1\n");
  f.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},packages/module`);
  const evidence = f.collect(["--scope", "packages/module/src"]);
  assert.deepEqual(evidence.scopes, ["packages/module/src"]);
  assert.deepEqual(
    evidence.files.map(({ path: name, status }) => ({ path: name, status })),
    [{ path: "packages/module", status: "submodule" }],
  );
  assert.equal(evidence.coverage.inventory_complete, false);
  assert.equal(evidence.coverage.functions, 0, "The parent must expand the recorded repository separately");
});

await test("non-Git traversal honors nested ignore rules, negation and hidden maintained sources", (t) => {
  const f = fixture(t);
  f.write(".gitignore", "ignored/\n*.tmp\nsrc/*.py\n!src/keep.py\n");
  f.write("src/.gitignore", "!local.py\n/nested-only/\n");
  f.write("src/keep.py", "def keep():\n    pass\n");
  f.write("src/local.py", "def local():\n    pass\n");
  f.write("src/excluded.py", "def excluded():\n    pass\n");
  f.write("src/nested-only/excluded.py", "def excluded():\n    pass\n");
  f.write("elsewhere/nested-only/kept.py", "def kept():\n    pass\n");
  f.write(".hidden/tool.py", "def hidden():\n    pass\n");
  f.write("ignored/.gitignore", "!secret.py\n");
  f.write("ignored/secret.py", "def ignored_parent():\n    pass\n");
  f.write("notes.tmp", "ignored");
  f.write("nested/.git/config", "never read metadata");
  f.write("nested/source.py", "def source():\n    pass\n");

  const evidence = f.collect();
  assert.equal(evidence.root, f.root);
  assert.equal(evidence.inventory, "filesystem");
  assert.deepEqual(
    evidence.files.map(({ path: name }) => name),
    [
      ".gitignore",
      ".hidden/tool.py",
      "elsewhere/nested-only/kept.py",
      "nested/source.py",
      "src/.gitignore",
      "src/keep.py",
      "src/local.py",
    ],
  );
  assert.ok(evidence.exclusions.some(({ path: name, reason }) => name === "nested/.git" && reason === "git_metadata"));
  assert.ok(evidence.exclusions.some(({ path: name }) => name === "ignored/"));
  assert.equal(evidence.coverage.functions, 5);
});

await test("collection retains all simple functions and files, including a large source file", (t) => {
  const f = fixture(t);
  const names = Array.from({ length: 1201 }, (_, i) => `small_${i}`);
  const functions = names.map((name) => `def ${name}():\n    return 1\n`).join("\n");
  const large = `# ${"large comment ".repeat(100000)}\n${functions}`;
  f.write("large.py", large);
  for (let i = 0; i < 151; i++) {
    f.write(`src/file-${i}.py`, `def member_${i}():\n    pass\n`);
  }
  const evidence = f.collect();
  assert.equal(evidence.files.length, 152);
  const source = evidence.files.find(({ path: name }) => name === "large.py");
  assert.ok(source !== undefined);
  assert.equal(source.bytes, Buffer.byteLength(large));
  assert.equal(source.sha256, createHash("sha256").update(large).digest("hex"));
  assert.deepEqual(
    source.functions.map(({ name }) => name),
    names,
  );
  assert.ok(source.functions.every(({ cyclomatic_complexity: ccn }) => ccn === 1));
  assert.equal(evidence.coverage.functions, 1352);
  assert.equal(evidence.coverage.statuses["analyzed"], 152);
});

await test("invalid scopes and unsafe evidence paths fail without replacing existing data", (t) => {
  const f = fixture(t, true);
  f.write("src/a.py", "def a():\n    pass\n");
  const cases = [
    { args: ["--scope", "missing"], error: /Scope does not exist/ },
    { args: ["--scope", "../outside"], error: /Scope is outside root/ },
    { args: ["--scope", ".git"], error: /Scope is Git metadata/ },
    { args: ["--root", "missing"], error: /Root is not a directory/ },
    { args: [], output: path.join(f.root, "new.json"), error: /outside the source scopes/ },
    { args: [], output: path.join(f.temporary, "missing", "new.json"), error: /Output parent does not exist/ },
  ];
  symlinkSync(f.temporary, path.join(f.root, "escape"), "dir");
  cases.push({ args: ["--scope", "escape/project/src/a.py"], error: /Scope traverses a symlink/ });
  const stable = path.join(f.temporary, "stable.json");
  writeFileSync(stable, "previous evidence");
  cases.push({ args: [], output: stable, error: /Output already exists/ });
  cases.push({ args: [], output: path.join(f.root, "src/a.py"), error: /Output already exists/ });
  symlinkSync(stable, path.join(f.temporary, "alias.json"));
  cases.push({ args: [], output: path.join(f.temporary, "alias.json"), error: /Output already exists/ });
  for (const [index, { args, output = path.join(f.temporary, `failed-${index}.json`), error }] of cases.entries()) {
    const result = f.run(args, f.root, output);
    assert.notEqual(result.status, 0, `${args.join(",")}: ${result.stdout}`);
    assert.match(result.stderr, error);
    if (output !== stable && !output.endsWith("a.py") && !output.endsWith("alias.json")) {
      assert.equal(existsSync(output), false);
    }
  }
  assert.equal(readFileSync(stable, "utf8"), "previous evidence");
  assert.equal(readFileSync(path.join(f.root, "src/a.py"), "utf8"), "def a():\n    pass\n");
  assert.equal(existsSync(path.join(f.root, "evidence.json")), false);

  const inside = path.join(f.root, "evidence.json");
  const scoped = f.run(["--scope", "src"], f.root, inside);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.deepEqual(
    parseEvidence(JSON.parse(readFileSync(inside, "utf8"))).files.map(({ path: name }) => name),
    ["src/a.py"],
  );
});

await test("help runs under plain Python without third-party dependencies", () => {
  const result = spawnSync("python3", [collector, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /usage: collect\.py/);
  assert.equal(result.stderr, "");
});

await test("Git skip-worktree files are reported as absent from the checkout, not deleted", (t) => {
  const f = fixture(t, true);
  f.write("src/kept.py", "def kept():\n    pass\n");
  f.write("src/sparse.py", "def sparse():\n    pass\n");
  f.git("add", ".");
  f.git("update-index", "--skip-worktree", "src/sparse.py");
  unlinkSync(path.join(f.root, "src/sparse.py"));
  const evidence = f.collect();
  const files = new Map(evidence.files.map((file) => [file.path, file]));
  assert.equal(files.get("src/sparse.py")?.status, "skip_worktree");
  assert.equal(files.get("src/sparse.py")?.error, undefined);
  assert.equal(files.get("src/kept.py")?.status, "analyzed");
  assert.equal(evidence.coverage.inventory_complete, false);
});

await test("scopes match on-disk casing on case-insensitive filesystems", (t) => {
  const f = fixture(t, true);
  f.write("Src/Deep/A.py", "def a():\n    pass\n");
  f.git("add", ".");
  const probe = path.join(f.temporary, "CaseProbe");
  writeFileSync(probe, "");
  const caseInsensitive = existsSync(path.join(f.temporary, "caseprobe"));
  unlinkSync(probe);
  if (!caseInsensitive) {
    t.skip("filesystem is case-sensitive");
    return;
  }
  const result = f.run(["--scope", "src/deep/a.py"], f.root, path.join(f.temporary, "case.json"));
  assert.equal(result.status, 0, result.stderr);
  const evidence = parseEvidence(JSON.parse(readFileSync(result.output, "utf8")));
  assert.deepEqual(evidence.scopes, ["Src/Deep/A.py"]);
  assert.deepEqual(
    evidence.files.map(({ path: name }) => name),
    ["Src/Deep/A.py"],
  );

  const absolute = f.run(
    ["--scope", path.join(f.root.toUpperCase(), "SRC", "DEEP", "A.PY")],
    f.root,
    path.join(f.temporary, "absolute-case.json"),
  );
  assert.equal(absolute.status, 0, absolute.stderr);
  const absoluteEvidence = parseEvidence(JSON.parse(readFileSync(absolute.output, "utf8")));
  assert.deepEqual(absoluteEvidence.scopes, ["Src/Deep/A.py"]);
  assert.deepEqual(
    absoluteEvidence.files.map(({ path: name }) => name),
    ["Src/Deep/A.py"],
  );

  const insideWrongCase = f.run([], f.root, path.join(f.root.toUpperCase(), "inside.json"));
  assert.notEqual(insideWrongCase.status, 0);
  assert.match(insideWrongCase.stderr, /outside the source scopes/);
  assert.equal(existsSync(path.join(f.root, "inside.json")), false);
});

await test(
  "unreadable files are explicit coverage gaps while accessible siblings still receive metrics",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  (t) => {
    const f = fixture(t);
    f.write("unreadable.py", "def inaccessible():\n    pass\n");
    f.write("good.py", "def accessible():\n    pass\n");
    f.write("private/child.py", "def hidden_by_permissions():\n    pass\n");
    const unreadable = path.join(f.root, "unreadable.py");
    const privateDirectory = path.join(f.root, "private");
    chmodSync(unreadable, 0);
    chmodSync(privateDirectory, 0);
    try {
      const evidence = f.collect();
      const failure = evidence.files.find(({ path: name }) => name === "unreadable.py");
      assert.ok(failure !== undefined);
      assert.equal(failure.status, "unreadable");
      assert.match(expectString(failure.error, "failure.error"), /Permission denied/);
      assert.equal(failure.sha256, null);
      assert.equal(evidence.coverage.statuses["unreadable"], 1);
      assert.equal(evidence.coverage.functions, 1);
      assert.equal(evidence.coverage.inventory_complete, false);
      assert.equal(evidence.inventory_errors.length, 1);
      const inventoryError = evidence.inventory_errors[0];
      assert.ok(inventoryError !== undefined);
      assert.equal(inventoryError.path, "private");
      assert.match(inventoryError.error, /Permission denied/);
    } finally {
      chmodSync(unreadable, 0o600);
      chmodSync(privateDirectory, 0o700);
    }
  },
);
