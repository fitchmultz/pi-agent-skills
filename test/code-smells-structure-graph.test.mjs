import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { compareStrings } from "../test-support/source-files.mjs";
import { fixture, record, rows } from "./fixtures/code-smells.mjs";

await test("CLI retains complete cyclic components and exposes parser, resolver, and boundary gaps", (t) => {
  const f = fixture(t, {
    "a.ts": 'import { b } from "@/b"; import { c } from "./c"; export const a = b + c;\n',
    "b.ts": 'import { a } from "./a"; export const b = a;\n',
    "c.ts": 'import { b } from "./b"; export const c = b;\n',
    "self.cjs": 'require.main.require(name); require("./self.cjs"); require("./entry"); require("./missing.js");\n',
    "esm.mjs": 'import "./self.cjs"; import "./missing.js"; import "missing-package";\n',
    "missing-package.mjs": 'import("./esm.mjs");\n',
    "entry.js": 'import "./node_modules_tools.js";\n',
    "node_modules_tools.js": 'import "./entry.js";\n',
    "bad.ts": "import { broken syntax!!!;\n",
    "bad.js": "export function broken( {\n",
    "missing.ts": 'import "./not-there";\n',
    "outside.ts": 'import "../outside";\n',
    "other.py": "def valid():\n    return 7\n",
  });
  f.writeInventory();
  writeFileSync(join(f.directory, "outside.ts"), "export const outside = 1;\n");
  const tsconfig = join(f.root, "tsconfig.json");
  writeFileSync(tsconfig, JSON.stringify({ files: [], compilerOptions: { paths: { "@/*": ["./*"] } } }));

  const report = f.analyze(2, ["--tsconfig", tsconfig]);
  const graph = record(report["graph"]);
  const adjacency = record(graph["graph"]);
  const components = rows(graph["cyclicComponents"]);

  assert.equal(graph["status"], "partial");
  const aliasCycle = components.find((group) => Array.isArray(group["members"]) && group["members"].includes("a.ts"));
  assert.ok(aliasCycle !== undefined);
  assert.deepEqual(aliasCycle["members"], ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(
    rows(aliasCycle["edges"])
      .map((edge) => `${String(edge["from"])}->${String(edge["to"])}`)
      .sort(compareStrings),
    ["a.ts->b.ts", "a.ts->c.ts", "b.ts->a.ts", "c.ts->b.ts"],
  );
  assert.ok(
    components.some(
      (group) => Array.isArray(group["members"]) && group["members"].length === 1 && group["members"][0] === "self.cjs",
    ),
  );
  assert.ok(
    components.some(
      (group) => Array.isArray(group["members"]) && group["members"].join(",") === "entry.js,node_modules_tools.js",
    ),
    "Authored filenames containing node_modules must retain their dependency edges",
  );
  // A bare package must not become an edge to the similarly named local file.
  assert.deepEqual(adjacency["esm.mjs"], ["self.cjs"]);
  assert.deepEqual(adjacency["missing-package.mjs"], ["esm.mjs"]);
  assert.deepEqual(adjacency["self.cjs"], ["entry.js", "self.cjs"]);

  const parseErrors = rows(graph["parseErrors"]);
  assert.deepEqual(parseErrors.map((entry) => String(entry["path"])).sort(compareStrings), ["bad.js", "bad.ts"]);
  assert.ok(parseErrors.every((entry) => typeof entry["error"] === "string" && entry["error"].length > 0));
  assert.deepEqual(graph["unresolvedImports"], [
    { path: "self.cjs", specifier: "./missing.js" },
    { path: "esm.mjs", specifier: "./missing.js" },
    { path: "esm.mjs", specifier: "missing-package" },
    { path: "missing.ts", specifier: "./not-there" },
  ]);
  assert.deepEqual(graph["boundaryImports"], [
    { path: "outside.ts", specifier: "../outside", target: "../outside.ts" },
  ]);
  assert.equal("../outside.ts" in adjacency, false);
  assert.deepEqual(
    rows(graph["unsupported"]).map((entry) => entry["path"]),
    ["other.py"],
  );
  const coverage = record(graph["coverage"]);
  assert.equal(coverage["parseErrors"], 2);
  assert.equal(coverage["edges"], 10);
  const precinctVersion = record(record(report["tools"])["versions"])["precinct"];
  assert.ok(typeof precinctVersion === "string" && precinctVersion.length > 0);
});

await test("CLI computes strongly connected components iteratively for deep import chains", (t) => {
  const count = 1501;
  /** @type {Record<string, string>} */
  const sources = {};
  for (let index = 0; index < count; index += 1) {
    sources[`m${index}.js`] = index + 1 < count ? `import "./m${index + 1}.js";\n` : "export const end = true;\n";
  }
  const f = fixture(t, sources);
  f.writeInventory();

  const report = f.analyze(0);
  const graph = record(report["graph"]);
  const coverage = record(graph["coverage"]);
  assert.equal(coverage["nodes"], count);
  assert.equal(coverage["edges"], count - 1);
  assert.deepEqual(graph["cyclicComponents"], []);
});
