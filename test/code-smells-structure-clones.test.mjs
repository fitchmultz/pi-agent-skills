import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { compareStrings } from "../test-support/source-files.mjs";
import { fixture, readEvidence, record, rows } from "./fixtures/code-smells.mjs";

const implementations = {
  js: "function bill(items) {\n let total = 0;\n for (const item of items) {\n  if (item.active) total += item.price;\n }\n return total;\n}\n",
  ts: "function bill(items: any[]) {\n let total = 0;\n for (const item of items) {\n  if (item.active) total += item.price;\n }\n return total;\n}\n",
  py: "def bill(items):\n    total = 0\n    for item in items:\n        if item.active:\n            total += item.price\n    return total\n",
  rs: "fn bill(items: &[Item]) -> i32 {\n let mut total = 0;\n for item in items {\n  if item.active { total += item.price; }\n }\n total\n}\n",
  cpp: "#if 0\nint bill(int price) {\n int total = 0;\n if (price > 0) {\n  total += price;\n }\n return total;\n}\n#endif\n",
};

/**
 * @param {Record<string, unknown>} group
 * @param {string} reportDir
 * @param {string} language
 * @param {string[]} expectedFiles
 */
function assertCloneGroup(group, reportDir, language, expectedFiles) {
  assert.ok(
    rows(group["duplications"]).some(
      (duplication) =>
        Number(duplication["lines"]) >= 6 &&
        expectedFiles.every((filename) => rows(duplication["file"]).some((file) => file["path"] === filename)),
    ),
    `${language}: all full implementation occurrences must survive`,
  );
  const analyzed = rows(group["files"]);
  for (const filename of expectedFiles) {
    assert.ok(
      analyzed.some((file) => file["path"] === filename && Number(file["totalNumberOfTokens"]) > 0),
      filename,
    );
  }
  const xmlPath = group["report"];
  assert.ok(typeof xmlPath === "string");
  assert.ok(readFileSync(join(reportDir, xmlPath), "utf8").includes("<pmd-cpd"));
  assert.ok(typeof group["pmdVersion"] === "string");
  assert.match(group["pmdVersion"], /^\d+\.\d+\.\d+/);
}

await test("CLI keeps large files, every clone occurrence, languages, unusual paths, hashbangs, and CPD errors", (t) => {
  const unusualPython = process.platform === "win32" ? "comma,dir/ leading name.py" : "comma,dir/ leading\nname.py";
  /** @type {Record<string, string>} */
  const sources = {};
  for (const [extension, source] of Object.entries(implementations)) {
    for (const name of ["one", "two", "three", "four"]) {
      sources[`${name}.${extension}`] = source;
    }
  }
  sources[unusualPython] = implementations.py;
  sources["large.js"] = `//${"padding".repeat(160_000)}\n${implementations.js}`;
  sources["cli.mjs"] = `#!/usr/bin/env node\n${implementations.js}`;
  sources["suppressed.js"] = "// CPD-OFF\nconst secret = 420;\n// CPD-ON\n";
  sources["bad.py"] = 'def broken():\n    """unterminated\n';
  sources["widget.tsx"] = "export const Widget = () => <div />;\n";
  sources["ambiguous.h"] = "int example();\n";

  const f = fixture(t, sources);
  // A metrics-parser gap is not an exclusion from other supported analyses.
  const files = f.writeInventory({ "one.rs": { status: "unsupported" } });

  const report = f.analyze(2);
  const clones = record(report["duplicates"]);
  const groups = rows(clones["groups"]);
  assert.equal(clones["status"], "partial");
  assert.deepEqual(groups.map((group) => String(group["language"])).sort(compareStrings), [
    "cpp",
    "ecmascript",
    "python",
    "rust",
    "typescript",
  ]);

  for (const [extension, language] of /** @type {const} */ ([
    ["js", "ecmascript"],
    ["ts", "typescript"],
    ["py", "python"],
    ["rs", "rust"],
    ["cpp", "cpp"],
  ])) {
    const group = groups.find((candidate) => candidate["language"] === language);
    assert.ok(group !== undefined, `${language}: group missing`);
    const expected = ["one", "two", "three", "four"].map((name) => `${name}.${extension}`);
    if (extension === "js") {
      expected.push("large.js", "cli.mjs");
    }
    if (extension === "py") {
      expected.push(unusualPython);
    }
    assertCloneGroup(group, f.reportDir, language, expected);
  }

  const js = groups.find((group) => group["language"] === "ecmascript");
  assert.ok(js !== undefined);
  assert.equal(js["status"], "complete");
  assert.ok(
    rows(js["duplications"]).some((group) =>
      rows(group["file"]).some((file) => file["path"] === "cli.mjs" && file["line"] === "2" && file["endline"] === "8"),
    ),
  );
  const manifestRelPath = js["manifest"];
  assert.ok(typeof manifestRelPath === "string");
  const normalized = Object.values(readEvidence(join(f.reportDir, manifestRelPath)))
    .map(record)
    .filter((entry) => "hashbangAsComment" in entry);
  assert.deepEqual(
    normalized.map((entry) => entry["path"]),
    ["cli.mjs"],
  );
  const cliFile = files.find((file) => file.path === "cli.mjs");
  assert.ok(cliFile !== undefined);
  assert.equal(normalized[0]?.["sha256"], cliFile.sha256);
  assert.equal(readFileSync(join(f.root, "cli.mjs"), "utf8"), sources["cli.mjs"]);

  const python = groups.find((group) => group["language"] === "python");
  assert.ok(python !== undefined);
  assert.equal(record(python["command"])["exitCode"], 5);
  assert.ok(rows(python["errors"]).some((error) => error["filename"] === "bad.py"));
  assert.deepEqual(python["missing"], ["bad.py"]);

  const unsupported = rows(clones["unsupported"]);
  assert.ok(unsupported.some((file) => file["path"] === "widget.tsx" && file["reason"] === "unsupported_cpd_language"));
  assert.ok(unsupported.some((file) => file["path"] === "ambiguous.h" && file["reason"] === "ambiguous_cpd_language"));
  assert.deepEqual(clones["suppressionMarkers"], [
    { path: "suppressed.js", line: 1, marker: "CPD-OFF" },
    { path: "suppressed.js", line: 3, marker: "CPD-ON" },
  ]);

  const coverage = record(clones["coverage"]);
  assert.equal(coverage["analyzed"], files.length - 3);
  assert.equal(coverage["errors"], 1);
  assert.ok(typeof coverage["cloneGroups"] === "number" && coverage["cloneGroups"] > 4);

  const toolVersion = record(clones["tool"])["version"];
  assert.ok(typeof toolVersion === "string");
  assert.match(toolVersion, /^\d+\.\d+\.\d+/);
  assert.equal(toolVersion, groups[0]?.["pmdVersion"]);
});
