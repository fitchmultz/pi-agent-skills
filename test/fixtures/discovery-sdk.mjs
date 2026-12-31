import assert from "node:assert/strict";
import { isRecord } from "../../test-support/source-files.mjs";

/**
 * @typedef {typeof import("@earendil-works/pi-coding-agent")} PiSdk
 */

/**
 * @param {unknown} value
 * @returns {asserts value is Pick<PiSdk, "DefaultResourceLoader" | "SettingsManager">}
 */
function assertHostExports(value) {
  assert.ok(isRecord(value), "Selected host module must export an object");
  assert.equal(typeof value["DefaultResourceLoader"], "function", "Host module must export DefaultResourceLoader");
  assert.ok(
    (typeof value["SettingsManager"] === "object" || typeof value["SettingsManager"] === "function") &&
      value["SettingsManager"] !== null &&
      typeof Reflect.get(value["SettingsManager"], "inMemory") === "function",
    "Host module must export SettingsManager.inMemory",
  );
}

const [, , index, cwd, agentDir, packed] = process.argv;
assert(index !== undefined && cwd !== undefined && agentDir !== undefined && packed !== undefined);
/** @type {unknown} */
const sdk = await import(index);
assertHostExports(sdk);
const { DefaultResourceLoader, SettingsManager } = sdk;
const settingsManager = SettingsManager.inMemory({ packages: [packed] });
const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true });
await loader.reload();
const { skills, diagnostics } = loader.getSkills();
assert.deepEqual(diagnostics, []);
assert.deepEqual(loader.getExtensions().errors, []);
assert.equal(loader.getExtensions().extensions.length, 0, "This is a skills bundle, not a runtime extension");
process.stdout.write(
  JSON.stringify(
    skills.map(({ name, filePath, description, disableModelInvocation, sourceInfo }) => ({
      name,
      filePath,
      description,
      disableModelInvocation,
      origin: sourceInfo.origin,
    })),
  ),
);
