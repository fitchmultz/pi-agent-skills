import { isBuiltin } from "node:module";
import path from "node:path";
import { errorMessage, isNonSourcePath, posix } from "./structure-evidence.mjs";

/** @import { StructureFile } from "./structure-evidence.mjs" */
/** @import { ToolModules } from "./structure-tools.mjs" */

/**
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
 */

const graphExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const scriptExtensions = new Set([".cjs"]);
const typescriptExtensions = new Set([".ts", ".tsx", ".mts", ".cts"]);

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
export async function graphEvidence(files, root, tsConfig, modules) {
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
