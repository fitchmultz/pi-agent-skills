#!/usr/bin/env node
// Collect evidence only: no smell thresholds, ranking, or presentation limits.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

/**
 * @typedef {{
 *   command: string,
 *   args: string[],
 *   exitCode?: number | null,
 *   signal?: NodeJS.Signals | null,
 *   error?: string,
 * }} CommandResult
 * @typedef {{
 *   path: string,
 *   sha256: string | null,
 *   inventoryStatus: string,
 *   encoding: string,
 *   status: string,
 *   text?: string,
 *   error?: string,
 * }} StructureFile
 * @typedef {{
 *   status: string,
 *   files: string[],
 *   parseErrors: Array<{ path: string, error: string }>,
 *   unresolvedImports: Array<{ path: string, specifier: string, error?: string }>,
 *   boundaryImports: Array<{ path: string, specifier: string, target: string }>,
 *   unsupported: Array<{ path: string, reason: string }>,
 *   graph: Record<string, string[]>,
 *   cyclicComponents: Array<{ members: string[], edges: Array<{ from: string, to: string }> }>,
 *   limitations: string[],
 *   coverage?: Record<string, number>,
 * }} GraphEvidence
 * @typedef {{
 *   language: string,
 *   status: string,
 *   command: CommandResult,
 *   report: string,
 *   manifest: string,
 *   requested: string[],
 *   files: Array<Record<string, unknown>>,
 *   duplications: Array<Record<string, unknown>>,
 *   errors: Array<Record<string, unknown>>,
 *   missing: string[],
 *   pmdVersion?: unknown,
 *   error?: string,
 * }} DuplicateGroup
 * @typedef {{
 *   status: string,
 *   groups: DuplicateGroup[],
 *   unsupported: Array<{ path: string, reason: string, languages: string[] }>,
 *   suppressionMarkers: Array<{ path: string, line: number, marker: string }>,
 *   limitations: string[],
 *   tool?: CommandResult & { version: string },
 *   coverage?: Record<string, number>,
 * }} DuplicateEvidence
 * @typedef {{
 *   precinct: (input: unknown, options: Record<string, unknown>) => unknown,
 *   cabinet: ((options: Record<string, unknown>) => unknown) & {
 *     getLookup: (ext: string) => unknown,
 *     register: (ext: string, fn: unknown) => void,
 *   },
 *   Walker: new () => { parse: (source: string) => unknown },
 *   Graph: new (options: { directed: boolean }) => {
 *     setNode: (name: string) => void,
 *     setEdge: (from: string, to: string) => void,
 *     nodes: () => string[],
 *     successors: (name: string) => string[] | undefined,
 *     edges: () => Array<{ v: string, w: string }>,
 *   },
 *   findCycles: (graph: unknown) => string[][],
 *   XMLParser: new (options: Record<string, unknown>) => { parse: (xml: string) => unknown },
 *   XMLValidator: { validate: (xml: string) => unknown },
 *   iconv: { encodingExists: (encoding: string) => boolean, decode: (data: Buffer, encoding: string) => string },
 * }} ToolModules
 */

const packages = [
  "precinct",
  "@dagrejs/graphlib",
  "node-source-walk",
  "filing-cabinet",
  "fast-xml-parser",
  "iconv-lite",
];
const graphExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"]);
// ponytail: Static PMD 7.29+ extension metadata; refresh from the latest PMD registrations when new formats are needed.
// Ambiguous extensions require an explicit choice; JSX/TSX are not JS/TS CPD grammars.
/** @type {ReadonlyMap<string, readonly string[]>} */
const cpdExtensions = new Map([
  ["apex", ["cls", "trigger"]],
  ["coco", ["coco"]],
  ["cpp", ["h", "hpp", "hxx", "c", "cpp", "cxx", "cc", "C"]],
  ["cs", ["cs"]],
  ["css", ["css"]],
  ["dart", ["dart"]],
  ["ecmascript", ["js"]],
  ["fortran", ["for", "f", "f66", "f77", "f90"]],
  ["gherkin", ["feature"]],
  ["go", ["go"]],
  ["groovy", ["groovy"]],
  ["html", ["html", "htm", "xhtml", "xht", "shtml"]],
  ["java", ["java"]],
  ["jsp", ["jsp", "jspx", "jspf", "tag"]],
  ["julia", ["jl"]],
  ["kotlin", ["kt", "ktm"]],
  ["lua", ["lua"]],
  ["matlab", ["m"]],
  ["modelica", ["mo"]],
  ["objectivec", ["h", "m"]],
  ["perl", ["pm", "pl", "t"]],
  ["php", ["php", "class"]],
  [
    "plsql",
    ["sql", "trg", "prc", "fnc", "pld", "pls", "plh", "plb", "pck", "pks", "pkh", "pkb", "typ", "tyb", "tps", "tpb"],
  ],
  ["pom", ["pom"]],
  ["python", ["py"]],
  ["ruby", ["rb", "cgi", "class"]],
  ["rust", ["rs"]],
  ["scala", ["scala"]],
  ["swift", ["swift"]],
  ["tsql", ["sql"]],
  ["typescript", ["ts"]],
  ["velocity", ["vm"]],
  ["visualforce", ["page", "component"]],
  ["wsdl", ["wsdl"]],
  ["xml", ["xml"]],
  ["xsl", ["xsl", "xslt"]],
]);
/** @type {ReadonlyMap<string, string>} */
const aliases = new Map([
  ["mjs", "js"],
  ["cjs", "js"],
  ["mts", "ts"],
  ["cts", "ts"],
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {string} value */
const posix = (value) => value.split(path.sep).join("/");
/**
 * @param {string} child
 * @param {string} parent
 */
const within = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`);
/** @param {string | Buffer} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/**
 * @param {string} file
 * @param {unknown} value
 */
const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
const list = (value) => {
  if (value === null || value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
};
/**
 * @param {unknown} error
 * @returns {string}
 */
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Stream subprocess output to disk, without exec's buffer limit or an invented timeout.
 * @param {string} command
 * @param {string[]} args
 * @param {string} directory
 * @param {string} prefix
 * @returns {Promise<CommandResult>}
 */
async function run(command, args, directory, prefix) {
  const stdout = await open(`${prefix}.stdout.log`, "wx");
  const stderr = await open(`${prefix}.stderr.log`, "wx");
  try {
    return await new Promise((resolve) => {
      const child = spawn(command, args, { cwd: directory, stdio: ["ignore", stdout.fd, stderr.fd] });
      child.on("error", (error) => resolve({ command, args, error: error.message }));
      child.on("close", (exitCode, signal) => resolve({ command, args, exitCode, signal }));
    });
  } finally {
    await stdout.close();
    await stderr.close();
  }
}

/**
 * @param {unknown} value
 * @returns {value is (input: unknown, options: Record<string, unknown>) => unknown}
 */
function isCallable(value) {
  return typeof value === "function";
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {value is Record<string, unknown>}
 */
function requireRecord(value, label) {
  if (!isRecord(value)) {
    throw new Error(`Invalid ${label} module`);
  }
  return true;
}

/**
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {string} label
 */
function requireCallable(obj, key, label) {
  if (!isCallable(obj[key])) {
    throw new Error(`Invalid ${label} module`);
  }
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {ToolModules}
 */
function validateTools(raw) {
  const precinct = raw.precinct;
  const cabinet = raw["filing-cabinet"];
  const graphlib = raw["@dagrejs/graphlib"];
  const walker = raw["node-source-walk"];
  const xml = raw["fast-xml-parser"];
  const iconv = raw["iconv-lite"];
  if (!isCallable(precinct) || !isCallable(walker)) {
    throw new Error("Invalid precinct or node-source-walk module");
  }
  if (!isCallable(cabinet) || !("getLookup" in cabinet) || !("register" in cabinet)) {
    throw new Error("Invalid filing-cabinet module");
  }
  requireRecord(graphlib, "@dagrejs/graphlib");
  requireRecord(xml, "fast-xml-parser");
  requireRecord(iconv, "iconv-lite");
  const graphObj = isRecord(graphlib) ? graphlib : {};
  const algObj = isRecord(graphObj.alg) ? graphObj.alg : {};
  const xmlObj = isRecord(xml) ? xml : {};
  const validatorObj = isRecord(xmlObj.XMLValidator) ? xmlObj.XMLValidator : {};
  const iconvObj = isRecord(iconv) ? iconv : {};
  requireCallable(graphObj, "Graph", "@dagrejs/graphlib");
  requireCallable(algObj, "findCycles", "@dagrejs/graphlib");
  requireCallable(xmlObj, "XMLParser", "fast-xml-parser");
  requireCallable(validatorObj, "validate", "fast-xml-parser");
  requireCallable(iconvObj, "encodingExists", "iconv-lite");
  requireCallable(iconvObj, "decode", "iconv-lite");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime shape of dynamically loaded npm analyzer packages.
  const typedCabinet = /** @type {ToolModules["cabinet"]} */ (cabinet);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime constructor shape for Graph.
  const GraphCtor = /** @type {ToolModules["Graph"]} */ (graphObj.Graph);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime function shape for alg.findCycles.
  const findCycles = /** @type {ToolModules["findCycles"]} */ (algObj.findCycles);
  /** @type {unknown} */
  const rawWalker = walker;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime constructor shape for Walker.
  const WalkerCtor = /** @type {ToolModules["Walker"]} */ (rawWalker);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime constructor shape for XMLParser.
  const XMLParserCtor = /** @type {ToolModules["XMLParser"]} */ (xmlObj.XMLParser);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime shape for XMLValidator.
  const XMLValidator = /** @type {ToolModules["XMLValidator"]} */ (validatorObj);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated runtime shape for iconv-lite.
  const typedIconv = /** @type {ToolModules["iconv"]} */ (iconvObj);
  return {
    precinct,
    cabinet: typedCabinet,
    Graph: GraphCtor,
    findCycles,
    Walker: WalkerCtor,
    XMLParser: XMLParserCtor,
    XMLValidator,
    iconv: typedIconv,
  };
}

/**
 * Some packages do not export package.json. Walk up from their real entry point.
 * @param {NodeJS.Require} require
 * @param {string} name
 * @returns {Promise<string>}
 */
async function readPackageVersion(require, name) {
  let currentDir = path.dirname(require.resolve(name));
  for (;;) {
    try {
      /** @type {unknown} */
      const metadata = JSON.parse(await readFile(path.join(currentDir, "package.json"), "utf8"));
      if (isRecord(metadata) && metadata.name === name && typeof metadata.version === "string") {
        return metadata.version;
      }
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      throw new Error(`Cannot find version for ${name}`);
    }
    currentDir = parent;
  }
}

/**
 * @param {string} directory
 * @param {string} output
 * @param {string} root
 * @returns {Promise<{ modules: ToolModules, versions: Record<string, string> }>}
 */
async function loadTools(directory, output, root) {
  let require = createRequire(path.join(directory, "package.json"));
  try {
    for (const name of packages) {
      require.resolve(name);
    }
  } catch {
    if (within(directory, root)) {
      throw new Error("Install tooling outside the source root (or supply an already installed --tools-dir)");
    }
    await mkdir(directory, { recursive: true });
    const install = await run(
      "npm",
      ["install", "--prefix", directory, "--ignore-scripts", "--no-audit", "--no-fund", ...packages],
      output,
      path.join(output, "npm-install"),
    );
    if (install.exitCode !== 0) {
      throw new Error(`Tool installation failed: ${JSON.stringify(install)}; see npm-install logs`);
    }
    require = createRequire(path.join(directory, "package.json"));
  }
  /** @type {Record<string, unknown>} */
  const loaded = {};
  for (const name of packages) {
    /** @type {unknown} */
    const imported = require(name);
    loaded[name] = isRecord(imported) && "default" in imported ? imported.default : imported;
  }
  const modules = validateTools(loaded);
  /** @type {Record<string, string>} */
  const versions = {};
  for (const name of packages) {
    versions[name] = await readPackageVersion(require, name);
  }
  return { modules, versions };
}

/**
 * @typedef {{
 *   root: string,
 *   tsConfig: string | undefined,
 *   modules: ToolModules,
 *   inputs: Set<string>,
 *   graph: InstanceType<ToolModules["Graph"]>,
 *   result: GraphEvidence,
 * }} GraphContext
 */

/**
 * @param {StructureFile} file
 * @param {GraphContext} context
 */
function analyzeGraphFile(file, context) {
  const filename = path.join(context.root, file.path);
  context.graph.setNode(file.path);
  try {
    if (!["utf-8", "utf-8-sig", "utf8"].includes(file.encoding.toLowerCase())) {
      throw new Error("Precinct requires UTF-8 source");
    }
    const sourceText = file.text ?? "";
    // Parse the verified snapshot once. Precinct swallows JS parse errors on text input.
    const extension = path.extname(filename).slice(1);
    const ast = ["ts", "tsx"].includes(extension) ? undefined : new context.modules.Walker().parse(sourceText);
    const type = ["js", "jsx"].includes(extension) ? undefined : extension;
    const rawImports = context.modules.precinct(ast ?? sourceText, {
      es6: { mixedImports: true },
      ts: { mixedImports: true },
      tsx: { mixedImports: true },
      type,
    });
    const imports = Array.isArray(rawImports) ? rawImports : [];
    context.result.files.push(file.path);
    for (const specifier of imports) {
      if (typeof specifier !== "string" || specifier.startsWith("node:") || isBuiltin(specifier)) {
        continue;
      }
      resolveGraphEdge(context, file.path, specifier, filename, ast);
    }
  } catch (error) {
    context.result.parseErrors.push({ path: file.path, error: errorMessage(error) });
  }
}

/**
 * @param {GraphContext} context
 * @param {string} filePath
 * @param {string} specifier
 * @param {string} filename
 * @param {unknown} ast
 */
function resolveGraphEdge(context, filePath, specifier, filename, ast) {
  const { root, tsConfig, modules, inputs, graph, result } = context;
  try {
    const target = modules.cabinet({ partial: specifier, filename, directory: root, ast, tsConfig });
    if (typeof target !== "string" || target.length === 0) {
      result.unresolvedImports.push({ path: filePath, specifier });
    } else if (!inputs.has(path.resolve(target))) {
      result.boundaryImports.push({ path: filePath, specifier, target: posix(path.relative(root, target)) });
    } else {
      graph.setEdge(filePath, posix(path.relative(root, target)));
    }
  } catch (error) {
    result.unresolvedImports.push({ path: filePath, specifier, error: errorMessage(error) });
  }
}

/**
 * @param {StructureFile[]} files
 * @param {string} root
 * @param {string | undefined} tsConfig
 * @param {ToolModules} modules
 * @returns {Promise<GraphEvidence>}
 */
async function graphEvidence(files, root, tsConfig, modules) {
  const { cabinet, Graph, findCycles } = modules;
  // The generic lookup invents paths without checking that the dependency exists.
  for (const extension of [".mjs", ".cjs"]) {
    if (cabinet.getLookup(extension) === undefined || cabinet.getLookup(extension) === null) {
      cabinet.register(extension, cabinet.getLookup(".js"));
    }
  }
  /** @type {GraphEvidence} */
  const result = {
    status: "complete",
    files: [],
    parseErrors: [],
    unresolvedImports: [],
    boundaryImports: [],
    unsupported: [],
    graph: {},
    cyclicComponents: [],
    limitations: [
      "Static JS/TS imports only; computed imports, framework discovery, and runtime dependency injection are not exhaustive.",
      "Includes type-only and literal dynamic imports; a cyclic component is not necessarily a runtime initialization cycle.",
      "Only inventory files are traversed; boundary imports are retained separately, not silently followed into excluded source.",
      "One resolver configuration per invocation; supply the relevant --tsconfig and run additional project-native analysis for other configurations/bundler aliases.",
    ],
  };
  const eligible = files.filter((file) => {
    if (file.status !== "ready") {
      return false;
    }
    if (!graphExtensions.has(path.extname(file.path))) {
      result.unsupported.push({ path: file.path, reason: "unsupported_graph_language" });
      return false;
    }
    return true;
  });
  const inputs = new Set(eligible.map((file) => path.join(root, file.path)));
  const graph = new Graph({ directed: true });
  /** @type {GraphContext} */
  const context = { root, tsConfig, modules, inputs, graph, result };
  for (const file of eligible) {
    analyzeGraphFile(file, context);
  }
  result.graph = Object.fromEntries(
    graph
      .nodes()
      .sort((a, b) => a.localeCompare(b))
      .map((file) => [file, (graph.successors(file) ?? []).sort((a, b) => a.localeCompare(b))]),
  );
  result.cyclicComponents = findCycles(graph).map((members) => {
    const group = new Set(members);
    return {
      members: members.sort((a, b) => a.localeCompare(b)),
      edges: graph
        .edges()
        .filter(({ v, w }) => group.has(v) && group.has(w))
        .map(({ v, w }) => ({ from: v, to: w })),
    };
  });
  if (
    result.parseErrors.length > 0 ||
    result.unresolvedImports.length > 0 ||
    result.boundaryImports.length > 0 ||
    result.unsupported.length > 0
  ) {
    result.status = "partial";
  }
  result.coverage = {
    requested: eligible.length,
    parsed: result.files.length,
    parseErrors: result.parseErrors.length,
    unresolvedImports: result.unresolvedImports.length,
    boundaryImports: result.boundaryImports.length,
    unsupported: result.unsupported.length,
    nodes: Object.keys(result.graph).length,
    edges: Object.values(result.graph).reduce((sum, targets) => sum + targets.length, 0),
  };
  return result;
}

/**
 * @param {string} language
 * @param {Array<StructureFile & { extension: string }>} inputs
 * @param {string} output
 * @param {InstanceType<ToolModules["XMLParser"]>} parser
 * @param {ToolModules["XMLValidator"]} xmlValidator
 * @returns {Promise<DuplicateGroup>}
 */
async function analyzeDuplicateGroup(language, inputs, output, parser, xmlValidator) {
  const directory = path.join(output, `cpd-${language}`);
  await mkdir(directory);
  // Safe names avoid PMD manifest comma/newline/trim semantics and OS argv limits.
  /** @type {Record<string, { path: string, sha256: string | null, encoding: string, hashbangAsComment?: boolean }>} */
  const mapping = {};
  for (const [index, file] of inputs.entries()) {
    const alias = `${index}.${file.extension}`;
    const originalText = file.text ?? "";
    // PMD rejects JS hashbangs (pmd/pmd#1756). Keep positions and the original source hash.
    const text = language === "ecmascript" ? originalText.replace(/^#!/, "//") : originalText;
    await writeFile(path.join(directory, alias), text, { flag: "wx" });
    mapping[alias] = { path: file.path, sha256: file.sha256, encoding: file.encoding };
    if (text !== originalText) {
      mapping[alias].hashbangAsComment = true;
    }
  }
  await writeJson(path.join(directory, "paths.json"), mapping);
  await writeFile(path.join(directory, "files.txt"), `${Object.keys(mapping).join("\n")}\n`, { flag: "wx" });
  // PMD 7.29+ --no-skip-blocks leaves C++'s default property enabled.
  // Explicitly clear the pattern so #if 0 code is still collected.
  const args = [
    "cpd",
    "--file-list",
    "files.txt",
    "--language",
    language,
    "--minimum-tokens",
    "1",
    "--skip-blocks-pattern",
    "",
    "--no-fail-on-violation",
    "--format",
    "xml",
    "--report-file",
    "report.xml",
  ];
  const command = await run("pmd", args, directory, path.join(directory, "pmd"));
  /** @type {DuplicateGroup} */
  const group = {
    language,
    status: "complete",
    command,
    report: `cpd-${language}/report.xml`,
    manifest: `cpd-${language}/paths.json`,
    requested: inputs.map((file) => file.path),
    files: [],
    duplications: [],
    errors: [],
    missing: [],
  };
  /** @param {unknown} filename */
  const originalPath = (filename) => {
    const name = typeof filename === "string" ? filename : "";
    return mapping[path.basename(name)]?.path ?? name;
  };
  try {
    const xml = await readFile(path.join(directory, "report.xml"), "utf8");
    const validation = xmlValidator.validate(xml);
    if (validation !== true) {
      throw new Error(`Invalid CPD XML: ${JSON.stringify(validation)}`);
    }
    const parsed = parser.parse(xml);
    const report = isRecord(parsed) && isRecord(parsed["pmd-cpd"]) ? parsed["pmd-cpd"] : null;
    if (!report) {
      throw new Error("CPD report has no pmd-cpd root");
    }
    group.pmdVersion = report.pmdVersion;
    group.files = list(report.file)
      .filter(isRecord)
      .map((file) => Object.assign({}, file, { path: originalPath(file.path) }));
    group.duplications = list(report.duplication)
      .filter(isRecord)
      .map((duplication) =>
        Object.assign({}, duplication, {
          file: list(duplication.file)
            .filter(isRecord)
            .map((file) => Object.assign({}, file, { path: originalPath(file.path) })),
        }),
      );
    group.errors = list(report.error)
      .filter(isRecord)
      .map((error) => Object.assign({}, error, { filename: originalPath(error.filename) }));
  } catch (error) {
    group.error = errorMessage(error);
  }
  const analyzed = new Set(group.files.map((file) => file.path));
  group.missing = group.requested.filter((filename) => !analyzed.has(filename));
  if (command.exitCode !== 0 || group.error !== undefined || group.errors.length > 0 || group.missing.length > 0) {
    group.status = "partial";
  }
  return group;
}

/**
 * @param {StructureFile[]} files
 * @param {string} output
 * @param {ToolModules} modules
 * @param {Map<string, string>} overrides
 * @returns {Promise<DuplicateEvidence>}
 */
async function duplicateEvidence(files, output, modules, overrides) {
  const parser = new modules.XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseAttributeValue: false,
    parseTagValue: false,
    trimValues: false,
    processEntities: false,
  });
  /** @type {DuplicateEvidence} */
  const result = {
    status: "complete",
    groups: [],
    unsupported: [],
    suppressionMarkers: [],
    limitations: [
      "PMD maximal lexical clone groups, not every repeated substring or semantic equivalence; whitespace/comments are ignored by the language lexer.",
      "Minimum one token is the nonempty token unit. Trivial coincidences are preserved for parent-model review, not ranked as smells.",
      "Project CPD-OFF/CPD-ON and language-specific suppression constructs remain effective; marker locations are textual evidence, not proof of a parsed comment.",
      "Extension routing follows PMD 7.29+ metadata; unfamiliar/ambiguous formats need an explicit language choice or a project-native analyzer.",
    ],
  };
  const versionPromise = run("pmd", ["--version"], output, path.join(output, "pmd-version"));
  /** @type {Map<string, Array<StructureFile & { extension: string }>>} */
  const groups = new Map();
  for (const file of files.filter((item) => item.status === "ready")) {
    const originalExtension = path.extname(file.path).slice(1);
    const extension = aliases.get(originalExtension) ?? originalExtension;
    const languages = [...cpdExtensions.entries()]
      .filter(([, extensions]) => extensions.includes(extension))
      .map(([language]) => language);
    const overrideLanguage = overrides.get(originalExtension);
    const language = overrideLanguage ?? (languages.length === 1 ? languages[0] : undefined);
    if (language === undefined || !languages.includes(language)) {
      result.unsupported.push({
        path: file.path,
        reason: languages.length > 1 ? "ambiguous_cpd_language" : "unsupported_cpd_language",
        languages,
      });
      continue;
    }
    for (const [index, line] of (file.text ?? "").split(/\r\n|\n|\r/).entries()) {
      for (const marker of line.matchAll(/CPD-(?:OFF|ON)/g)) {
        result.suppressionMarkers.push({ path: file.path, line: index + 1, marker: marker[0] });
      }
    }
    const existing = groups.get(language) ?? [];
    existing.push({ ...file, extension });
    groups.set(language, existing);
  }
  const entries = [...groups.entries()];
  /** @type {DuplicateGroup[]} */
  const groupResults = [];
  const concurrency = Math.max(1, Math.min(os.availableParallelism(), entries.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < entries.length) {
        const groupIndex = cursor;
        cursor += 1;
        const entry = entries[groupIndex];
        if (!entry) {
          break;
        }
        const [language, inputs] = entry;
        groupResults[groupIndex] = await analyzeDuplicateGroup(language, inputs, output, parser, modules.XMLValidator);
      }
    }),
  );
  result.groups.push(...groupResults);
  const version = await versionPromise;
  result.tool = { ...version, version: await readFile(path.join(output, "pmd-version.stdout.log"), "utf8") };
  if (
    version.exitCode !== 0 ||
    result.unsupported.length > 0 ||
    result.groups.some((group) => group.status !== "complete")
  ) {
    result.status = "partial";
  }
  result.coverage = {
    requested: files.filter((file) => file.status === "ready").length,
    analyzed: result.groups.reduce((sum, group) => sum + group.files.length, 0),
    unsupported: result.unsupported.length,
    errors: result.groups.reduce((sum, group) => sum + group.errors.length, 0),
    missing: result.groups.reduce((sum, group) => sum + group.missing.length, 0),
    cloneGroups: result.groups.reduce((sum, group) => sum + group.duplications.length, 0),
  };
  return result;
}

/**
 * @param {string} filename
 * @param {string | null} expectedSha
 * @returns {Promise<Buffer>}
 */
async function readVerifiedSnapshotBytes(filename, expectedSha) {
  if ((await realpath(filename)) !== filename) {
    throw new Error("Source path traverses a symlink");
  }
  const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const descriptor = await open(filename, openFlags);
  /** @type {Buffer} */
  let data;
  try {
    if (!(await descriptor.stat()).isFile()) {
      throw new Error("Source is not a regular file");
    }
    data = await descriptor.readFile();
  } finally {
    await descriptor.close();
  }
  if (!/^[a-f0-9]{64}$/.test(expectedSha ?? "") || sha256(data) !== expectedSha) {
    throw new Error("Source hash differs from inventory; recollect current evidence");
  }
  return data;
}

/**
 * @param {Record<string, unknown>} input
 * @param {string} root
 * @param {ToolModules["iconv"]} iconv
 * @returns {Promise<StructureFile>}
 */
async function readSnapshotFile(input, root, iconv) {
  const filePath = typeof input.path === "string" ? input.path : "";
  const fileSha = typeof input.sha256 === "string" ? input.sha256 : null;
  const inventoryStatus = typeof input.status === "string" ? input.status : "";
  const encoding = typeof input.encoding === "string" ? input.encoding : "utf-8";
  /** @type {StructureFile} */
  const file = { path: filePath, sha256: fileSha, inventoryStatus, encoding, status: "excluded" };
  if (!["analyzed", "unsupported", "parser_error"].includes(inventoryStatus)) {
    return file;
  }
  try {
    const data = await readVerifiedSnapshotBytes(path.join(root, file.path), file.sha256);
    const normalizedEncoding = file.encoding === "utf-8-sig" ? "utf-8" : file.encoding;
    if (!iconv.encodingExists(normalizedEncoding)) {
      throw new Error(`Unsupported source encoding: ${normalizedEncoding}`);
    }
    file.text = iconv.decode(data, normalizedEncoding);
    file.status = "ready";
  } catch (error) {
    file.status = "input_error";
    file.error = errorMessage(error);
  }
  return file;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isValidInventoryPath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !path.isAbsolute(value) &&
    value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..")
  );
}

/**
 * @param {unknown} rawInventory
 * @returns {{ root: string, scopes: unknown, files: Record<string, unknown>[], inventoryComplete: boolean }}
 */
function parseInventory(rawInventory) {
  if (
    !isRecord(rawInventory) ||
    typeof rawInventory.root !== "string" ||
    !path.isAbsolute(rawInventory.root) ||
    !Array.isArray(rawInventory.files)
  ) {
    throw new Error("Inventory requires an absolute root and files array");
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Record<string, unknown>[]} */
  const files = [];
  for (const file of rawInventory.files) {
    const filePath = isRecord(file) ? file.path : undefined;
    if (!isRecord(file) || !isValidInventoryPath(filePath) || seen.has(filePath)) {
      throw new Error(`Invalid or duplicate inventory path: ${String(filePath)}`);
    }
    seen.add(filePath);
    files.push(file);
  }
  const coverage = isRecord(rawInventory.coverage) ? rawInventory.coverage : undefined;
  return {
    root: rawInventory.root,
    scopes: rawInventory.scopes,
    files,
    inventoryComplete: coverage?.inventory_complete !== false,
  };
}

/**
 * @param {readonly string[] | undefined} options
 * @returns {Map<string, string>}
 */
function parseCpdOverrides(options) {
  /** @type {Map<string, string>} */
  const overrides = new Map();
  for (const option of options ?? []) {
    const [extension, language, extra] = option.replace(/^\./, "").split("=");
    const registered = language === undefined ? undefined : cpdExtensions.get(language);
    if (
      extra !== undefined ||
      extension === undefined ||
      language === undefined ||
      registered?.includes(extension) !== true
    ) {
      throw new Error(`--cpd-language needs a PMD registered extension=language pair: ${option}`);
    }
    overrides.set(extension, language);
  }
  return overrides;
}

/**
 * @param {StructureFile[]} files
 * @param {string} root
 * @returns {Promise<string[]>}
 */
async function detectSourceChanges(files, root) {
  /** @type {string[]} */
  const changes = [];
  for (const file of files.filter((item) => item.status === "ready")) {
    try {
      if (sha256(await readFile(path.join(root, file.path))) !== file.sha256) {
        changes.push(file.path);
      }
    } catch {
      changes.push(file.path);
    }
  }
  return changes;
}

/**
 * @param {Record<string, unknown> & { files: StructureFile[], sourceChanges: string[], status: string, graph?: GraphEvidence, duplicates?: DuplicateEvidence }} report
 * @param {{ inventoryComplete: boolean, files: Record<string, unknown>[] }} inventory
 * @param {string} root
 * @param {string} output
 * @param {string | undefined} toolsDir
 * @param {string | undefined} tsconfigOption
 * @param {Map<string, string>} overrides
 */
async function populateReport(report, inventory, root, output, toolsDir, tsconfigOption, overrides) {
  const toolsDirectory = path.resolve(toolsDir ?? path.join(output, "tooling"));
  const { modules, versions } = await loadTools(toolsDirectory, output, root);
  report.tools = { directory: toolsDirectory, versions };
  for (const input of inventory.files) {
    report.files.push(await readSnapshotFile(input, root, modules.iconv));
  }
  // Keep aliases rooted in the same physical path as the inventory (e.g. macOS /tmp).
  const tsConfig =
    tsconfigOption !== undefined && tsconfigOption.length > 0 ? await realpath(tsconfigOption) : undefined;
  report.graph = await graphEvidence(report.files, root, tsConfig, modules);
  report.duplicates = await duplicateEvidence(report.files, output, modules, overrides);
  // Dependency resolution still consults the live tree. Flag changes since the snapshot.
  report.sourceChanges = await detectSourceChanges(report.files, root);
  if (
    report.graph.status === "complete" &&
    report.duplicates.status === "complete" &&
    report.sourceChanges.length === 0 &&
    report.files.every((file) => file.status === "ready") &&
    inventory.inventoryComplete
  ) {
    report.status = "complete";
  }
}

/** @returns {Promise<void>} */
async function main() {
  const { values } = parseArgs({
    options: {
      inventory: { type: "string" },
      output: { type: "string" },
      "tools-dir": { type: "string" },
      tsconfig: { type: "string" },
      "cpd-language": { type: "string", multiple: true },
      help: { type: "boolean" },
    },
  });
  if (values.help === true) {
    console.log(
      "Usage: node structure.mjs --inventory inventory.json --output NEW_REPORT_DIR [--tools-dir REUSABLE_NPM_TOOLS] [--tsconfig PATH] [--cpd-language h=cpp]\nReport directory must have an existing parent outside the source root. Exit 2 means evidence was saved with coverage gaps.",
    );
    return;
  }
  const inventoryArg = values.inventory ?? "";
  const outputArg = values.output ?? "";
  if (inventoryArg.length === 0 || outputArg.length === 0) {
    throw new Error("--inventory and --output are required");
  }
  /** @type {unknown} */
  const rawInventory = JSON.parse(await readFile(inventoryArg, "utf8"));
  const inventory = parseInventory(rawInventory);
  const root = await realpath(inventory.root);
  const output = path.join(await realpath(path.dirname(path.resolve(outputArg))), path.basename(outputArg));
  if (within(output, root)) {
    throw new Error("Report directory must be outside the source root");
  }
  const overrides = parseCpdOverrides(values["cpd-language"]);
  await mkdir(output); // Exclusive: never reuse or replace an existing report.
  /** @type {Record<string, unknown> & { files: StructureFile[], sourceChanges: string[], status: string, graph?: GraphEvidence, duplicates?: DuplicateEvidence }} */
  const report = {
    schema_version: 1,
    root,
    scopes: inventory.scopes,
    inventory: path.resolve(inventoryArg),
    files: [],
    sourceChanges: [],
    tools: {},
    status: "partial",
  };
  try {
    await populateReport(report, inventory, root, output, values["tools-dir"], values.tsconfig, overrides);
  } catch (error) {
    report.error = errorMessage(error);
  }
  for (const file of report.files) {
    delete file.text;
  }
  report.coverage = {
    inventoryFiles: inventory.files.length,
    ready: report.files.filter((file) => file.status === "ready").length,
    excluded: report.files.filter((file) => file.status === "excluded").length,
    inputErrors: report.files.filter((file) => file.status === "input_error").length,
    sourceChanges: report.sourceChanges.length,
  };
  await writeJson(path.join(output, "structure.json"), report);
  console.log(path.join(output, "structure.json"));
  if (report.status !== "complete") {
    process.exitCode = 2;
  }
}

main().catch((/** @type {unknown} */ error) => {
  console.error(`structure: ${errorMessage(error)}`);
  process.exitCode = 1;
});
