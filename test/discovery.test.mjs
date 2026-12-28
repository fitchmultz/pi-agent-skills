import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { filesUnder, skillNames } from "../test-support/source-files.mjs";

const hostIndex = process.env.PI_HOST_INDEX
  ? pathToFileURL(process.env.PI_HOST_INDEX).href
  : import.meta.resolve("@earendil-works/pi-coding-agent");
const { DefaultResourceLoader, SettingsManager } = await import(hostIndex);
const root = fileURLToPath(new URL("..", import.meta.url));

test("native discovery finds all packed skills and retains their scripts and references", async (t) => {
  const packageDir = fileURLToPath(new URL("..", hostIndex));
  const host = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (process.env.PI_COMPAT_EXPECTED_PACKAGE_DIR)
    assert.equal(realpathSync(packageDir), realpathSync(process.env.PI_COMPAT_EXPECTED_PACKAGE_DIR));
  if (process.env.PI_COMPAT_EXPECTED_VERSION) assert.equal(host.version, process.env.PI_COMPAT_EXPECTED_VERSION);
  if (process.env.PI_HOST_INDEX)
    assert.equal(realpathSync(process.env.PI_HOST_INDEX), realpathSync(join(packageDir, "dist/index.js")));
  t.diagnostic(JSON.stringify({ host: process.env.PI_COMPAT_HOST ?? "local", version: host.version, packageDir }));
  const temp = mkdtempSync(join(tmpdir(), "pi-skills-discovery-"));
  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const cwd = join(temp, "project");
  const agentDir = join(temp, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  try {
    // Real consumer-shaped pack, no host devDependencies inside it.
    // npm 11 returns an array; npm 12 keys the same records by package name.
    const npmCli = process.env.npm_execpath;
    if (process.platform === "win32" && !npmCli) {
      throw new Error("Run discovery tests through npm (for example, npm test) on Windows so npm_execpath is set.");
    }
    const args = ["pack", "--ignore-scripts", "--json", "--pack-destination", temp];
    const [npm, npmArgs] = npmCli ? [process.execPath, [npmCli, ...args]] : ["npm", args];
    const [packed] = Object.values(
      JSON.parse(execFileSync(npm, npmArgs, { cwd: root, encoding: "utf8", windowsHide: true })),
    );
    execFileSync("tar", ["-xzf", join(temp, packed.filename), "-C", temp]);
    const packedPaths = new Set(packed.files.map(({ path }) => path));
    assert.ok(![...packedPaths].some((file) => file.split("/").at(-1) === ".DS_Store"), "Finder metadata in package");
    const skillsDir = join(root, "skills");
    for (const source of filesUnder(skillsDir)) {
      const file = relative(root, source).split(sep).join("/");
      const excluded =
        /^skills\/[^/]+\/(?:evals|tests)\//.test(file) ||
        /^skills\/[^/]+\/scripts\/(?:self-test\.[^/]+|test_[^/]+|[^/]+\.test\.[^/]+|tsconfig\.json)$/.test(file);
      assert.equal(packedPaths.has(file), !excluded, `${excluded ? "Unexpected" : "Missing"} packed asset: ${file}`);
    }
    assert.ok(![...packedPaths].some((path) => /^(?:node_modules|\.github|docs|evals|test|test-support)\//.test(path)));
    process.env.HOME = temp;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const settingsManager = SettingsManager.inMemory({ packages: [join(temp, "package")] });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true });
    await loader.reload();
    const { skills, diagnostics } = loader.getSkills();
    assert.deepEqual(diagnostics, []);
    const expected = skillNames(skillsDir);
    assert.deepEqual(skills.map(({ name }) => name).sort(), expected);
    for (const skill of skills) {
      assert.equal(realpathSync(skill.filePath), realpathSync(join(temp, "package", "skills", skill.name, "SKILL.md")));
      assert.ok(skill.description.length > 0);
      assert.equal(skill.sourceInfo.origin, "package");
    }
    assert.deepEqual(loader.getExtensions().errors, []);
    assert.equal(loader.getExtensions().extensions.length, 0, "This is a skills bundle, not a runtime extension");
    // The bundled CLI has a different loader/alias boundary from the public SDK.
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [join(temp, "package")] }));
    const hostEnv =
      process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot, USERPROFILE: temp, PATH: dirname(process.execPath) }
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
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((event) => event.id === "skills");
    assert.equal(response?.success, true, output);
    assert.deepEqual(
      response.data.commands
        .filter((command) => command.source === "skill")
        .map((command) => command.name)
        .sort(),
      expected.map((name) => `skill:${name}`).sort(),
    );
    t.diagnostic(`${skills.length} packed skills discovered by SDK and bundled CLI Pi ${host.version}`);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(temp, { recursive: true, force: true });
  }
});
