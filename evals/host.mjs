import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRecord, parseJson } from "./inputs.mjs";

/**
 * @typedef {NonNullable<NonNullable<Parameters<PiSdk["createAgentSession"]>[0]>["customTools"]>[number]} PiToolDefinition
 * @typedef {typeof import("@earendil-works/pi-coding-agent")} PiSdk
 * @typedef {{
 *   label: string,
 *   version: string,
 *   sdk: string,
 *   resourceRoot: string,
 *   sdkSha256: string,
 *   sourceCommit: string | undefined,
 *   provider: string,
 *   model: string,
 *   api: string,
 *   contextWindow: number,
 *   maxTokens: number,
 * }} HostIdentity
 * @typedef {{
 *   sdk: PiSdk,
 *   root: string,
 *   modelRuntime: Awaited<ReturnType<PiSdk["ModelRuntime"]["create"]>>,
 *   model: NonNullable<ReturnType<Awaited<ReturnType<PiSdk["ModelRuntime"]["create"]>>["getModel"]>>,
 *   identity: HostIdentity,
 * }} EvalHost
 */

/** @type {readonly ["off", "minimal", "low", "medium", "high", "xhigh", "max"]} */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** @typedef {(typeof THINKING_LEVELS)[number]} EvalThinkingLevel */

/**
 * @param {unknown} model
 * @returns {EvalThinkingLevel[]}
 */
export function supportedThinkingLevels(model) {
  if (!isRecord(model) || model["reasoning"] !== true) {
    return ["off"];
  }
  const thinkingLevelMap = isRecord(model["thinkingLevelMap"]) ? model["thinkingLevelMap"] : {};
  return THINKING_LEVELS.filter((level) => {
    const mapped = thinkingLevelMap[level];
    if (mapped === null) {
      return false;
    }
    if (level === "xhigh" || level === "max") {
      return mapped !== undefined;
    }
    return true;
  });
}

const REQUIRED_SDK_FUNCTIONS = [
  "getPackageDir",
  "getAgentDir",
  "defineTool",
  "DefaultResourceLoader",
  "createReadToolDefinition",
  "createLsToolDefinition",
  "createWriteToolDefinition",
  "createEditToolDefinition",
  "createBashToolDefinition",
  "createAgentSession",
];

/** @type {readonly [string, string][]} */
const REQUIRED_SDK_STATIC_METHODS = [
  ["ModelRuntime", "create"],
  ["SettingsManager", "inMemory"],
  ["SessionManager", "inMemory"],
];

/**
 * Validates the dynamically imported Pi SDK module exports required by the eval harness.
 * @param {unknown} value
 * @returns {asserts value is PiSdk}
 */
function assertPiSdk(value) {
  assert(isRecord(value), "Selected host module must export an object");
  for (const name of REQUIRED_SDK_FUNCTIONS) {
    assert(typeof value[name] === "function", `Selected Pi SDK is missing export ${name}`);
  }
  for (const [namespace, method] of REQUIRED_SDK_STATIC_METHODS) {
    /** @type {unknown} */
    const owner = value[namespace];
    assert(
      (typeof owner === "object" && owner !== null) || typeof owner === "function",
      `Selected Pi SDK is missing export ${namespace}.${method}`,
    );
    assert(
      typeof Reflect.get(owner, method) === "function",
      `Selected Pi SDK is missing export ${namespace}.${method}`,
    );
  }
}

/**
 * @param {{
 *   index?: string | undefined,
 *   provider?: string | undefined,
 *   modelId?: string | undefined,
 *   authPath?: string | undefined,
 * }} [options]
 * @returns {Promise<EvalHost>}
 */
export async function createHost({
  index = process.env["PI_HOST_INDEX"],
  provider = "openai-codex",
  modelId = "gpt-6.3-astra",
  authPath,
} = {}) {
  const url =
    index !== undefined ? pathToFileURL(resolve(index)).href : import.meta.resolve("@earendil-works/pi-coding-agent");
  const root = await realpath(fileURLToPath(new URL("..", url)));
  assert(
    (await realpath(fileURLToPath(url))) === join(root, "dist", "index.js"),
    "Select the native SDK index, not a CLI or another package",
  );
  process.env["PI_PACKAGE_DIR"] = root;
  /** @type {unknown} */
  const rawSdk = await import(url);
  assertPiSdk(rawSdk);
  const sdk = rawSdk;
  const resourceRoot = await realpath(sdk.getPackageDir());
  assert(resourceRoot === root, "Native SDK resources must belong to the selected host");
  const manifestPath = join(root, "package.json");
  const manifest = parseJson(await readFile(manifestPath, "utf8"), manifestPath);
  const version = isRecord(manifest) && typeof manifest["version"] === "string" ? manifest["version"] : "";
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: authPath ?? join(sdk.getAgentDir(), "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = modelRuntime.getModel(provider, modelId);
  assert(model, `Model unavailable in this host: ${provider}/${modelId}; no fallback is allowed`);
  const receiptPath = resolve(root, "../../..", "fork-release.json");
  const receipt = existsSync(receiptPath) ? parseJson(await readFile(receiptPath, "utf8"), receiptPath) : undefined;
  const sourceCommit = isRecord(receipt) && typeof receipt["commit"] === "string" ? receipt["commit"] : undefined;
  return {
    sdk,
    root,
    modelRuntime,
    model,
    identity: {
      label: process.env["PI_COMPAT_HOST"] ?? "installed",
      version,
      sdk: fileURLToPath(url),
      resourceRoot,
      sdkSha256: createHash("sha256")
        .update(await readFile(fileURLToPath(url)))
        .digest("hex"),
      sourceCommit,
      provider: model.provider,
      model: model.id,
      api: model.api,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    },
  };
}
