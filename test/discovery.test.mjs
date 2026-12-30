import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRuntimeSkillFile } from "../roam/bundle.mjs";
import {
  compareStrings,
  filesUnder,
  isRecord,
  MANUAL_ONLY_SKILLS,
  packAndExtract,
  parseJson,
  skillNames,
} from "../test-support/source-files.mjs";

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

const envHostIndex = process.env["PI_HOST_INDEX"];
const hostIndex =
  envHostIndex !== undefined && envHostIndex.length > 0
    ? pathToFileURL(envHostIndex).href
    : import.meta.resolve("@earendil-works/pi-coding-agent");
/** @type {unknown} */
const rawHostModule = await import(hostIndex);
assertHostExports(rawHostModule);
const { DefaultResourceLoader, SettingsManager } = rawHostModule;
const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * @param {string} packageDir
 * @param {string} cwd
 * @param {string} agentDir
 * @param {string} temp
 * @param {readonly string[]} expected
 */
function verifyBundledCli(packageDir, cwd, agentDir, temp, expected) {
  // The bundled CLI has a different loader/alias boundary from the public SDK.
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [join(temp, "package")] }));
  const hostEnv =
    process.platform === "win32"
      ? { SystemRoot: process.env["SystemRoot"], USERPROFILE: temp, PATH: dirname(process.execPath) }
      : { PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin` };
  const env = { ...hostEnv, HOME: temp, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_PACKAGE_DIR: packageDir };
  const output = execFileSync(
    process.execPath,
    [
      join(packageDir, "dist/bundle/cli.js"),
      "--offline",
      "--mode",
      "rpc",
      "--no-session",
      "--no-approve",
      "-ne",
      "-np",
      "-nc",
      "--no-themes",
    ],
    {
      cwd,
      env,
      encoding: "utf8",
      timeout: 30000,
      input: '{"id":"skills","type":"get_commands"}\n',
    },
  );
  const response = output
    .split("\n")
    .filter((line) => line.length > 0)
    .map(parseJson)
    .find((event) => isRecord(event) && event["id"] === "skills");
  assert.ok(isRecord(response), output);
  assert.equal(response["success"], true, output);
  assert.ok(isRecord(response["data"]) && Array.isArray(response["data"]["commands"]), output);
  const skillCommands = response["data"]["commands"]
    .filter((command) => isRecord(command) && command["source"] === "skill")
    .map((command) => {
      assert.ok(isRecord(command) && typeof command["name"] === "string", output);
      return command["name"];
    })
    .sort(compareStrings);
  assert.deepEqual(skillCommands, expected.map((name) => `skill:${name}`).sort(compareStrings));
}

await test("native discovery finds all packed skills and retains their scripts and references", async (t) => {
  const packageDir = fileURLToPath(new URL("..", hostIndex));
  const rawHost = parseJson(readFileSync(join(packageDir, "package.json"), "utf8"));
  assert.ok(isRecord(rawHost) && typeof rawHost["version"] === "string", "Host package.json must declare a version");
  const hostVersion = rawHost["version"];
  const expectedPackageDir = process.env["PI_COMPAT_EXPECTED_PACKAGE_DIR"];
  if (expectedPackageDir !== undefined && expectedPackageDir.length > 0) {
    assert.equal(realpathSync(packageDir), realpathSync(expectedPackageDir));
  }
  const expectedVersion = process.env["PI_COMPAT_EXPECTED_VERSION"];
  if (expectedVersion !== undefined && expectedVersion.length > 0) {
    assert.equal(hostVersion, expectedVersion);
  }
  if (envHostIndex !== undefined && envHostIndex.length > 0) {
    assert.equal(realpathSync(envHostIndex), realpathSync(join(packageDir, "dist/index.js")));
  }
  t.diagnostic(JSON.stringify({ host: process.env["PI_COMPAT_HOST"] ?? "local", version: hostVersion, packageDir }));
  const temp = mkdtempSync(join(tmpdir(), "pi-skills-discovery-"));
  const previousHome = process.env["HOME"];
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const cwd = join(temp, "project");
  const agentDir = join(temp, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  try {
    const packedPaths = packAndExtract(temp);
    assert.ok(packedPaths.has("durable/index.mjs"));
    assert.ok(packedPaths.has("scripts/install-roam-skills.mjs"));
    assert.deepEqual(
      new Set([...packedPaths].filter((path) => path.startsWith("roam/"))),
      new Set([
        "roam/bundle.mjs",
        "roam/index.mjs",
        "roam/own.ts",
        "roam/plugin.json",
        "roam/plugin.ts",
        "roam/README.md",
        "roam/server.ts",
        "roam/worker.ts",
      ]),
    );
    assert.ok(![...packedPaths].some((file) => file.split("/").at(-1) === ".DS_Store"), "Finder metadata in package");
    const skillsDir = join(root, "skills");
    for (const source of filesUnder(skillsDir)) {
      const file = relative(root, source).split(sep).join("/");
      const included = isRuntimeSkillFile(file.split("/").slice(2).join("/"));
      assert.equal(packedPaths.has(file), included, `${included ? "Missing" : "Unexpected"} packed asset: ${file}`);
    }
    assert.ok(
      ![...packedPaths].some((path) => /^(?:node_modules|\.github|\.pi|docs|evals|test|test-support)\//.test(path)),
    );
    process.env["HOME"] = temp;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    const settingsManager = SettingsManager.inMemory({ packages: [join(temp, "package")] });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true });
    await loader.reload();
    const { skills, diagnostics } = loader.getSkills();
    assert.deepEqual(diagnostics, []);
    const expected = skillNames(skillsDir);
    assert.equal(skills.length, 13);
    assert.deepEqual(
      skills
        .filter((skill) => skill.disableModelInvocation)
        .map((skill) => skill.name)
        .sort(compareStrings),
      MANUAL_ONLY_SKILLS,
    );
    assert.deepEqual(skills.map(({ name }) => name).sort(compareStrings), expected);
    for (const skill of skills) {
      assert.equal(realpathSync(skill.filePath), realpathSync(join(temp, "package", "skills", skill.name, "SKILL.md")));
      assert.ok(skill.description.length > 0);
      assert.equal(skill.disableModelInvocation, MANUAL_ONLY_SKILLS.includes(skill.name));
      assert.equal(skill.sourceInfo.origin, "package");
    }
    assert.deepEqual(loader.getExtensions().errors, []);
    assert.equal(loader.getExtensions().extensions.length, 0, "This is a skills bundle, not a runtime extension");
    verifyBundledCli(packageDir, cwd, agentDir, temp, expected);
    t.diagnostic(`${skills.length} packed skills discovered by SDK and bundled CLI Pi ${hostVersion}`);
  } finally {
    if (previousHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previousHome;
    }
    if (previousAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    }
    rmSync(temp, { recursive: true, force: true });
  }
});
