import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

const envHostIndex = process.env["PI_HOST_INDEX"];
const hostIndex =
  envHostIndex !== undefined && envHostIndex.length > 0
    ? pathToFileURL(envHostIndex).href
    : import.meta.resolve("@earendil-works/pi-coding-agent");
const root = fileURLToPath(new URL("..", import.meta.url));
const sdkProbe = fileURLToPath(new URL("./fixtures/discovery-sdk.mjs", import.meta.url));

/** @param {string} packageDir @param {string} agentDir @param {string} home */
function hostEnvironment(packageDir, agentDir, home) {
  const hostEnv =
    process.platform === "win32"
      ? { SystemRoot: process.env["SystemRoot"], USERPROFILE: home, PATH: dirname(process.execPath) }
      : { PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin` };
  return { ...hostEnv, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_PACKAGE_DIR: packageDir };
}

/**
 * @param {string} packageDir
 * @param {string} cwd
 * @param {string} agentDir
 * @param {string} packed
 * @param {readonly string[]} expected
 */
function verifyBundledCli(packageDir, cwd, agentDir, packed, expected) {
  // The bundled CLI has a different loader/alias boundary from the public SDK.
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [packed] }));
  const home = dirname(packed);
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
      env: hostEnvironment(packageDir, agentDir, home),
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

await test("the selected Pi SDK and bundled CLI discover the packed skills", async (t) => {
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
  t.diagnostic(JSON.stringify({ host: process.env["PI_COMPAT_HOST"] ?? "local", version: hostVersion, packageDir }));
  using workspace = mkdtempDisposableSync(join(tmpdir(), "pi-skills-discovery-"));
  const packedPaths = packAndExtract(workspace.path);
  const packed = join(workspace.path, "package");
  const skillsDir = join(root, "skills");
  const expected = skillNames(skillsDir);

  await t.test("the tarball keeps runtime assets and excludes checkout files", () => {
    assert.ok(![...packedPaths].some((file) => file.split("/").at(-1) === ".DS_Store"), "Finder metadata in package");
    for (const source of filesUnder(skillsDir)) {
      const file = relative(root, source).split(sep).join("/");
      const included = isRuntimeSkillFile(file.split("/").slice(2).join("/"));
      assert.equal(packedPaths.has(file), included, `${included ? "Missing" : "Unexpected"} packed asset: ${file}`);
    }
    assert.ok(
      ![...packedPaths].some((path) => /^(?:node_modules|\.github|\.pi|docs|evals|test|test-support)\//.test(path)),
    );
  });

  await t.test("SDK discovery exposes the intended skills and manual-only flags", () => {
    const cwd = join(workspace.path, "sdk-project");
    const agentDir = join(workspace.path, "sdk-agent");
    mkdirSync(cwd);
    mkdirSync(agentDir);
    const skills = parseJson(
      execFileSync(process.execPath, [sdkProbe, hostIndex, cwd, agentDir, packed], {
        cwd,
        env: hostEnvironment(packageDir, agentDir, workspace.path),
        encoding: "utf8",
        timeout: 30000,
      }),
    );
    assert.ok(Array.isArray(skills));
    const names = skills.map((skill) => {
      assert.ok(isRecord(skill) && typeof skill["name"] === "string" && typeof skill["filePath"] === "string");
      const name = skill["name"];
      assert.equal(realpathSync(skill["filePath"]), realpathSync(join(packed, "skills", name, "SKILL.md")));
      assert.ok(typeof skill["description"] === "string" && skill["description"].length > 0);
      assert.equal(skill["disableModelInvocation"], MANUAL_ONLY_SKILLS.includes(name));
      assert.equal(skill["origin"], "package");
      return name;
    });
    assert.deepEqual(names.sort(compareStrings), expected);
  });

  await t.test("CLI RPC exposes explicit commands for every skill", () => {
    const cwd = join(workspace.path, "cli-project");
    const agentDir = join(workspace.path, "cli-agent");
    mkdirSync(cwd);
    mkdirSync(agentDir);
    verifyBundledCli(packageDir, cwd, agentDir, packed, expected);
  });
});
