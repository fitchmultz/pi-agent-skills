import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { windowsInvocation } from "../skills/code-smells/scripts/structure.mjs";
import { parseJson } from "../test-support/source-files.mjs";
import { fixture, record, rows } from "./fixtures/code-smells.mjs";

const structureScript = fileURLToPath(new URL("../skills/code-smells/scripts/structure.mjs", import.meta.url));

await test("Windows runs npm through Node without shell expansion", (t) => {
  const f = fixture(t);
  const npmCli = join(f.directory, "npm-cli.js");
  writeFileSync(npmCli, "console.log(JSON.stringify(process.argv.slice(2)));");
  t.mock.property(process, "env", { ...process.env, npm_execpath: npmCli });
  const args = ["install", "--prefix", String.raw`C:\R&D\%PATH% !tools!`];
  const { executable, argv, options } = windowsInvocation("npm", args);
  const result = spawnSync(executable, argv, { ...options, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseJson(result.stdout), args);
});

await test("Windows batch invocation passes literal paths and empty PMD options via env", () => {
  const directory = String.raw`C:\R&D\%PATH% !tools!`;
  const { argv, options } = windowsInvocation("pmd", [directory, "--skip-blocks-pattern", ""]);
  assert.ok(argv.includes("/v:off"));
  assert.equal(argv.at(-1), '"pmd.bat %CODE_SMELLS_ARGS%"');
  assert.equal(options.env?.["CODE_SMELLS_ARGS"], `"${directory}" "--skip-blocks-pattern" ""`);
  for (const invalid of ['a"b', "a\rb", "a\nb"]) {
    assert.throws(() => windowsInvocation("pmd", [invalid]), /quotes or line breaks/);
  }
});

await test("CLI help prints usage without requiring inventory or output flags", () => {
  const help = spawnSync(process.execPath, [structureScript, "-h"], { encoding: "utf8" });
  assert.ifError(help.error);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node structure\.mjs/);
  assert.equal(help.stderr, "");
});

await test("CLI completes cleanly and excludes docs and config files from coverage gaps", (t) => {
  const f = fixture(t, {
    "index.js": "export const ok = 1;\n",
    "README.md": "# Project\n",
    "package.json": '{"name":"fixture"}\n',
    ".github/workflows/ci.yml": "name: ci\n",
    ".gitignore": "node_modules\n",
  });
  f.writeInventory();

  const report = f.analyze(0);
  const graph = record(report["graph"]);
  const duplicates = record(report["duplicates"]);
  assert.equal(report["status"], "complete");
  assert.equal(record(graph["coverage"])["nodes"], 1);
  assert.deepEqual(graph["unsupported"], []);
  assert.deepEqual(duplicates["unsupported"], []);
  assert.deepEqual(rows(duplicates["groups"])[0]?.["missing"], []);
});

await test("CLI rejects unsafe outputs, invalid tools dirs, and escaping inventory paths", async (t) => {
  for (const kind of /** @type {const} */ (["existing-output", "tools-file", "escaping-path"])) {
    await t.test(kind, (subtest) => {
      const f = fixture(subtest, { "valid.js": "export const stable = 42;\n" });

      if (kind === "existing-output") {
        f.writeInventory();
        const existing = join(f.directory, "existing");
        mkdirSync(existing);
        writeFileSync(join(existing, "structure.json"), "valuable existing report");
        const result = f.runStructure([], existing);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /already exists/);
        assert.doesNotMatch(result.stderr, /EEXIST/);
        assert.equal(readFileSync(join(existing, "structure.json"), "utf8"), "valuable existing report");
        assert.deepEqual(readdirSync(existing), ["structure.json"]);
        return;
      }

      if (kind === "tools-file") {
        f.writeInventory();
        const toolsFile = join(f.directory, "tools-file");
        writeFileSync(toolsFile, "not a directory\n");
        const output = join(f.directory, "failed-setup");
        const result = f.runStructure([], output, toolsFile);
        assert.equal(result.status, 1);
        assert.equal(existsSync(output), false);
        return;
      }

      f.writeInventory({ "valid.js": { path: "../outside.js" } });
      const output = join(f.directory, "escape");
      const result = f.runStructure([], output);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Invalid or duplicate inventory path/);
      assert.equal(existsSync(output), false);
    });
  }
});

await test("CLI flags stale source hashes as input errors", (t) => {
  const f = fixture(t, { "valid.js": "export const stable = 42;\n" });
  f.writeInventory();
  f.write("valid.js", "export const changed = 99;\n");

  const report = f.analyze(2);
  const staleFile = rows(report["files"])[0];
  assert.ok(staleFile !== undefined);
  assert.equal(staleFile["status"], "input_error");
  assert.ok(typeof staleFile["error"] === "string");
  assert.match(staleFile["error"], /hash differs/);
  assert.equal(record(report["coverage"])["ready"], 0);
});

await test("CLI applies platform path rules to backslashes in inventory paths", (t) => {
  if (process.platform === "win32") {
    const f = fixture(t, { "valid.js": "export const value = 1;\n" });
    f.writeInventory({ "valid.js": { path: "..\\outside.js" } });
    const output = join(f.directory, "backslash");
    const result = f.runStructure([], output);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid or duplicate inventory path/);
    assert.equal(existsSync(output), false);
    return;
  }

  const f = fixture(t, { "a\\b.js": "export const value = 1;\n" });
  f.writeInventory();
  const report = f.analyze(0);
  assert.deepEqual(
    rows(report["files"]).map((file) => file["path"]),
    ["a\\b.js"],
  );
});
