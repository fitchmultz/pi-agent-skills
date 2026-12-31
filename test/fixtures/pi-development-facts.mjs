import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { markdownLines, markdownStructure } from "../../evals/cases.mjs";
import { compareStrings, isRecord, parseJson } from "../../test-support/source-files.mjs";
import {
  companionDir,
  identifyHost,
  packageDir as installedPackageDir,
} from "../../test-support/verify-6cell-matrix.mjs";
import { repoRoot } from "./pi-development.mjs";

export const SKILL_DIR = "skills/pi-development";
export const SDK_PACKAGE = "@earendil-works/pi-coding-agent";
export const DURABLE_PACKAGE = "@earendil-works/pi-durable";
export const ROAM_PACKAGE = "@earendil-works/pi-roam";

// Written directly after the closing backtick of a code span, with no space. It states that official
// Pi does not have the last part of the span: the last name of a dotted path, or the heading of a
// documentation link. One marked mention marks the fact throughout that runtime's scope.
export const FORK_ONLY_MARK = "<!-- fork-only -->";

// The fork imports Durable and Chord helpers. Neither is part of the coding-agent API.
const codingDependencies = new Set([
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-codemode",
  "@earendil-works/pi-mcp",
  "@earendil-works/pi-schema",
  "@earendil-works/pi-telemetry",
  "typebox",
]);

/**
 * @typedef {"name" | "doc" | "schema" | "subpath"} FactKind
 * @typedef {{ kind: "subpath", key: string, packageName: string, subpath: string, text: string }} SubpathFact
 * @typedef {{ kind: "doc" | "schema" | "name", key: string, text: string }} GeneralFact
 * @typedef {SubpathFact | GeneralFact} RawFact
 * @typedef {"coding" | "durable" | "roam"} Scope
 * @typedef {RawFact & { scope: Scope, mentions: string[], marked: string[] }} SkillFact
 * @typedef {{ flavor: "official" | "fork", packageDir: string, version: string, title: string, selectedBy: string }} SelectedHost
 * @typedef {{
 *   name: string,
 *   version?: string,
 *   dependencies?: Record<string, string>,
 *   exports?: Record<string, unknown>,
 *   engines?: { node?: string },
 * }} PackageManifest
 * @typedef {{ dir: string, manifest: PackageManifest }} HostPackage
 * @typedef {{
 *   packages: Map<string, HostPackage>,
 *   declared: Set<string>,
 *   quoted: Set<string>,
 *   constants: Set<string>,
 *   settings: Set<string>,
 *   configuration: Set<string>,
 *   docs: Map<string, Set<string>>,
 *   schemaFiles: Set<string>,
 *   searched: Record<FactKind, string>,
 * }} HostFacts
 */

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function expectString(value, label) {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

/**
 * @param {unknown} raw
 * @param {string} file
 * @returns {PackageManifest}
 */
function parsePackageManifest(raw, file) {
  assert.ok(isRecord(raw), `${file} must contain a JSON object`);
  /** @type {PackageManifest} */
  const manifest = { name: expectString(raw["name"], `${file} name`) };
  if (typeof raw["version"] === "string") {
    manifest.version = raw["version"];
  }
  if (isRecord(raw["dependencies"])) {
    /** @type {Record<string, string>} */
    const dependencies = {};
    for (const [key, value] of Object.entries(raw["dependencies"])) {
      dependencies[key] = expectString(value, `${file} dependencies.${key}`);
    }
    manifest.dependencies = dependencies;
  }
  if (isRecord(raw["exports"])) {
    manifest.exports = raw["exports"];
  }
  if (isRecord(raw["engines"])) {
    /** @type {{ node?: string }} */
    const engines = {};
    if (typeof raw["engines"]["node"] === "string") {
      engines.node = raw["engines"]["node"];
    }
    manifest.engines = engines;
  }
  return manifest;
}

/**
 * @param {string} file
 * @returns {PackageManifest}
 */
function readManifest(file) {
  return parsePackageManifest(parseJson(readFileSync(file, "utf8")), file);
}

// The shared qualifier (scripts/qualify.mjs in fitchmultz/.github) sets PI_COMPAT_HOST to
// "official" or "fork" and PI_HOST_INDEX to that host's SDK. A plain `npm test` sets neither:
// the host is then the development SDK, which package.json pins to the stamp's official release.
/** @returns {SelectedHost} */
export function selectHost() {
  const given = process.env["PI_COMPAT_HOST"];
  const hasHostIndex = process.env["PI_HOST_INDEX"] !== undefined && process.env["PI_HOST_INDEX"] !== "";
  const flavor = given ?? (hasHostIndex ? undefined : "official");
  assert.ok(
    flavor === "official" || flavor === "fork",
    `PI_HOST_INDEX selects a host, so PI_COMPAT_HOST must say which one: "official" or "fork". It is ${JSON.stringify(given)}.`,
  );
  const hostIndex = process.env["PI_HOST_INDEX"];
  const index =
    hostIndex !== undefined && hostIndex !== "" ? pathToFileURL(hostIndex).href : import.meta.resolve(SDK_PACKAGE);
  const packageDir = realpathSync(fileURLToPath(new URL("..", index)));
  const manifestPath = path.join(packageDir, "package.json");
  const { version } = readManifest(manifestPath);
  assert.ok(version !== undefined, `${manifestPath} must declare a string version`);
  return {
    flavor,
    packageDir,
    version,
    title: `${flavor === "fork" ? "the fork" : "official Pi"} ${version}`,
    selectedBy:
      given !== undefined && given !== "" ? `PI_COMPAT_HOST=${given}` : "the development SDK of a plain local run",
  };
}

const commentFreePrinter = ts.createPrinter({ removeComments: true });

/**
 * @param {Scope} scope
 * @param {string} packageDir
 * @returns {HostFacts}
 */
export function readHost(scope, packageDir) {
  /** @type {Map<string, HostPackage>} */
  const packages = new Map();
  /** @param {string} dir */
  const visit = (dir) => {
    const manifest = readManifest(path.join(dir, "package.json"));
    if (packages.has(manifest.name)) {
      return;
    }
    packages.set(manifest.name, { dir, manifest });
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (scope === "coding" ? !codingDependencies.has(name) : !name.startsWith("@earendil-works/")) {
        continue;
      }
      const found = findPackageJSON(name, pathToFileURL(path.join(dir, "package.json")));
      assert.ok(found !== undefined, `${manifest.name} depends on ${name}, which is not installed beside ${dir}`);
      visit(realpathSync(path.dirname(found)));
    }
  };
  visit(packageDir);
  const expected = { coding: SDK_PACKAGE, durable: DURABLE_PACKAGE, roam: ROAM_PACKAGE }[scope];
  assert.ok(packages.has(expected), `Expected ${expected} in ${packageDir}`);

  /** @type {Set<string>} */
  const declared = new Set();
  /** @type {Set<string>} */
  const quoted = new Set();
  /** @type {Set<string>} */
  const constants = new Set();
  let declarationFiles = 0;
  let codeFiles = 0;
  for (const [name, { dir }] of packages) {
    const source = name === ROAM_PACKAGE ? path.join(dir, "dist") : dir;
    for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
      // Bundles repeat the modules beside them and add third-party code.
      if (/(^|[\\/])(node_modules|bundle|bun)[\\/]/.test(file)) {
        continue;
      }
      if (/\.d\.[mc]?ts$/.test(file)) {
        declarationFiles += 1;
        const text = readFileSync(path.join(source, file), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/(^|[^:])\/\/.*$/gm, "$1");
        for (const [found] of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
          declared.add(found);
        }
      } else if (/\.[mc]?js$/.test(file) && name.startsWith("@earendil-works/")) {
        // Code holds what declarations do not: tool names and wire values as whole quoted strings,
        // and environment variables and constants as upper-case identifiers.
        codeFiles += 1;
        const filePath = path.join(source, file);
        const text = commentFreePrinter.printFile(
          ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, false),
        );
        for (const [, , string, constant] of text.matchAll(
          /(?:\\?)(["'])([A-Za-z_]\w*)(?:\\?)\1|\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g,
        )) {
          if (string !== undefined && string !== "") {
            quoted.add(string);
          } else if (constant !== undefined && constant !== "") {
            constants.add(constant);
          }
        }
      }
    }
  }
  if (packages.has(SDK_PACKAGE)) {
    // config.js constructs `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR` from the package's piConfig.name.
    constants.add("PI_CODING_AGENT_DIR");
  }

  const schemaDir = path.join(packageDir, "schemas");
  const schemaFiles = existsSync(schemaDir)
    ? readdirSync(schemaDir).filter((file) => file.endsWith(".schema.json"))
    : [];
  /**
   * @param {string} file
   * @returns {Set<string>}
   */
  const propertyNames = (file) => {
    /** @type {Set<string>} */
    const names = new Set();
    /**
     * @param {unknown} value
     * @param {boolean} inProperties
     */
    const walk = (value, inProperties) => {
      if (value === null || typeof value !== "object") {
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        if (inProperties) {
          names.add(key);
        }
        walk(child, !inProperties && key === "properties");
      }
    };
    walk(parseJson(readFileSync(path.join(schemaDir, file), "utf8")), false);
    return names;
  };
  /** @type {Set<string>} */
  const settings = schemaFiles.includes("settings.schema.json") ? propertyNames("settings.schema.json") : new Set();
  const configuration = new Set(schemaFiles.flatMap((file) => [...propertyNames(file)]));

  const docsDir = path.join(packageDir, "docs");
  /** @type {Map<string, Set<string>>} */
  const docs = new Map(
    (existsSync(docsDir) ? readdirSync(docsDir) : [])
      .filter((file) => file.endsWith(".md"))
      .map((file) => [`docs/${file}`, markdownStructure(readFileSync(path.join(docsDir, file), "utf8")).headings]),
  );

  const searched = {
    name: `a name: as an identifier in ${declarationFiles} declaration files, or as a whole quoted string or an upper-case identifier in ${codeFiles} JavaScript files, of ${[...packages.keys()].join(", ")} (resolved from ${packageDir}); or as a property name in ${path.join(schemaDir, "*.schema.json")}`,
    doc: `a documentation file or heading: in ${docsDir} (${docs.size} files)`,
    schema: `a schema file: in ${schemaDir} (${schemaFiles.length} files)`,
    subpath: `a public subpath: in package.json exports of ${[...packages.keys()].join(", ")}`,
  };
  return {
    packages,
    declared,
    quoted,
    constants,
    settings,
    configuration,
    docs,
    schemaFiles: new Set(schemaFiles),
    searched,
  };
}

/**
 * The kind of fact that the host holds a name fact as; undefined when the host does not have it.
 * @param {HostFacts} host
 * @param {string} key
 * @returns {string | undefined}
 */
function heldNameAs(host, key) {
  /** @type {(names: Set<string>) => boolean} */
  const has = key.endsWith("*")
    ? (names) => [...names].some((name) => name.startsWith(key.slice(0, -1)))
    : (names) => names.has(key);
  if (/^[A-Z][A-Z0-9_]*\*?$/.test(key)) {
    return has(host.declared) || has(host.constants) || has(host.quoted)
      ? "environment variable or constant"
      : undefined;
  }
  if (has(host.settings)) {
    return "setting name";
  }
  if (has(host.declared)) {
    return "declared name";
  }
  if (has(host.configuration)) {
    return "configuration key";
  }
  if (has(host.quoted)) {
    return "tool name or wire value";
  }
  return;
}

/**
 * Exact keys (including null) win over patterns. Roam's facet-specific patterns beat ./v1/*;
 * an arbitrary plugin name matches both but must also have a built target.
 * @param {HostPackage} pkg
 * @param {string} subpath
 */
function exportsSubpath({ dir, manifest }, subpath) {
  const entries = manifest.exports;
  if (entries === undefined) {
    return false;
  }
  if (Object.hasOwn(entries, subpath)) {
    return entries[subpath] !== null && entries[subpath] !== undefined;
  }
  const pattern = Object.keys(entries)
    .filter((key) => key.endsWith("/*") && subpath.startsWith(key.slice(0, -1)) && subpath.length >= key.length)
    .sort((a, b) => b.length - a.length)[0];
  if (pattern === undefined) {
    return false;
  }
  const target = entries[pattern];
  const file = isRecord(target) ? (target["import"] ?? target["default"]) : target;
  return (
    typeof file === "string" && existsSync(path.join(dir, file.replaceAll("*", subpath.slice(pattern.length - 1))))
  );
}

/**
 * The kind of fact that the host holds `fact` as; undefined when the host does not have it.
 * @param {HostFacts} host
 * @param {RawFact} fact
 * @returns {string | undefined}
 */
export function heldAs(host, fact) {
  if (fact.kind === "subpath") {
    const pkg = host.packages.get(fact.packageName);
    return pkg !== undefined && exportsSubpath(pkg, fact.subpath) ? "package subpath" : undefined;
  }
  const { kind, key } = fact;
  if (kind === "schema") {
    return host.schemaFiles.has(key.slice("schemas/".length)) ? "schema file" : undefined;
  }
  if (kind === "doc") {
    const [file, anchor] = key.split("#");
    if (file === undefined || !host.docs.has(file)) {
      return;
    }
    if (anchor === undefined) {
      return "documentation file";
    }
    return host.docs.get(file)?.has(anchor) === true ? "documentation heading" : undefined;
  }
  return heldNameAs(host, key);
}

const word = "[A-Za-z_][A-Za-z0-9_]*";
// `Name`, `a.b.c`, `a.b()`, `a.b(args)`, `Name<T>`, `name: value`, `name?: type`, `NAME=value`, `Prefix*`.
const namePath = new RegExp(`^(?:await |new )?(${word}(?:\\.${word})*)(\\*)?(?:\\(.*\\)|<.*>|\\??: .+|=\\S*)?$`);
const fileName = /\.(?:md|json|jsonl|ts|tsx|js|mjs|cjs|ya?ml|toml|sh|py|tgz|txt|log|lock)$/;
// camelCase, PascalCase, and names with an underscore. A plain lowercase word or an acronym is also
// an English word or a keyword, so finding it in a host proves nothing.
/**
 * @param {string} name
 * @returns {boolean}
 */
const distinctive = (name) => /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/.test(name) || /^[A-Z][a-z]/.test(name);

/**
 * The facts that one code span cites. `markable` is the fact that a fork-only mark after the span
 * covers: the heading of a documentation link, else the one file, else the last name of a path.
 * @param {string} span
 * @returns {{ facts: RawFact[], markable?: RawFact | undefined }}
 */
export function citedFacts(span) {
  const entry = /^(@earendil-works\/[a-z0-9][a-z0-9-]*)(\/[\w./-]+)$/.exec(span);
  if (entry !== null && entry[1] !== undefined && entry[2] !== undefined) {
    /** @type {SubpathFact} */
    const fact = {
      kind: "subpath",
      key: span,
      packageName: entry[1],
      subpath: `.${entry[2]}`,
      text: `the public export ${span}`,
    };
    return { facts: [fact], markable: fact };
  }
  const doc = /^(docs\/[\w.-]+\.md)(#[\w-]+)?$/.exec(span);
  if (doc !== null && doc[1] !== undefined) {
    /** @type {GeneralFact[]} */
    const facts = [{ kind: "doc", key: doc[1], text: `the file ${doc[1]}` }];
    if (doc[2] !== undefined && doc[2] !== "") {
      facts.push({ kind: "doc", key: doc[1] + doc[2], text: `the heading ${doc[2]} in ${doc[1]}` });
    }
    return { facts, markable: facts.at(-1) };
  }
  const schema = /^schemas\/(?:\{([\w,-]+)\}|([\w-]+))\.schema\.json$/.exec(span);
  if (schema !== null) {
    const rawNames = schema[1] ?? schema[2];
    if (rawNames !== undefined) {
      /** @type {GeneralFact[]} */
      const facts = rawNames
        .split(",")
        .map((name) => `schemas/${name}.schema.json`)
        .map((key) => ({ kind: "schema", key, text: `the file ${key}` }));
      return { facts, markable: facts.length === 1 ? facts[0] : undefined };
    }
  }
  const name = namePath.exec(span);
  if (name === null || name[1] === undefined || fileName.test(name[1])) {
    return { facts: [] };
  }
  const parts = name[1].split(".");
  if (name[2] !== undefined && name[2] !== "") {
    const last = parts.pop();
    if (last !== undefined) {
      parts.push(`${last}*`);
    }
  }
  /** @type {GeneralFact[]} */
  const facts = parts.filter(distinctive).map((key) => ({
    kind: "name",
    key,
    text: key.endsWith("*") ? `a name that starts with ${key.slice(0, -1)}` : `the name ${key}`,
  }));
  const tail = parts.at(-1);
  return { facts, markable: tail !== undefined && distinctive(tail) ? facts.at(-1) : undefined };
}

/**
 * Every fact that the skill's Markdown cites outside fenced code, with each line that cites it.
 * @returns {{ files: string[], facts: SkillFact[], misplacedMarks: string[] }}
 */
export function readSkillFacts() {
  /** @type {Map<string, SkillFact>} */
  const facts = new Map();
  /** @type {string[]} */
  const misplacedMarks = [];
  const files = readdirSync(path.join(repoRoot, SKILL_DIR), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .map((file) => `${SKILL_DIR}/${file.split(path.sep).join("/")}`)
    .sort(compareStrings);
  for (const file of files) {
    /** @type {Scope} */
    let scope = file.endsWith("/runtime-roam-plugins.md") ? "roam" : "coding";
    for (const { line, index, fenced } of markdownLines(readFileSync(path.join(repoRoot, file), "utf8"))) {
      const at = `${file}:${index + 1}`;
      if (fenced) {
        continue;
      }
      if (file.endsWith("/runtime-cli-rpc-durable.md") && line.startsWith("## ")) {
        scope = line === "## Optional Durable integration" ? "durable" : "coding";
      }
      let attached = 0;
      for (const [, span, mark] of line.matchAll(/`([^`]+)`(<!-- fork-only -->)?/g)) {
        if (span === undefined) {
          continue;
        }
        const cited = citedFacts(span);
        const mention = `${at}: \`${span}\``;
        const hasMark = mark !== undefined && mark !== "";
        if (hasMark) {
          attached += 1;
        }
        if (hasMark && cited.markable === undefined) {
          misplacedMarks.push(`${mention}: the mark covers no fact that this check reads`);
        }
        for (const fact of cited.facts) {
          const key = `${scope}:${fact.key}`;
          const entry = facts.get(key) ?? { ...fact, scope, mentions: [], marked: [] };
          facts.set(key, entry);
          entry.mentions.push(mention);
          if (hasMark && fact === cited.markable) {
            entry.marked.push(mention);
          }
        }
      }
      if (line.split(FORK_ONLY_MARK).length - 1 !== attached) {
        misplacedMarks.push(`${at}: a mark does not directly follow a code span`);
      }
    }
  }
  return { files, facts: [...facts.values()], misplacedMarks };
}

/**
 * The bundled versions in the Component table of the hazards reference, each with the host's value.
 * @param {HostFacts} host
 * @param {"official" | "fork"} flavor
 * @returns {Array<{ at: string, cited: string, what: string, actual: string | undefined, where: string }>}
 */
export function bundledVersions(host, flavor) {
  const file = `${SKILL_DIR}/references/current-version-hazards.md`;
  const lines = readFileSync(path.join(repoRoot, file), "utf8").split("\n");
  /**
   * @param {string} label
   * @param {RegExp} pattern
   */
  const row = (label, pattern) => {
    const index = lines.findIndex((line) => line.startsWith("|") && line.split("|", 2)[1]?.trim() === label);
    const line = lines[index];
    const cited = line === undefined ? null : pattern.exec(line);
    assert.ok(
      cited !== null && cited[1] !== undefined,
      `${file}: the Component table needs a "${label}" row that matches ${pattern.source}`,
    );
    // GFM table cells escape pipes even inside inline code.
    return { at: `${file}:${index + 1}`, cited: cited[1].replaceAll("\\|", "|") };
  };
  const coding = host.packages.get(SDK_PACKAGE);
  assert.ok(coding !== undefined, `missing ${SDK_PACKAGE} package metadata`);
  const typebox = row("TypeBox bundled with Pi", /`dependencies\.(typebox)`/);
  const codingManifest = path.join(coding.dir, "package.json");
  const pin = coding.manifest.dependencies?.[typebox.cited];
  assert.ok(
    pin !== undefined && pin !== "",
    `${typebox.at}: ${codingManifest} does not declare dependencies.${typebox.cited}`,
  );
  const installed = findPackageJSON(typebox.cited, pathToFileURL(codingManifest));
  assert.ok(installed !== undefined, `${typebox.at}: ${coding.dir} cannot resolve ${typebox.cited}`);
  const nodePattern =
    flavor === "fork"
      ? /(?:the fork declares|Both distributions declare) `engines\.node ([^`]+)`/
      : /(?:Official Pi declares|Both distributions declare) `engines\.node ([^`]+)`/;
  return [
    {
      at: typebox.at,
      cited: pin,
      what: `${codingManifest} dependencies.${typebox.cited}`,
      actual: readManifest(installed).version,
      where: installed,
    },
    {
      ...row("Node and npm", nodePattern),
      what: "engines.node",
      actual: coding.manifest.engines?.node,
      where: `engines.node in ${path.join(coding.dir, "package.json")}`,
    },
  ];
}

/**
 * Resolve the selected coding-agent, Durable, and Roam distributions and scan their published facts.
 * @returns {{
 *   host: SelectedHost,
 *   durableDir: string,
 *   roamDir: string,
 *   distributions: Record<Scope, "official" | "fork">,
 *   sources: Record<Scope, HostFacts>,
 *   heldInScope: (fact: RawFact & { scope: Scope }) => string | undefined,
 * }}
 */
export function resolveFactHosts() {
  const host = selectHost();
  const coding = readHost("coding", host.packageDir);
  const durableDir = realpathSync(
    process.env["PI_DURABLE_PACKAGE_DIR"] ?? companionDir(DURABLE_PACKAGE, path.join(host.packageDir, "package.json")),
  );
  const durable = readHost("durable", durableDir);
  const roamDir = realpathSync(process.env["PI_ROAM_PACKAGE_DIR"] ?? installedPackageDir(ROAM_PACKAGE));
  const roam = readHost("roam", roamDir);
  // A fork coding-agent lane can still resolve official companions. Judge each
  // runtime's citations against the distribution that supplied its dependency graph.
  /** @type {Record<Scope, "official" | "fork">} */
  const distributions = {
    coding: host.flavor,
    durable: identifyHost(durableDir, "durable").host,
    roam: identifyHost(roamDir, "roam").host,
  };
  /** @type {Record<Scope, HostFacts>} */
  const sources = { coding, durable, roam };
  return {
    host,
    durableDir,
    roamDir,
    distributions,
    sources,
    heldInScope: (fact) => heldAs(sources[fact.scope], fact),
  };
}
