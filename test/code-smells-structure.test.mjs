import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("../skills/code-smells/scripts/structure.mjs", import.meta.url));
const temporary = mkdtempSync(path.join(os.tmpdir(), "code-smells-structure-test-"));
const tools = process.env.CODE_SMELLS_TOOLS_DIR ?? repoRoot;
after(() => rmSync(temporary, { recursive: true, force: true }));

/**
 * @typedef {{ path: string, sha256: string, status: string, encoding: string }} FixtureFile
 * @typedef {{ directory: string, root: string, inventory: string, files: FixtureFile[] }} StructureFixture
 * @typedef {{ path: string, error: string }} ParseErrorEntry
 * @typedef {{ path: string, reason: string }} UnsupportedEntry
 * @typedef {{ from: string, to: string }} GraphEdge
 * @typedef {{ members: string[], edges: GraphEdge[] }} CyclicComponent
 * @typedef {{
 *   status: string,
 *   graph: Record<string, string[]>,
 *   cyclicComponents: CyclicComponent[],
 *   parseErrors: ParseErrorEntry[],
 *   unresolvedImports: unknown,
 *   boundaryImports: unknown,
 *   unsupported: UnsupportedEntry[],
 *   coverage: Record<string, number>,
 * }} GraphReport
 * @typedef {{ path: string, totalNumberOfTokens: string | number }} CloneFileEntry
 * @typedef {{ path: string, line: string | number, endline: string | number }} DuplicationFileEntry
 * @typedef {{ lines: string | number, file: DuplicationFileEntry[] }} DuplicationEntry
 * @typedef {{ filename?: string }} CloneErrorEntry
 * @typedef {{
 *   language: string,
 *   status: string,
 *   command: { exitCode: number | null },
 *   report: string,
 *   manifest: string,
 *   files: CloneFileEntry[],
 *   duplications: DuplicationEntry[],
 *   errors: CloneErrorEntry[],
 *   missing: string[],
 *   pmdVersion: string,
 * }} DuplicateGroupReport
 * @typedef {{
 *   status: string,
 *   groups: DuplicateGroupReport[],
 *   unsupported: UnsupportedEntry[],
 *   suppressionMarkers: unknown,
 *   coverage: Record<string, number>,
 * }} DuplicatesReport
 * @typedef {{ path: string, status: string, error?: string }} StructureFileEntry
 * @typedef {{
 *   status: string,
 *   files: StructureFileEntry[],
 *   coverage: Record<string, number>,
 *   tools: { versions: Record<string, unknown> },
 *   graph: GraphReport,
 *   duplicates: DuplicatesReport,
 * }} StructureReport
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
  assert.equal(typeof value, "string", `${label} must be a string`);
  if (typeof value !== "string") {
    assert.fail(`${label} must be a string`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function expectNumber(value, label) {
  assert.equal(typeof value, "number", `${label} must be a number`);
  if (typeof value !== "number") {
    assert.fail(`${label} must be a number`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string | number}
 */
function expectStringOrNumber(value, label) {
  if (typeof value === "string" || typeof value === "number") {
    return value;
  }
  assert.fail(`${label} must be a string or number`);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, number>}
 */
function expectNumberMap(value, label) {
  const record = expectRecord(value, label);
  /** @type {Record<string, number>} */
  const out = {};
  for (const [key, entry] of Object.entries(record)) {
    out[key] = expectNumber(entry, `${label}.${key}`);
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {GraphReport}
 */
function parseGraphReport(raw) {
  const graph = expectRecord(raw, "report.graph");
  const rawAdj = expectRecord(graph.graph, "report.graph.graph");
  /** @type {Record<string, string[]>} */
  const adjacency = {};
  for (const [key, value] of Object.entries(rawAdj)) {
    adjacency[key] = expectArray(value, `graph.${key}`).map((item) => expectString(item, `graph.${key}[]`));
  }
  return {
    status: expectString(graph.status, "graph.status"),
    graph: adjacency,
    cyclicComponents: expectArray(graph.cyclicComponents, "graph.cyclicComponents").map((item) => {
      const group = expectRecord(item, "cyclicComponent");
      return {
        members: expectArray(group.members, "cyclicComponent.members").map((member) =>
          expectString(member, "cyclicComponent.member"),
        ),
        edges: expectArray(group.edges, "cyclicComponent.edges").map((edge) => {
          const entry = expectRecord(edge, "cyclicComponent.edge");
          return {
            from: expectString(entry.from, "edge.from"),
            to: expectString(entry.to, "edge.to"),
          };
        }),
      };
    }),
    parseErrors: expectArray(graph.parseErrors, "graph.parseErrors").map((item) => {
      const entry = expectRecord(item, "parseError");
      return {
        path: expectString(entry.path, "parseError.path"),
        error: expectString(entry.error, "parseError.error"),
      };
    }),
    unresolvedImports: expectArray(graph.unresolvedImports, "graph.unresolvedImports"),
    boundaryImports: expectArray(graph.boundaryImports, "graph.boundaryImports"),
    unsupported: expectArray(graph.unsupported, "graph.unsupported").map((item) => {
      const entry = expectRecord(item, "unsupported");
      return {
        path: expectString(entry.path, "unsupported.path"),
        reason: expectString(entry.reason, "unsupported.reason"),
      };
    }),
    coverage: expectNumberMap(graph.coverage, "graph.coverage"),
  };
}

/**
 * @param {unknown} raw
 * @returns {DuplicateGroupReport}
 */
function parseDuplicateGroup(raw) {
  const group = expectRecord(raw, "duplicateGroup");
  const command = expectRecord(group.command, "duplicateGroup.command");
  return {
    language: expectString(group.language, "duplicateGroup.language"),
    status: expectString(group.status, "duplicateGroup.status"),
    command: {
      exitCode: command.exitCode === null ? null : expectNumber(command.exitCode, "duplicateGroup.command.exitCode"),
    },
    report: expectString(group.report, "duplicateGroup.report"),
    manifest: expectString(group.manifest, "duplicateGroup.manifest"),
    files: expectArray(group.files, "duplicateGroup.files").map((item) => {
      const entry = expectRecord(item, "duplicateGroup.file");
      return {
        path: expectString(entry.path, "file.path"),
        totalNumberOfTokens: expectStringOrNumber(entry.totalNumberOfTokens, "file.totalNumberOfTokens"),
      };
    }),
    duplications: expectArray(group.duplications, "duplicateGroup.duplications").map((item) => {
      const dup = expectRecord(item, "duplication");
      return {
        lines: expectStringOrNumber(dup.lines, "duplication.lines"),
        file: expectArray(dup.file, "duplication.file").map((fileItem) => {
          const entry = expectRecord(fileItem, "duplication.file[]");
          return {
            path: expectString(entry.path, "duplication.file.path"),
            line: expectStringOrNumber(entry.line, "duplication.file.line"),
            endline: expectStringOrNumber(entry.endline, "duplication.file.endline"),
          };
        }),
      };
    }),
    errors: expectArray(group.errors, "duplicateGroup.errors").map((item) => {
      const entry = expectRecord(item, "duplicateGroup.error");
      /** @type {CloneErrorEntry} */
      const parsed = {};
      if (entry.filename !== undefined) {
        parsed.filename = expectString(entry.filename, "duplicateGroup.error.filename");
      }
      return parsed;
    }),
    missing: expectArray(group.missing, "duplicateGroup.missing").map((item) => expectString(item, "missing")),
    pmdVersion: expectString(group.pmdVersion, "duplicateGroup.pmdVersion"),
  };
}

/**
 * @param {unknown} raw
 * @returns {StructureReport}
 */
function parseStructureReport(raw) {
  const report = expectRecord(raw, "report");
  const toolsRecord = expectRecord(report.tools, "report.tools");
  const duplicates = expectRecord(report.duplicates, "report.duplicates");
  return {
    status: expectString(report.status, "report.status"),
    files: expectArray(report.files, "report.files").map((item) => {
      const entry = expectRecord(item, "report.file");
      /** @type {StructureFileEntry} */
      const parsed = {
        path: expectString(entry.path, "report.file.path"),
        status: expectString(entry.status, "report.file.status"),
      };
      if (entry.error !== undefined) {
        parsed.error = expectString(entry.error, "report.file.error");
      }
      return parsed;
    }),
    coverage: expectNumberMap(report.coverage, "report.coverage"),
    tools: { versions: expectRecord(toolsRecord.versions, "report.tools.versions") },
    graph: parseGraphReport(report.graph),
    duplicates: {
      status: expectString(duplicates.status, "duplicates.status"),
      groups: expectArray(duplicates.groups, "duplicates.groups").map(parseDuplicateGroup),
      unsupported: expectArray(duplicates.unsupported, "duplicates.unsupported").map((item) => {
        const entry = expectRecord(item, "duplicates.unsupported[]");
        return {
          path: expectString(entry.path, "unsupported.path"),
          reason: expectString(entry.reason, "unsupported.reason"),
        };
      }),
      suppressionMarkers: expectArray(duplicates.suppressionMarkers, "duplicates.suppressionMarkers"),
      coverage: expectNumberMap(duplicates.coverage, "duplicates.coverage"),
    },
  };
}

/**
 * @param {string} name
 * @param {Record<string, string>} sources
 * @returns {StructureFixture}
 */
function fixture(name, sources) {
  const directory = path.join(temporary, name);
  const root = path.join(directory, "source");
  mkdirSync(root, { recursive: true });
  const files = Object.entries(sources).map(([filename, source]) => {
    mkdirSync(path.dirname(path.join(root, filename)), { recursive: true });
    writeFileSync(path.join(root, filename), source);
    return {
      path: filename,
      sha256: createHash("sha256").update(source).digest("hex"),
      status: "analyzed",
      encoding: "utf-8",
    };
  });
  const inventory = path.join(directory, "inventory.json");
  writeFileSync(inventory, JSON.stringify({ root, scopes: ["."], files, coverage: { inventory_complete: true } }));
  return { directory, root, inventory, files };
}

/**
 * @param {StructureFixture} input
 * @param {string} [name]
 * @param {string[]} [extra]
 */
function collect(input, name = "report", extra = []) {
  const output = path.join(input.directory, name);
  const result = spawnSync(
    process.execPath,
    [script, "--inventory", input.inventory, "--output", output, "--tools-dir", tools, ...extra],
    { encoding: "utf8" },
  );
  return {
    ...result,
    output,
    report:
      result.status === 0 || result.status === 2
        ? parseStructureReport(JSON.parse(readFileSync(path.join(output, "structure.json"), "utf8")))
        : null,
  };
}

// Contract: source-attributed gaps must not turn malformed/unresolved modules into
// a clean graph; SCCs must retain all real members and edges, including aliases.
await test("CLI retains complete cyclic components and exposes parser/resolver gaps", () => {
  const input = fixture("graph", {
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
  writeFileSync(path.join(input.directory, "outside.ts"), "export const outside = 1;\n");
  const tsconfig = path.join(input.root, "tsconfig.json");
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } } }));
  const result = collect(input, "report", ["--tsconfig", tsconfig]);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.report !== null);
  const graph = result.report.graph;
  assert.equal(graph.status, "partial");
  const component = graph.cyclicComponents.find((group) => group.members.includes("a.ts"));
  assert.ok(component !== undefined);
  assert.deepEqual(component.members, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(component.edges.map(({ from, to }) => `${from}->${to}`).sort(compareStrings), [
    "a.ts->b.ts",
    "a.ts->c.ts",
    "b.ts->a.ts",
    "c.ts->b.ts",
  ]);
  assert.ok(graph.cyclicComponents.some((group) => group.members.length === 1 && group.members[0] === "self.cjs"));
  assert.ok(
    graph.cyclicComponents.some((group) => group.members.join(",") === "entry.js,node_modules_tools.js"),
    "Authored filenames containing node_modules must retain their dependency edges",
  );
  // A bare package must not become an edge to the similarly named local file.
  assert.deepEqual(graph.graph["esm.mjs"], ["self.cjs"]);
  assert.deepEqual(graph.graph["missing-package.mjs"], ["esm.mjs"]);
  assert.deepEqual(graph.graph["self.cjs"], ["entry.js", "self.cjs"]);
  assert.deepEqual(graph.parseErrors.map((file) => file.path).sort(compareStrings), ["bad.js", "bad.ts"]);
  assert.ok(graph.parseErrors.every((file) => file.error.length > 0));
  assert.deepEqual(graph.unresolvedImports, [
    { path: "self.cjs", specifier: "./missing.js" },
    { path: "esm.mjs", specifier: "./missing.js" },
    { path: "esm.mjs", specifier: "missing-package" },
    { path: "missing.ts", specifier: "./not-there" },
  ]);
  assert.deepEqual(graph.boundaryImports, [{ path: "outside.ts", specifier: "../outside", target: "../outside.ts" }]);
  assert.ok(!("../outside.ts" in graph.graph));
  assert.deepEqual(
    graph.unsupported.map((file) => file.path),
    ["other.py"],
  );
  assert.equal(graph.coverage.parseErrors, 2);
  assert.equal(graph.coverage.edges, 10);
  assert.ok(Boolean(result.report.tools.versions.precinct));
});

// Contract: no file-size or occurrence cap; cross-file lexical evidence is kept
// for every supported group, with lossless original paths and explicit coverage.
await test("CLI keeps large files, every clone occurrence, languages, unusual paths and CPD errors", () => {
  const implementations = {
    js: "function bill(items) {\n let total = 0;\n for (const item of items) {\n  if (item.active) total += item.price;\n }\n return total;\n}\n",
    ts: "function bill(items: any[]) {\n let total = 0;\n for (const item of items) {\n  if (item.active) total += item.price;\n }\n return total;\n}\n",
    py: "def bill(items):\n    total = 0\n    for item in items:\n        if item.active:\n            total += item.price\n    return total\n",
    rs: "fn bill(items: &[Item]) -> i32 {\n let mut total = 0;\n for item in items {\n  if item.active { total += item.price; }\n }\n total\n}\n",
    cpp: "#if 0\nint bill(int price) {\n int total = 0;\n if (price > 0) {\n  total += price;\n }\n return total;\n}\n#endif\n",
  };
  /** @type {Record<string, string>} */
  const sources = {};
  for (const [extension, source] of Object.entries(implementations)) {
    for (const name of ["one", "two", "three", "four"]) {
      sources[`${name}.${extension}`] = source;
    }
  }
  sources["comma,dir/ leading\nname.py"] = implementations.py;
  sources["large.js"] = `//${"padding".repeat(160_000)}\n${implementations.js}`;
  sources["cli.mjs"] = `#!/usr/bin/env node\n${implementations.js}`;
  sources["suppressed.js"] = "// CPD-OFF\nconst secret = 420;\n// CPD-ON\n";
  sources["bad.py"] = 'def broken():\n    """unterminated\n';
  sources["widget.tsx"] = "export const Widget = () => <div />;\n";
  sources["ambiguous.h"] = "int example();\n";
  const input = fixture("clones", sources);
  // A metrics-parser gap is not an exclusion from other supported analyses.
  const oneRs = input.files.find((file) => file.path === "one.rs");
  assert.ok(oneRs !== undefined);
  oneRs.status = "unsupported";
  writeFileSync(input.inventory, JSON.stringify({ root: input.root, scopes: ["."], files: input.files }));
  const result = collect(input);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.report !== null);
  const clones = result.report.duplicates;
  assert.equal(clones.status, "partial");
  assert.deepEqual(clones.groups.map((group) => group.language).sort(compareStrings), [
    "cpp",
    "ecmascript",
    "python",
    "rust",
    "typescript",
  ]);
  /** @type {Array<[string, string]>} */
  const languagePairs = [
    ["js", "ecmascript"],
    ["ts", "typescript"],
    ["py", "python"],
    ["rs", "rust"],
    ["cpp", "cpp"],
  ];
  for (const [extension, language] of languagePairs) {
    const group = clones.groups.find((candidate) => candidate.language === language);
    assert.ok(group !== undefined, `${language}: group missing`);
    const expected = ["one", "two", "three", "four"].map((name) => `${name}.${extension}`);
    if (extension === "js") {
      expected.push("large.js", "cli.mjs");
    }
    if (extension === "py") {
      expected.push("comma,dir/ leading\nname.py");
    }
    assert.ok(
      group.duplications.some(
        (duplication) =>
          Number(duplication.lines) >= 6 &&
          expected.every((filename) => duplication.file.some((file) => file.path === filename)),
      ),
      `${language}: all full implementation occurrences must survive`,
    );
    for (const filename of expected) {
      assert.ok(
        group.files.some((file) => file.path === filename && Number(file.totalNumberOfTokens) > 0),
        filename,
      );
    }
    assert.ok(readFileSync(path.join(result.output, group.report), "utf8").includes("<pmd-cpd"));
    assert.match(group.pmdVersion, /^\d+\.\d+\.\d+/);
  }
  const js = clones.groups.find((group) => group.language === "ecmascript");
  assert.ok(js !== undefined);
  assert.equal(js.status, "complete");
  assert.ok(
    js.duplications.some((group) =>
      group.file.some((file) => file.path === "cli.mjs" && file.line === "2" && file.endline === "8"),
    ),
  );
  const paths = expectRecord(JSON.parse(readFileSync(path.join(result.output, js.manifest), "utf8")), "js.manifest");
  const normalized = Object.values(paths)
    .map((entry) => expectRecord(entry, "manifest entry"))
    .filter((entry) => "hashbangAsComment" in entry);
  assert.deepEqual(
    normalized.map((entry) => expectString(entry.path, "entry.path")),
    ["cli.mjs"],
  );
  const firstNormalized = normalized[0];
  const cliFile = input.files.find((file) => file.path === "cli.mjs");
  assert.ok(firstNormalized !== undefined && cliFile !== undefined);
  assert.equal(firstNormalized.sha256, cliFile.sha256);
  assert.equal(readFileSync(path.join(input.root, "cli.mjs"), "utf8"), sources["cli.mjs"]);
  const python = clones.groups.find((group) => group.language === "python");
  assert.ok(python !== undefined);
  assert.equal(python.command.exitCode, 5);
  assert.ok(python.errors.some((error) => error.filename === "bad.py"));
  assert.deepEqual(python.missing, ["bad.py"]);
  assert.ok(
    clones.unsupported.some((file) => file.path === "widget.tsx" && file.reason === "unsupported_cpd_language"),
  );
  assert.ok(clones.unsupported.some((file) => file.path === "ambiguous.h" && file.reason === "ambiguous_cpd_language"));
  assert.deepEqual(clones.suppressionMarkers, [
    { path: "suppressed.js", line: 1, marker: "CPD-OFF" },
    { path: "suppressed.js", line: 3, marker: "CPD-ON" },
  ]);
  assert.equal(clones.coverage.analyzed, input.files.length - 3);
  assert.equal(clones.coverage.errors, 1);
  assert.ok((clones.coverage.cloneGroups ?? 0) > 4); // Trivial token groups were not screened away.
});

// Contract: an evidence invocation cannot replace prior reports or read a path
// outside its inventory root, and stale inventory hashes cannot certify new code.
await test("CLI preserves existing outputs and refuses stale or escaping inventory evidence", () => {
  const input = fixture("safety", { "valid.js": "export const stable = 42;\n" });
  const clean = collect(input, "clean");
  assert.equal(clean.status, 0, clean.stderr);
  assert.ok(clean.report !== null);
  assert.equal(clean.report.status, "complete");
  assert.deepEqual(clean.report.duplicates.groups[0]?.missing, []);
  assert.equal(clean.report.graph.coverage.nodes, 1);
  const existing = path.join(input.directory, "existing");
  mkdirSync(existing);
  writeFileSync(path.join(existing, "structure.json"), "valuable existing report");
  const collision = collect(input, "existing");
  assert.equal(collision.status, 1);
  assert.equal(readFileSync(path.join(existing, "structure.json"), "utf8"), "valuable existing report");
  assert.deepEqual(readdirSync(existing), ["structure.json"]);

  writeFileSync(path.join(input.root, "valid.js"), "export const changed = 99;\n");
  const stale = collect(input, "stale");
  assert.equal(stale.status, 2, stale.stderr);
  assert.ok(stale.report !== null);
  const staleFile = stale.report.files[0];
  assert.ok(staleFile !== undefined);
  assert.equal(staleFile.status, "input_error");
  assert.match(expectString(staleFile.error, "staleFile.error"), /hash differs/);
  assert.equal(stale.report.coverage.ready, 0);

  writeFileSync(
    input.inventory,
    JSON.stringify({ root: input.root, files: [{ ...input.files[0], path: "../outside.js" }] }),
  );
  const escape = collect(input, "escape");
  assert.equal(escape.status, 1);
  assert.match(escape.stderr, /Invalid or duplicate inventory path/);
  assert.ok(!readdirSync(input.directory).includes("escape"));
});
