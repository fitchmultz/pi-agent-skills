import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const hostIndex = process.env.PI_HOST_INDEX ? pathToFileURL(process.env.PI_HOST_INDEX).href : import.meta.resolve("@earendil-works/pi-coding-agent");
const { DefaultResourceLoader, SettingsManager } = await import(hostIndex);
const root = fileURLToPath(new URL("..", import.meta.url));

function windowsNpmCli() {
  const directories = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    dirname(process.execPath),
  ];
  const cli = directories
    .map((dir) => join(dir, "node_modules", "npm", "bin", "npm-cli.js"))
    .find(existsSync);
  assert.ok(cli, "Could not find npm's JavaScript CLI beside a Windows Node or npm installation");
  return cli;
}

test("native discovery finds all packed skills and retains their scripts and references", async (t) => {
  const packageDir = fileURLToPath(new URL("..", hostIndex));
  const host = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (process.env.PI_COMPAT_EXPECTED_PACKAGE_DIR) assert.equal(realpathSync(packageDir), realpathSync(process.env.PI_COMPAT_EXPECTED_PACKAGE_DIR));
  if (process.env.PI_COMPAT_EXPECTED_VERSION) assert.equal(host.version, process.env.PI_COMPAT_EXPECTED_VERSION);
  if (process.env.PI_HOST_INDEX) assert.equal(realpathSync(process.env.PI_HOST_INDEX), realpathSync(join(packageDir, "dist/index.js")));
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
    const npmCli = process.env.npm_execpath ?? (process.platform === "win32" ? windowsNpmCli() : undefined);
    const npm = npmCli ? process.execPath : "npm";
    const args = ["pack", "--ignore-scripts", "--json", "--pack-destination", temp];
    const [packed] = Object.values(JSON.parse(execFileSync(npm, npmCli ? [npmCli, ...args] : args, { cwd: root, encoding: "utf8" })));
    execFileSync("tar", ["-xzf", join(temp, packed.filename), "-C", temp]);
    const sourceFiles = (dir, prefix = "skills") => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
      ? sourceFiles(join(dir, entry.name), `${prefix}/${entry.name}`)
      : [`${prefix}/${entry.name}`]);
    const packedPaths = new Set(packed.files.map(({ path }) => path));
    for (const file of sourceFiles(join(root, "skills"))) {
      const excluded = /^skills\/[^/]+\/evals\//.test(file);
      assert.equal(packedPaths.has(file), !excluded, `${excluded ? "Unexpected" : "Missing"} packed asset: ${file}`);
    }
    assert.ok(![...packedPaths].some((path) => path.startsWith("node_modules/") || path.startsWith(".github/") || path.startsWith("docs/") || path.startsWith("evals/") || path.startsWith("test/")));
    process.env.HOME = temp;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const settingsManager = SettingsManager.inMemory({ packages: [join(temp, "package")] });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true });
    await loader.reload();
    const { skills, diagnostics } = loader.getSkills();
    assert.deepEqual(diagnostics, []);
    const expected = readdirSync(join(root, "skills")).sort();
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
    const hostEnv = process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot, USERPROFILE: temp, PATH: dirname(process.execPath) }
      : { PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin` };
    const env = { ...hostEnv, HOME: temp,
      PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_PACKAGE_DIR: packageDir };
    const output = execFileSync(process.execPath, [join(packageDir, "dist/bundle/cli.js"), "--offline", "--mode", "rpc",
      "--no-session", "--no-approve", "-ne", "-np", "-nc", "--no-themes"], {
      cwd, env, encoding: "utf8", timeout: 30000, input: '{"id":"skills","type":"get_commands"}\n',
    });
    const response = output.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(event => event.id === "skills");
    assert.equal(response?.success, true, output);
    assert.deepEqual(response.data.commands.filter(command => command.source === "skill").map(command => command.name).sort(),
      expected.map(name => `skill:${name}`).sort());
    t.diagnostic(`${skills.length} packed skills discovered by SDK and bundled CLI Pi ${host.version}`);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(temp, { recursive: true, force: true });
  }
});
