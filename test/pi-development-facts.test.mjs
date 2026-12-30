// The pi-development skill cites hundreds of Pi facts in code spans: names that a host declares,
// documentation files and headings, schema files, environment variables, and bundled versions.
// This check looks up every one in the Pi package of the host that the run was given. It fails
// when a host no longer has a cited fact, and when official Pi has a fact that the skill marks as
// fork-only. "Facts that npm test checks" in docs/refreshing-pi-development.md tells a refresh
// how to answer each failure.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { markdownLines, markdownStructure } from "../evals/cases.mjs";
import { companionDir, identifyHost, packageDir as installedPackageDir } from "../test-support/verify-6cell-matrix.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const skillDir = "skills/pi-development";
const sdk = "@earendil-works/pi-coding-agent";
const durable = "@earendil-works/pi-durable";
const roam = "@earendil-works/pi-roam";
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
const self = "test/pi-development-facts.test.mjs";
const procedure = 'docs/refreshing-pi-development.md ("Facts that npm test checks")';

// Written directly after the closing backtick of a code span, with no space. It states that official
// Pi does not have the last part of the span: the last name of a dotted path, or the heading of a
// documentation link. One marked mention marks the fact throughout that runtime's scope.
const forkOnlyMark = "<!-- fork-only -->";

// External names and explicit absences. A coding-agent removal (e.g. Session) is not an
// exemption for the same name in a Durable declaration.
const notHostNames = new Map(
  [
    {
      why: "tools that separate extensions register (pi-change-working-dir, pi-ask-question, @fitchmultz/pi-subagents)",
      names: ["change_dir", "ask_question", "agent_runs"],
    },
    {
      scope: "coding",
      why: "the skill says that neither host has it, or that pi-agent-core no longer exports it",
      names: [
        "discover_tools",
        "sendSessionIdHeader",
        "continueSession",
        "AgentHarness",
        "RemoteSession",
        "PiClient",
        "Session",
        "Storage",
      ],
    },
    { why: "a function inside Pi's MCP extension, which no declaration carries", names: ["ensureDiscoveryActive"] },
    {
      why: "repo-only virtual terminal test harness in packages/tui/test/virtual-terminal.ts, not exported by published pi-tui",
      names: ["VirtualTerminal", "waitForRender"],
    },
    {
      why: "fields of package.json, tsconfig.json, and the fleet.json of fitchmultz/.github",
      names: [
        "devDependencies",
        "peerDependencies",
        "peerDependenciesMeta",
        "bundledDependencies",
        "publishConfig",
        "compilerOptions",
        "noEmit",
        "NodeNext",
        "npmRelease",
        "npmPackage",
      ],
    },
    {
      why: "variables of the shared qualifier and of GitHub Actions in fitchmultz/.github",
      names: [
        "PI_HOST_INDEX",
        "PI_HOST_CLI",
        "PI_COMPAT_EXPECTED_VERSION",
        "PI_COMPAT_EXPECTED_PACKAGE_DIR",
        "NPM_RELEASE_ENABLED",
        "SELF_HOSTED_RUNNERS",
      ],
    },
    { why: "GitHub Actions event names, not Pi package APIs", names: ["workflow_run"] },
    {
      why: "shell variables that the skill's own recipes define",
      names: [
        "PI_ROOT",
        "PROVIDER_ID",
        "RELEASE_ARTIFACT_DIR",
        "AUTHORIZED_GIT_COMMIT",
        "AUTHORIZED_GIT_TAG",
        "AUTHORIZED_NPM_NAME",
        "AUTHORIZED_NPM_VERSION",
        "AUTHORIZED_NPM_TAG",
        "AUTHORIZED_NPM_ACCESS",
        "target_env",
        "host_env",
      ],
    },
    {
      why: "names that Bash, Docker, npm, and Node own",
      names: ["BASH_ENV", "DOCKER_HOST", "NPM_TOKEN", "StringDecoder", "Dockerfile"],
    },
    {
      scope: "durable",
      why: "the standalone Cloudflare app and its agents SDK, not Pi packages",
      names: ["setup_skills", "PiHarness"],
    },
    { why: "words that name a spelling style or stand for a value", names: ["snake_case", "camelCase", "vX"] },
    {
      why: "documents of the owner's package repositories and of fitchmultz/.github, not of Pi",
      names: [
        "docs/development.md",
        "docs/reference.md",
        "docs/code-quality.md",
        "docs/integration.md",
        "docs/qualification.md",
        "docs/npm-releases.md",
      ],
    },
  ].flatMap(({ why, names, scope }) => names.map((name) => [name, { why, scope }])),
);

// ---------------------------------------------------------------------------------------------
// The host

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
  return parsePackageManifest(JSON.parse(readFileSync(file, "utf8")), file);
}

// The shared qualifier (scripts/qualify.mjs in fitchmultz/.github) sets PI_COMPAT_HOST to
// "official" or "fork" and PI_HOST_INDEX to that host's SDK. A plain `npm test` sets neither:
// the host is then the development SDK, which package.json pins to the stamp's official release.
/** @returns {SelectedHost} */
function selectHost() {
  const given = process.env["PI_COMPAT_HOST"];
  const hasHostIndex = process.env["PI_HOST_INDEX"] !== undefined && process.env["PI_HOST_INDEX"] !== "";
  const flavor = given ?? (hasHostIndex ? undefined : "official");
  assert.ok(
    flavor === "official" || flavor === "fork",
    `PI_HOST_INDEX selects a host, so PI_COMPAT_HOST must say which one: "official" or "fork". It is ${JSON.stringify(given)}.`,
  );
  const hostIndex = process.env["PI_HOST_INDEX"];
  const index = hostIndex !== undefined && hostIndex !== "" ? pathToFileURL(hostIndex).href : import.meta.resolve(sdk);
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
function readHost(scope, packageDir) {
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
  const expected = { coding: sdk, durable, roam }[scope];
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
    const source = name === roam ? path.join(dir, "dist") : dir;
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
  if (packages.has(sdk)) {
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
    walk(JSON.parse(readFileSync(path.join(schemaDir, file), "utf8")), false);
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
  // `Prefix*` cites the names that start with the prefix.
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
function heldAs(host, fact) {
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

// ---------------------------------------------------------------------------------------------
// The skill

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
function citedFacts(span) {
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

/** Every fact that the skill's Markdown cites outside fenced code, with each line that cites it. */
function readSkill() {
  /** @type {Map<string, SkillFact>} */
  const facts = new Map();
  /** @type {string[]} */
  const misplacedMarks = [];
  const files = readdirSync(path.join(root, skillDir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .map((file) => `${skillDir}/${file.split(path.sep).join("/")}`)
    .sort(compareStrings);
  for (const file of files) {
    /** @type {Scope} */
    let scope = file.endsWith("/runtime-roam-plugins.md") ? "roam" : "coding";
    for (const { line, index, fenced } of markdownLines(readFileSync(path.join(root, file), "utf8"))) {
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
      if (line.split(forkOnlyMark).length - 1 !== attached) {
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
 */
function bundledVersions(host, flavor) {
  const file = `${skillDir}/references/current-version-hazards.md`;
  const lines = readFileSync(path.join(root, file), "utf8").split("\n");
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
  const coding = host.packages.get(sdk);
  assert.ok(coding !== undefined, `missing ${sdk} package metadata`);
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

// ---------------------------------------------------------------------------------------------
// The rules

const host = selectHost();
const codingFacts = readHost("coding", host.packageDir);
const durableDir = realpathSync(
  process.env["PI_DURABLE_PACKAGE_DIR"] ?? companionDir(durable, path.join(host.packageDir, "package.json")),
);
const durableFacts = readHost("durable", durableDir);
const roamDir = realpathSync(process.env["PI_ROAM_PACKAGE_DIR"] ?? installedPackageDir(roam));
const roamFacts = readHost("roam", roamDir);
// A fork coding-agent lane can still resolve official companions. Judge each
// runtime's citations against the distribution that supplied its dependency graph.
const distributions = {
  coding: host.flavor,
  durable: identifyHost(durableDir, "durable").host,
  roam: identifyHost(roamDir, "roam").host,
};
const sources = { coding: codingFacts, durable: durableFacts, roam: roamFacts };

/** @param {RawFact & { scope: Scope }} fact */
function heldInScope(fact) {
  return heldAs(sources[fact.scope], fact);
}

const skill = readSkill();
const checked = skill.facts.filter((fact) => {
  const exclusion = notHostNames.get(fact.key);
  return exclusion === undefined || (exclusion.scope !== undefined && exclusion.scope !== fact.scope);
});
const forkOnly = checked.filter((fact) => fact.marked.length > 0);

/**
 * One line for each mention of each fact, then where each kind of fact was looked for.
 * @param {SkillFact[]} facts
 * @param {(fact: SkillFact) => string[]} mentionsOf
 * @returns {string}
 */
function list(facts, mentionsOf) {
  const searches = new Set(facts.map(({ scope, kind }) => sources[scope].searched[kind]));
  return [
    ...facts.flatMap((fact) => mentionsOf(fact).map((mention) => `  ${mention} cites ${fact.text}`)),
    "Looked for in:",
    ...[...searches].map((search) => `  ${search}`),
  ].join("\n");
}

/**
 * Rules 1 and 2 are one comparison: the selected runtime has every applicable fact.
 * @param {Scope} scope
 * @param {SkillFact[]} facts
 */
function assertHostHas(scope, facts) {
  const missing = facts.filter((fact) => heldInScope(fact) === undefined);
  assert.equal(
    missing.length,
    0,
    `The skill cites facts that ${distributions[scope]} ${scope} does not have (${missing.length}):\n${list(missing, (fact) => fact.mentions)}\n` +
      "For each fact: if the host removed or renamed it, correct or remove the skill line. " +
      (distributions[scope] === "official"
        ? `If only the fork has it, write ${forkOnlyMark} directly after one code span that cites it. `
        : "") +
      `If no Pi package ever holds the name, add it to notHostNames in ${self} with the reason. See ${procedure}.`,
  );
}

await test("the coding agent's bundled versions match the skill", () => {
  const wrong = bundledVersions(codingFacts, host.flavor).filter(({ cited, actual }) => cited !== actual);
  assert.equal(
    wrong.length,
    0,
    `The skill states bundled versions that differ from ${host.title} (${wrong.length}):\n` +
      wrong
        .map(
          ({ at, what, cited, actual, where }) =>
            `  ${at}: ${what} \`${cited}\`; the host has ${actual ?? "missing"} (${where})`,
        )
        .join("\n") +
      `\nSee ${procedure}.`,
  );
});

await test("the fact check reads the selected host and the skill's marks", (t) => {
  // The qualifier states which package and version it selected.
  const { PI_COMPAT_EXPECTED_PACKAGE_DIR: expectedDir, PI_COMPAT_EXPECTED_VERSION: expectedVersion } = process.env;
  if (expectedDir !== undefined && expectedDir !== "") {
    assert.equal(host.packageDir, realpathSync(expectedDir));
  }
  if (expectedVersion !== undefined && expectedVersion !== "") {
    assert.equal(host.version, expectedVersion);
  }
  assert.deepEqual(
    skill.misplacedMarks,
    [],
    `Write ${forkOnlyMark} directly after the closing backtick of a code span that cites a fact. See ${procedure}.`,
  );
  /** @type {Record<string, number>} */
  const kinds = {};
  for (const fact of checked) {
    const kind = heldInScope(fact) ?? (fact.marked.length > 0 ? "marked fork-only and absent" : "missing");
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  kinds["bundled version"] = bundledVersions(codingFacts, host.flavor).length;
  t.diagnostic(
    JSON.stringify({
      host: host.flavor,
      version: host.version,
      selectedBy: host.selectedBy,
      packageDir: host.packageDir,
      distributions,
      durableDir,
      roamDir,
      roamDurableDir: roamFacts.packages.get(durable)?.dir,
      skillFiles: skill.files.length,
      facts: checked.length + kinds["bundled version"],
      mentions: checked.reduce((sum, fact) => sum + fact.mentions.length, 0),
      markedForkOnly: forkOnly.length,
      notHostNames: notHostNames.size,
      kinds,
    }),
  );
});

await test("a dependency in another runtime cannot satisfy a citation", () => {
  for (const name of [durable, "@earendil-works/chord"]) {
    assert.equal(roamFacts.packages.get(name)?.dir, installedPackageDir(name, path.join(roamDir, "package.json")));
  }
  /**
   * @param {Scope} scope
   * @param {string} span
   */
  const has = (scope, span) => {
    const [fact] = citedFacts(span).facts;
    assert.ok(fact !== undefined, `not a fact: ${span}`);
    return heldInScope({ ...fact, scope }) !== undefined;
  };
  assert.ok(has("coding", "ExtensionAPI"));
  assert.ok(!has("durable", "ExtensionAPI"));
  assert.ok(!has("roam", "ExtensionAPI"));
  for (const span of ["HookTask", `${durable}/tools`, "@earendil-works/chord/plugins"]) {
    assert.ok(has("durable", span), span);
    assert.ok(!has("coding", span), span);
  }
  const worker = `${roam}/v1/worker/harness`;
  assert.ok(has("roam", "HookTask"));
  assert.ok(has("roam", worker));
  assert.ok(!has("roam", `${roam}/v1/worker/nonexistent-plugin`));
  assert.ok(!has("durable", worker));
  assert.ok(!has("coding", worker));
});

for (const scope of /** @type {const} */ (["coding", "durable", "roam"])) {
  const facts = checked.filter((fact) => fact.scope === scope);
  if (distributions[scope] === "fork") {
    await test(`rule 1: fork ${scope} has every cited fact`, () => {
      assertHostHas(scope, facts);
    });
    continue;
  }
  await test(`rule 2: official ${scope} has every shared fact`, () => {
    assertHostHas(
      scope,
      facts.filter((fact) => fact.marked.length === 0),
    );
  });
  await test(`rule 3: official ${scope} has no fact marked fork-only`, () => {
    const shipped = forkOnly.filter((fact) => fact.scope === scope && heldInScope(fact) !== undefined);
    assert.equal(
      shipped.length,
      0,
      `The skill marks facts as fork-only that official ${scope} has (${shipped.length}):\n${list(shipped, (fact) => fact.marked)}\n` +
        `Remove ${forkOnlyMark} from each of these lines and move its statement to the shared contracts. See ${procedure}.`,
    );
  });
}
