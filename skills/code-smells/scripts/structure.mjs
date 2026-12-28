#!/usr/bin/env node
// Collect evidence only: no smell thresholds, ranking, or presentation limits.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
 *   moduleType: { fromSource: (ast: unknown) => string },
 *   ts: typeof import("typescript"),
 *   cabinet: ((options: Record<string, unknown>) => unknown) & {
 *     getLookup: (ext: string) => unknown,
 *     register: (ext: string, fn: unknown) => void,
 *   },
 *   Walker: new (options?: Record<string, unknown>) => { parse: (source: string) => unknown },
 *   Graph: new (options: { directed: boolean }) => {
 *     setNode: (name: string) => void,
 *     setEdge: (from: string, to: string) => void,
 *     nodes: () => string[],
 *     successors: (name: string) => string[] | undefined,
 *   },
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
const graphExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const scriptExtensions = new Set([".cjs"]);
const typescriptExtensions = new Set([".ts", ".tsx", ".mts", ".cts"]);
const nonSourceExtensions = new Set(
  ".adoc .asciidoc .cfg .conf .csv .ini .json .json5 .jsonc .lock .log .markdown .md .properties .rst .toml .tsv .txt .yaml .yml".split(
    " ",
  ),
);
const nonSourceNames = new Set(
  ".babelrc .dockerignore .editorconfig .env .eslintignore .eslintrc .gitattributes .gitignore .gitmodules .npmignore .npmrc .nvmrc .prettierignore .prettierrc .python-version .ruby-version .tool-versions .yarnrc authors changelog changes codeowners contributors copying funding licence license notice readme security support".split(
    " ",
  ),
);
// Static PMD 7.29+ extension metadata; refresh from the latest PMD registrations when new formats are needed.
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
 * @param {string} a
 * @param {string} b
 */
const compareStrings = (a, b) => {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
};
/**
 * @param {string} child
 * @param {string} parent
 */
const within = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`);
/** @param {string} filePath */
function isNonSourcePath(filePath) {
  const name = path.basename(filePath).toLowerCase();
  return nonSourceNames.has(name) || nonSourceExtensions.has(path.extname(name));
}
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
 * @param {"npm" | "pmd"} command
 * @param {string[]} args
 */
export function windowsInvocation(command, args) {
  if (command === "npm") {
    const bundled = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    const npmCli = [process.env.npm_execpath, bundled].find(
      (file) => file !== undefined && path.basename(file) === "npm-cli.js" && existsSync(file),
    );
    if (npmCli !== undefined) {
      return { executable: process.execPath, argv: [npmCli, ...args], options: {} };
    }
  }
  if (args.some((arg) => /["\r\n]/.test(arg))) {
    throw new Error("Windows batch arguments cannot contain quotes or line breaks");
  }
  // cmd expands the variable once, keeping literal %NAME% and (with /v:off) ! in paths.
  const wrapper = command === "npm" ? "npm.cmd" : "pmd.bat";
  const quoted = args.map((arg) => `"${arg}"`).join(" ");
  return {
    executable: process.env.ComSpec ?? "cmd.exe",
    argv: ["/d", "/s", "/v:off", "/c", `"${wrapper} %CODE_SMELLS_ARGS%"`],
    options: { windowsVerbatimArguments: true, env: { ...process.env, CODE_SMELLS_ARGS: quoted } },
  };
}

/**
 * Stream subprocess output to disk, without exec's buffer limit or an invented timeout.
 * @param {"npm" | "pmd"} command
 * @param {string[]} args
 * @param {string} directory
 * @param {string} prefix
 * @returns {Promise<CommandResult>}
 */
async function run(command, args, directory, prefix) {
  const { executable, argv, options } =
    process.platform === "win32" ? windowsInvocation(command, args) : { executable: command, argv: args, options: {} };
  const stdout = await open(`${prefix}.stdout.log`, "wx");
  const stderr = await open(`${prefix}.stderr.log`, "wx");
  try {
    return await new Promise((resolve) => {
      const child = spawn(executable, argv, {
        cwd: directory,
        stdio: ["ignore", stdout.fd, stderr.fd],
        ...options,
      });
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
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function requireRecord(value, label) {
  if (!isRecord(value)) {
    throw new Error(`Invalid ${label} module`);
  }
  return value;
}

/** @param {unknown} cabinet */
function isCabinet(cabinet) {
  return (
    typeof cabinet === "function" &&
    "getLookup" in cabinet &&
    typeof cabinet.getLookup === "function" &&
    "register" in cabinet &&
    typeof cabinet.register === "function"
  );
}

/**
 * @param {Record<keyof ToolModules, unknown>} tools
 * @returns {asserts tools is ToolModules}
 */
function assertToolModules(tools) {
  const { precinct, cabinet, moduleType, ts, Walker, Graph, XMLParser, XMLValidator, iconv } = tools;
  if (typeof precinct !== "function" || typeof Walker !== "function") {
    throw new Error("Invalid precinct or node-source-walk module");
  }
  if (!isCabinet(cabinet)) {
    throw new Error("Invalid filing-cabinet module");
  }
  if (
    typeof moduleType !== "function" ||
    !("fromSource" in moduleType) ||
    typeof moduleType.fromSource !== "function"
  ) {
    throw new Error("Invalid module-definition module");
  }
  if (!isRecord(ts)) {
    throw new Error("Invalid TypeScript module");
  }
  if (typeof Graph !== "function") {
    throw new Error("Invalid @dagrejs/graphlib module");
  }
  if (typeof XMLParser !== "function" || !isRecord(XMLValidator) || typeof XMLValidator.validate !== "function") {
    throw new Error("Invalid fast-xml-parser module");
  }
  if (!isRecord(iconv) || typeof iconv.encodingExists !== "function" || typeof iconv.decode !== "function") {
    throw new Error("Invalid iconv-lite module");
  }
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {ToolModules}
 */
function validateTools(raw) {
  const graphlib = requireRecord(raw["@dagrejs/graphlib"], "@dagrejs/graphlib");
  const xml = requireRecord(raw["fast-xml-parser"], "fast-xml-parser");
  const tools = {
    precinct: raw.precinct,
    cabinet: raw["filing-cabinet"],
    moduleType: raw["module-definition"],
    ts: raw.typescript,
    Graph: graphlib.Graph,
    Walker: raw["node-source-walk"],
    XMLParser: xml.XMLParser,
    XMLValidator: xml.XMLValidator,
    iconv: raw["iconv-lite"],
  };
  assertToolModules(tools);
  return tools;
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
      const stderr = (await readFile(path.join(output, "npm-install.stderr.log"), "utf8")).trim();
      const detail = install.error ?? (stderr.length > 0 ? stderr : `exit code ${String(install.exitCode)}`);
      throw new Error(`Tool installation failed: ${detail}`);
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
  const cabinetRequire = createRequire(require.resolve("filing-cabinet"));
  loaded.typescript = cabinetRequire("typescript");
  loaded["module-definition"] = requireRecord(cabinetRequire("module-definition"), "module-definition").default;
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
 *   resolver: { tsConfig?: import("typescript").ParsedCommandLine, tsConfigPath?: string },
 *   modules: ToolModules,
 *   inputs: Set<string>,
 *   graph: InstanceType<ToolModules["Graph"]>,
 *   result: GraphEvidence,
 * }} GraphContext
 */

/**
 * @param {ToolModules["Walker"]} Walker
 * @param {string} sourceText
 * @param {string} extension
 * @returns {unknown}
 */
function parseGraphAst(Walker, sourceText, extension) {
  const parseScript = () => new Walker({ sourceType: "script", allowReturnOutsideFunction: true }).parse(sourceText);
  if (scriptExtensions.has(`.${extension}`)) {
    return parseScript();
  }
  try {
    return new Walker().parse(sourceText);
  } catch (error) {
    if (extension === "js") {
      try {
        return parseScript();
      } catch {
        // Report the original module parse failure.
      }
    }
    throw error;
  }
}

/**
 * @param {StructureFile} file
 * @param {GraphContext} context
 */
function analyzeGraphFile(file, context) {
  const filename = path.join(context.root, file.path);
  context.graph.setNode(file.path);
  try {
    const sourceText = file.text ?? "";
    // Parse the verified snapshot once. Precinct swallows JS parse errors on text input.
    const extension = path.extname(filename).slice(1).toLowerCase();
    const ast = typescriptExtensions.has(`.${extension}`)
      ? undefined
      : parseGraphAst(context.modules.Walker, sourceText, extension);
    /** @type {string} */
    let type;
    if (["js", "jsx"].includes(extension)) {
      type = context.modules.moduleType.fromSource(ast);
    } else if (extension === "mts" || extension === "cts") {
      type = "ts";
    } else {
      type = extension;
    }
    const rawImports = context.modules.precinct(ast ?? sourceText, {
      es6: { mixedImports: true },
      ts: { mixedImports: true },
      tsx: { mixedImports: true },
      type,
    });
    const imports = Array.isArray(rawImports) ? rawImports : [];
    context.result.files.push(file.path);
    // AMD IDs are rooted in the project. Node package names must not match same-named source files.
    const directory = type === "amd" ? context.root : path.join(context.root, "node_modules");
    for (const specifier of imports) {
      if (typeof specifier !== "string" || specifier.startsWith("node:") || (type !== "amd" && isBuiltin(specifier))) {
        continue;
      }
      resolveGraphEdge(context, file.path, specifier, filename, ast, directory);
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
 * @param {string} directory
 */
function resolveGraphEdge(context, filePath, specifier, filename, ast, directory) {
  const { root, resolver, modules, inputs, graph, result } = context;
  try {
    const target = modules.cabinet({ partial: specifier, filename, directory, ast, ...resolver });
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
 * @typedef {{
 *   nextIndex: number,
 *   index: Map<string, number>,
 *   lowlink: Map<string, number>,
 *   onStack: Set<string>,
 *   stack: string[],
 *   components: string[][],
 * }} TarjanState
 * @typedef {{ node: string, successors: string[], cursor: number }} TarjanFrame
 */

/**
 * @param {InstanceType<ToolModules["Graph"]>} graph
 * @param {string} node
 * @param {TarjanState} state
 * @param {TarjanFrame[]} work
 */
function openTarjanNode(graph, node, state, work) {
  state.index.set(node, state.nextIndex);
  state.lowlink.set(node, state.nextIndex);
  state.nextIndex += 1;
  state.stack.push(node);
  state.onStack.add(node);
  work.push({ node, successors: graph.successors(node) ?? [], cursor: 0 });
}

/**
 * @param {TarjanState} state
 * @param {TarjanFrame} frame
 * @param {TarjanFrame[]} work
 */
function closeTarjanNode(state, frame, work) {
  work.pop();
  const parent = work.at(-1);
  if (parent !== undefined) {
    state.lowlink.set(parent.node, Math.min(state.lowlink.get(parent.node) ?? 0, state.lowlink.get(frame.node) ?? 0));
  }
  if (state.lowlink.get(frame.node) !== state.index.get(frame.node)) {
    return;
  }
  /** @type {string[]} */
  const component = [];
  for (;;) {
    const member = state.stack.pop();
    if (member === undefined) {
      break;
    }
    state.onStack.delete(member);
    component.push(member);
    if (member === frame.node) {
      break;
    }
  }
  state.components.push(component);
}

/**
 * Iterative Tarjan strongly connected components.
 * @param {InstanceType<ToolModules["Graph"]>} graph
 * @returns {string[][]}
 */
function stronglyConnectedComponents(graph) {
  /** @type {TarjanState} */
  const state = {
    nextIndex: 0,
    index: new Map(),
    lowlink: new Map(),
    onStack: new Set(),
    stack: [],
    components: [],
  };
  for (const root of graph.nodes()) {
    if (state.index.has(root)) {
      continue;
    }
    /** @type {TarjanFrame[]} */
    const work = [];
    openTarjanNode(graph, root, state, work);
    while (work.length > 0) {
      const frame = work.at(-1);
      if (frame === undefined) {
        break;
      }
      if (frame.cursor >= frame.successors.length) {
        closeTarjanNode(state, frame, work);
        continue;
      }
      const next = frame.successors[frame.cursor];
      frame.cursor += 1;
      if (next === undefined) {
        continue;
      }
      if (state.index.has(next)) {
        if (state.onStack.has(next)) {
          state.lowlink.set(frame.node, Math.min(state.lowlink.get(frame.node) ?? 0, state.index.get(next) ?? 0));
        }
        continue;
      }
      openTarjanNode(graph, next, state, work);
    }
  }
  return state.components;
}

/**
 * @param {InstanceType<ToolModules["Graph"]>} graph
 * @returns {Array<{ members: string[], edges: Array<{ from: string, to: string }> }>}
 */
function buildCyclicComponents(graph) {
  /** @type {Array<{ members: string[], edges: Array<{ from: string, to: string }> }>} */
  const cycles = [];
  for (const members of stronglyConnectedComponents(graph)) {
    const only = members.length === 1 ? members[0] : undefined;
    if (only !== undefined && !(graph.successors(only) ?? []).includes(only)) {
      continue;
    }
    const group = new Set(members);
    /** @type {Array<{ from: string, to: string }>} */
    const edges = [];
    for (const member of members) {
      for (const target of graph.successors(member) ?? []) {
        if (group.has(target)) {
          edges.push({ from: member, to: target });
        }
      }
    }
    edges.sort((a, b) => {
      const from = compareStrings(a.from, b.from);
      return from === 0 ? compareStrings(a.to, b.to) : from;
    });
    cycles.push({ members: members.sort(compareStrings), edges });
  }
  return cycles;
}

/**
 * @param {ToolModules["cabinet"]} cabinet
 * @param {StructureFile[]} eligible
 */
function registerGraphLookups(cabinet, eligible) {
  /** @type {ReadonlyArray<readonly [string, string]>} */
  const fallbacks = [
    [".mjs", ".js"],
    [".cjs", ".js"],
    [".mts", ".ts"],
    [".cts", ".ts"],
  ];
  for (const [extension, base] of fallbacks) {
    const lookup = cabinet.getLookup(extension);
    if (lookup === undefined || lookup === null) {
      cabinet.register(extension, cabinet.getLookup(base));
    }
  }
  // Cabinet selects its resolver by the literal source extension.
  for (const file of eligible) {
    const extension = path.extname(file.path);
    const lookup = cabinet.getLookup(extension);
    if (lookup !== undefined && lookup !== null) {
      continue;
    }
    const normalized = cabinet.getLookup(extension.toLowerCase());
    if (normalized !== undefined && normalized !== null) {
      cabinet.register(extension, normalized);
    }
  }
}

/**
 * @param {ToolModules["ts"]} ts
 * @param {string | undefined} option
 * @param {GraphEvidence} result
 * @returns {GraphContext["resolver"]}
 */
function readResolverConfig(ts, option, result) {
  if (option === undefined || option.length === 0) {
    return {};
  }
  const filename = path.resolve(option);
  const tsConfigPath = ts.sys.realpath?.(filename) ?? filename;
  /** @param {import("typescript").Diagnostic} diagnostic */
  function report(diagnostic) {
    // The inventory supplies our inputs, not the project's files/include patterns.
    if (diagnostic.code === 18002 || diagnostic.code === 18003) {
      return;
    }
    result.parseErrors.push({
      path: diagnostic.file?.fileName ?? tsConfigPath,
      error: `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
    });
  }
  const tsConfig = ts.getParsedCommandLineOfConfigFile(tsConfigPath, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: report,
  });
  if (tsConfig === undefined) {
    return {};
  }
  for (const diagnostic of ts.getConfigFileParsingDiagnostics(tsConfig)) {
    report(diagnostic);
  }
  return { tsConfig, tsConfigPath };
}

/**
 * @param {StructureFile[]} files
 * @param {string} root
 * @param {string | undefined} tsConfig
 * @param {ToolModules} modules
 * @returns {Promise<GraphEvidence>}
 */
async function graphEvidence(files, root, tsConfig, modules) {
  const { cabinet, Graph } = modules;
  // The generic lookup invents paths without checking that the dependency exists.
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
    if (isNonSourcePath(file.path)) {
      return false;
    }
    if (!graphExtensions.has(path.extname(file.path).toLowerCase())) {
      result.unsupported.push({ path: file.path, reason: "unsupported_graph_language" });
      return false;
    }
    return true;
  });
  registerGraphLookups(cabinet, eligible);
  const inputs = new Set(eligible.map((file) => path.join(root, file.path)));
  const graph = new Graph({ directed: true });
  const resolver = readResolverConfig(modules.ts, tsConfig, result);
  /** @type {GraphContext} */
  const context = { root, resolver, modules, inputs, graph, result };
  for (const file of eligible) {
    analyzeGraphFile(file, context);
  }
  result.graph = Object.fromEntries(
    graph
      .nodes()
      .sort(compareStrings)
      .map((file) => [file, (graph.successors(file) ?? []).sort(compareStrings)]),
  );
  result.cyclicComponents = buildCyclicComponents(graph);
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
 * @param {string} output
 * @returns {Promise<string>}
 */
async function readPmdVersion(output) {
  const raw = await readFile(path.join(output, "pmd-version.stdout.log"), "utf8");
  const match = /(?:^|\n)\s*PMD\s+([^\s(]+)/.exec(raw);
  return match?.[1] ?? "";
}

/**
 * @param {StructureFile[]} files
 * @param {Map<string, string>} overrides
 * @param {DuplicateEvidence} result
 * @returns {Map<string, Array<StructureFile & { extension: string }>>}
 */
function collectCloneGroups(files, overrides, result) {
  /** @type {Map<string, Array<StructureFile & { extension: string }>>} */
  const groups = new Map();
  const ready = files.filter((item) => item.status === "ready" && !isNonSourcePath(item.path));
  for (const file of ready) {
    const originalExtension = path.extname(file.path).slice(1).toLowerCase();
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
  return groups;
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
  const groups = collectCloneGroups(files, overrides, result);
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
  result.tool = { ...version, version: await readPmdVersion(output) };
  if (
    version.exitCode !== 0 ||
    result.unsupported.length > 0 ||
    result.groups.some((group) => group.status !== "complete")
  ) {
    result.status = "partial";
  }
  result.coverage = {
    requested: files.filter((file) => file.status === "ready" && !isNonSourcePath(file.path)).length,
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
    (process.platform !== "win32" || !value.includes("\\")) &&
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
    const [rawExtension, rawLanguage, extra] = option.replace(/^\./, "").split("=");
    const extension = rawExtension?.toLowerCase();
    const language = rawLanguage?.toLowerCase();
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
 * @param {{ directory: string, modules: ToolModules, versions: Record<string, string> }} tools
 * @param {string | undefined} tsConfig
 * @param {Map<string, string>} overrides
 */
async function populateReport(report, inventory, root, output, tools, tsConfig, overrides) {
  const { directory, modules, versions } = tools;
  report.tools = { directory, versions };
  for (const input of inventory.files) {
    report.files.push(await readSnapshotFile(input, root, modules.iconv));
  }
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

/** @param {string} output */
async function createOutputDirectory(output) {
  try {
    await mkdir(output);
  } catch (error) {
    if (isRecord(error) && error.code === "EEXIST") {
      throw new Error(`Report directory already exists: ${output}`, { cause: error });
    }
    throw error;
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
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(
      "Usage: node structure.mjs --inventory inventory.json --output NEW_REPORT_DIR [--tools-dir REUSABLE_NPM_TOOLS] [--tsconfig PATH] [--cpd-language h=cpp]\nReport directory must have an existing parent outside the project root. Exit 2 means evidence was saved with coverage gaps.",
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
    throw new Error("Report directory must be outside the project root");
  }
  const overrides = parseCpdOverrides(values["cpd-language"]);
  const toolsDirectory = path.resolve(values["tools-dir"] ?? path.join(output, "tooling"));
  await createOutputDirectory(output);
  try {
    const tools = await loadTools(toolsDirectory, output, root);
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
      await populateReport(
        report,
        inventory,
        root,
        output,
        { directory: toolsDirectory, ...tools },
        values.tsconfig,
        overrides,
      );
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
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

/** @param {string} file */
function canonicalPath(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

if (process.argv[1] !== undefined && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  main().catch((/** @type {unknown} */ error) => {
    console.error(`structure: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
