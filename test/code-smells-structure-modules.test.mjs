import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixture, readEvidence, record, rows } from "./fixtures/code-smells.mjs";

await test("CLI resolves modern module extensions, script-mode CJS, AMD, bare imports, UTF-16, and language overrides", (t) => {
  const utf16Bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('import "./target.js";\n', "utf16le")]);
  const f = fixture(t, {
    "a.mts": 'import { b } from "./b.cts"; export const a = b;\n',
    "b.cts": 'import { a } from "./a.mts"; export const b = a;\n',
    "ret.cjs": 'return require("./target.js");\n',
    "topreturn.js": 'return require("./target.js");\n',
    "with.js": 'with (globalThis) { require("./target.js"); }\n',
    "target.js": 'require("./ret.cjs");\n',
    "shadowed.js": "export const value = 1;\n",
    "importer.js": 'import "shadowed";\n',
    "amd.js": 'define(["modules/util"], function (util) { return util; });\n',
    "modules/util.js": 'define(["amd"], function (amd) { return amd; });\n',
    ".env.js": 'import "./target.js";\n',
    "example.mdx": 'import Target from "./target.js";\n\n<Target />\n',
    "UPPER.JS": 'import "./target.js";\n',
    "HEADER.H": "int bill(int price) { return price; }\n",
    "utf16.js": utf16Bytes,
  });
  f.writeInventory({ "utf16.js": { encoding: "utf-16" } });

  const report = f.analyze(2, ["--cpd-language", "H=cpp"]);
  const graph = record(report["graph"]);
  const adjacency = record(graph["graph"]);
  assert.equal(graph["status"], "partial");
  assert.deepEqual(graph["parseErrors"], []);
  assert.deepEqual(graph["unresolvedImports"], [{ path: "importer.js", specifier: "shadowed" }]);
  for (const [source, expected] of /** @type {const} */ ([
    ["a.mts", ["b.cts"]],
    ["b.cts", ["a.mts"]],
    ["ret.cjs", ["target.js"]],
    ["topreturn.js", ["target.js"]],
    ["with.js", ["target.js"]],
    ["amd.js", ["modules/util.js"]],
    ["modules/util.js", ["amd.js"]],
    [".env.js", ["target.js"]],
    ["UPPER.JS", ["target.js"]],
    ["utf16.js", ["target.js"]],
  ])) {
    assert.deepEqual(adjacency[source], expected, source);
  }
  assert.deepEqual(
    rows(graph["unsupported"]).map((entry) => entry["path"]),
    ["example.mdx", "HEADER.H"],
  );

  const duplicates = record(report["duplicates"]);
  const groups = rows(duplicates["groups"]);
  for (const [language, expectedFiles] of /** @type {const} */ ([
    ["typescript", ["a.mts", "b.cts"]],
    ["ecmascript", [".env.js", "UPPER.JS", "utf16.js"]],
    ["cpp", ["HEADER.H"]],
  ])) {
    const group = groups.find((candidate) => candidate["language"] === language);
    assert.ok(group !== undefined, `${language}: group missing`);
    const groupFiles = new Set(rows(group["files"]).map((file) => file["path"]));
    for (const filename of expectedFiles) {
      assert.ok(groupFiles.has(filename), `${language}: missing ${filename}`);
    }
  }
  assert.ok(rows(duplicates["unsupported"]).some((entry) => entry["path"] === "example.mdx"));
});

await test("CLI reports tsconfig diagnostics and applies base resolver settings", async (t) => {
  const f = fixture(t, {
    "index.ts": 'import "@app/config";\n',
    "config.ts": "export const value = 1;\n",
    "config.native.ts": 'import "./index";\n',
  });
  f.writeInventory();
  const tsconfig = join(f.root, "tsconfig.json");
  writeFileSync(
    tsconfig,
    JSON.stringify({ extends: "./base.json", compilerOptions: { paths: { "@app/*": ["./*"] } } }),
  );

  await t.test("missing explicit tsconfig", () => {
    const output = join(f.directory, "missing-tsconfig");
    const result = f.runStructure(["--tsconfig", join(f.directory, "missing.json")], output);
    assert.equal(result.status, 2, result.stderr);
    const graph = record(readEvidence(join(output, "structure.json"))["graph"]);
    assert.match(String(rows(graph["parseErrors"])[0]?.["error"]), /missing\.json/);
  });

  await t.test("missing extended base keeps fallback resolution and flags diagnostic", () => {
    const output = join(f.directory, "missing-base");
    const result = f.runStructure(["--tsconfig", tsconfig], output);
    assert.equal(result.status, 2, result.stderr);
    const graph = record(readEvidence(join(output, "structure.json"))["graph"]);
    assert.deepEqual(record(graph["graph"])["index.ts"], ["config.ts"]);
    assert.match(String(rows(graph["parseErrors"])[0]?.["error"]), /base\.json/);
  });

  await t.test("present extended base applies moduleSuffixes and detects cycle", () => {
    writeFileSync(join(f.root, "base.json"), JSON.stringify({ compilerOptions: { moduleSuffixes: [".native", ""] } }));
    const output = join(f.directory, "valid-base");
    const result = f.runStructure(["--tsconfig", tsconfig], output);
    assert.equal(result.status, 0, result.stderr);
    const graph = record(readEvidence(join(output, "structure.json"))["graph"]);
    assert.deepEqual(record(graph["graph"])["index.ts"], ["config.native.ts"]);
    assert.equal(rows(graph["cyclicComponents"]).length, 1);
  });
});
