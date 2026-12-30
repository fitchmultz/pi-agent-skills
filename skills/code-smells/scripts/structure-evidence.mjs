import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * @typedef {{
 *   path: string,
 *   sha256: string | null,
 *   inventoryStatus: string,
 *   encoding: string,
 *   status: string,
 *   text?: string,
 *   error?: string,
 * }} StructureFile
 * @typedef {{ encodingExists: (encoding: string) => boolean, decode: (data: Buffer, encoding: string) => string }} SourceDecoder
 * @typedef {{ root: string, scopes: unknown, files: Record<string, unknown>[], inventoryComplete: boolean }} Inventory
 */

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

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {string} value */
export const posix = (value) => value.split(path.sep).join("/");

/**
 * @param {string} child
 * @param {string} parent
 */
export const within = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`);
/** @param {string} filePath */
export function isNonSourcePath(filePath) {
  const name = path.basename(filePath).toLowerCase();
  return nonSourceNames.has(name) || nonSourceExtensions.has(path.extname(name));
}
/** @param {string | Buffer} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/**
 * @param {string} file
 * @param {unknown} value
 */
export const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });

/**
 * @param {unknown} error
 * @returns {string}
 */
export const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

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
 * @param {SourceDecoder} iconv
 * @returns {Promise<StructureFile>}
 */
export async function readSnapshotFile(input, root, iconv) {
  const filePath = typeof input["path"] === "string" ? input["path"] : "";
  const fileSha = typeof input["sha256"] === "string" ? input["sha256"] : null;
  const inventoryStatus = typeof input["status"] === "string" ? input["status"] : "";
  const encoding = typeof input["encoding"] === "string" ? input["encoding"] : "utf-8";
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
 * @returns {Inventory}
 */
export function parseInventory(rawInventory) {
  if (
    !isRecord(rawInventory) ||
    typeof rawInventory["root"] !== "string" ||
    !path.isAbsolute(rawInventory["root"]) ||
    !Array.isArray(rawInventory["files"])
  ) {
    throw new Error("Inventory requires an absolute root and files array");
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Record<string, unknown>[]} */
  const files = [];
  for (const file of rawInventory["files"]) {
    const filePath = isRecord(file) ? file["path"] : undefined;
    if (!isRecord(file) || !isValidInventoryPath(filePath) || seen.has(filePath)) {
      throw new Error(`Invalid or duplicate inventory path: ${String(filePath)}`);
    }
    seen.add(filePath);
    files.push(file);
  }
  const coverage = isRecord(rawInventory["coverage"]) ? rawInventory["coverage"] : undefined;
  return {
    root: rawInventory["root"],
    scopes: rawInventory["scopes"],
    files,
    inventoryComplete: coverage?.["inventory_complete"] !== false,
  };
}

/**
 * @param {StructureFile[]} files
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function detectSourceChanges(files, root) {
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
