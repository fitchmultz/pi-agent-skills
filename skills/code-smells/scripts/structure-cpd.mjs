import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorMessage, isNonSourcePath, isRecord, writeJson } from "./structure-evidence.mjs";
import { run } from "./structure-tools.mjs";

/** @import { StructureFile } from "./structure-evidence.mjs" */
/** @import { CommandResult, ToolModules } from "./structure-tools.mjs" */

/**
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
 */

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
 * @returns {unknown[]}
 */
const list = (value) => {
  if (value === null || value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
};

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
    group.pmdVersion = report["pmdVersion"];
    group.files = list(report["file"])
      .filter(isRecord)
      .map((file) => Object.assign({}, file, { path: originalPath(file["path"]) }));
    group.duplications = list(report["duplication"])
      .filter(isRecord)
      .map((duplication) =>
        Object.assign({}, duplication, {
          file: list(duplication["file"])
            .filter(isRecord)
            .map((file) => Object.assign({}, file, { path: originalPath(file["path"]) })),
        }),
      );
    group.errors = list(report["error"])
      .filter(isRecord)
      .map((error) => Object.assign({}, error, { filename: originalPath(error["filename"]) }));
  } catch (error) {
    group.error = errorMessage(error);
  }
  const analyzed = new Set(group.files.map((file) => file["path"]));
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
export async function duplicateEvidence(files, output, modules, overrides) {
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
 * @param {readonly string[] | undefined} options
 * @returns {Map<string, string>}
 */
export function parseCpdOverrides(options) {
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
