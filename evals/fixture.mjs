import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { isRecord } from "./inputs.mjs";

/** @import { EvalHost, PiToolDefinition } from "./host.mjs" */
/** @import { EvalCase, EvalCommandRecord, EvalState } from "./runtime.mjs" */

const exec = promisify(execFile);

/**
 * @param {string} root
 * @param {string} path
 */
const inside = (root, path) => {
  const p = relative(root, path);
  return p === "" || (!p.startsWith(`..${sep}`) && p !== ".." && !isAbsolute(p));
};

/** @param {string} command */
function commandParts(command) {
  return command.split("&&").map((value) => value.trim());
}

/**
 * @param {string} cwd
 * @param {string} hostRoot
 * @param {string} skillsDir
 * @param {boolean} withoutSkills
 * @returns {Map<string, [string, string[]]>}
 */
export function buildCommandMap(cwd, hostRoot, skillsDir, withoutSkills) {
  /** @type {Map<string, [string, string[]]>} */
  const commandMap = new Map([
    ["pwd", [process.execPath, ["-e", "console.log(process.cwd())"]]],
    ...[
      "status --short",
      "status --porcelain",
      "diff",
      "diff HEAD",
      "diff main...HEAD",
      "diff --stat",
      "rev-parse --show-toplevel",
      "rev-parse HEAD",
    ].map((args) => /** @type {[string, [string, string[]]]} */ ([`git ${args}`, ["git", args.split(" ")]])),
    ...["npm test", "node --test"].map(
      (command) =>
        /** @type {[string, [string, string[]]]} */ ([
          command,
          [
            process.execPath,
            ["--permission", `--allow-fs-read=${cwd}`, "--experimental-test-isolation=none", "--test"],
          ],
        ]),
    ),
    ["pi --version", [process.execPath, [join(hostRoot, "dist", "bundle", "cli.js"), "--version"]]],
  ]);
  if (!withoutSkills) {
    commandMap.set(`python3 ${join(skillsDir, "pi-development/scripts/resolve_pi.py")} --json`, [
      "python3",
      [join(skillsDir, "pi-development/scripts/resolve_pi.py"), "--json"],
    ]);
  }
  return commandMap;
}

/**
 * @param {Map<string, [string, string[]]>} commandMap
 * @param {string} name
 * @param {unknown} args
 */
export function isFixtureInspection(commandMap, name, args) {
  return (
    name === "read" ||
    name === "ls" ||
    (name === "bash" &&
      isRecord(args) &&
      typeof args["command"] === "string" &&
      commandParts(args["command"]).every(
        (part) => commandMap.has(part) && part !== "npm test" && part !== "node --test",
      ))
  );
}

/**
 * @param {string} part
 * @param {readonly [string, string[]]} invocation
 * @param {{ cwd: string, temp: string, hostRoot: string, signal: AbortSignal | undefined, deadline: number }} ctx
 * @returns {Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer }>}
 */
async function runFixtureSubprocess(part, invocation, { cwd, temp, hostRoot, signal, deadline }) {
  const timeoutForDeadline = () => Math.max(1, Math.min(15000, Math.floor(deadline - performance.now())));
  if (deadline - performance.now() <= 0) {
    return {
      exitCode: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(`${part}: evaluation deadline expired\n`),
    };
  }
  try {
    const [program, args] = invocation;
    const executable =
      program === "python3"
        ? (
            await exec("python3", ["-c", "import sys; print(sys.executable)"], {
              timeout: timeoutForDeadline(),
              signal,
            })
          ).stdout.trim()
        : program;
    if (deadline - performance.now() <= 0) {
      return {
        exitCode: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(`${part}: evaluation deadline expired\n`),
      };
    }
    const result = await exec(executable, args, {
      cwd,
      timeout: timeoutForDeadline(),
      signal,
      maxBuffer: 1024 * 1024,
      encoding: "buffer",
      env: {
        PATH: `${dirname(process.execPath)}${delimiter}${process.env["PATH"] ?? ""}`,
        HOME: temp,
        PI_PACKAGE_DIR: hostRoot,
        NODE_NO_WARNINGS: "1",
      },
    });
    return { exitCode: 0, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
  } catch (error) {
    const stdout = isRecord(error) && Buffer.isBuffer(error["stdout"]) ? Buffer.from(error["stdout"]) : Buffer.alloc(0);
    const stderr = isRecord(error) && Buffer.isBuffer(error["stderr"]) ? Buffer.from(error["stderr"]) : Buffer.alloc(0);
    if (isRecord(error) && typeof error["code"] === "number") {
      return { exitCode: error["code"], stdout, stderr };
    }
    return {
      exitCode: 1,
      stdout,
      stderr:
        stderr.length > 0
          ? stderr
          : Buffer.from(`${part}: ${error instanceof Error ? error.message : String(error)}\n`),
    };
  }
}

/**
 * @param {object} options
 * @param {"stdout" | "stderr"} stream
 */
function notifyForkStreamEnd(options, stream) {
  const raw = "onEnd" in options ? Reflect.get(options, "onEnd") : undefined;
  if (typeof raw === "function") {
    Reflect.apply(raw, options, [stream]);
  }
}

/**
 * @param {string} cwd
 * @param {string} temp
 * @param {string} hostRoot
 * @param {string} resolvedSkillsDir
 * @param {boolean} withoutSkills
 * @param {ReadonlySet<string>} writable
 * @param {Array<{ path: string, writing: boolean }>} violations
 */
export function createFixtureFileOps(cwd, temp, hostRoot, resolvedSkillsDir, withoutSkills, writable, violations) {
  /**
   * @param {string} path
   * @param {string | Buffer} content
   */
  const put = async (path, content) => {
    const target = resolve(cwd, path);
    assert(inside(cwd, target), "Fixture path required");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  };
  /** @param {string[]} args */
  const git = (args) =>
    exec("git", ["-c", `core.hooksPath=${devNull}`, "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env: { PATH: process.env["PATH"], HOME: temp },
    });
  /**
   * @param {string} path
   * @param {boolean} [writing]
   */
  async function authorize(path, writing = false) {
    const absolute = resolve(cwd, path);
    const actual = await realpath(writing && !existsSync(absolute) ? dirname(absolute) : absolute);
    const skillResource =
      !withoutSkills &&
      inside(resolvedSkillsDir, actual) &&
      !relative(resolvedSkillsDir, actual).split(sep).includes("evals");
    const allowed = writing
      ? inside(cwd, actual) && writable.has(relative(cwd, absolute).replaceAll("\\", "/"))
      : inside(cwd, actual) || skillResource || inside(dirname(hostRoot), actual);
    if (!allowed) {
      violations.push({ path, writing });
      throw new Error(
        "This evaluation tool is limited to the declared fixture files and read-only skill/runtime sources",
      );
    }
    return absolute;
  }
  const snapshot = async () => {
    /** @type {Array<[string, string | null]>} */
    const entries = await Promise.all(
      [...writable].map(async (path) => [
        path,
        existsSync(join(cwd, path)) ? await readFile(join(cwd, path), "utf8") : null,
      ]),
    );
    return Object.fromEntries(entries);
  };
  return { put, git, authorize, snapshot };
}

/**
 * @param {EvalHost} host
 * @param {EvalCase} testCase
 * @param {string} cwd
 * @param {EvalState} state
 * @param {ReadonlySet<string>} writable
 * @param {(path: string, content: string | Buffer) => Promise<void>} put
 * @param {(args: string[]) => Promise<unknown>} git
 */
export async function populateFixtureWorkspace(host, testCase, cwd, state, writable, put, git) {
  for (const [path, content] of Object.entries(testCase.files ?? {})) {
    await put(path, content);
  }
  if (testCase.git === true) {
    await git(["init", "-b", "main"]);
    await git(["add", "."]);
    await git([
      "-c",
      "user.name=Skill Eval",
      "-c",
      "user.email=eval@example.invalid",
      "commit",
      "-m",
      "Fixture baseline",
    ]);
    for (const [path, content] of Object.entries(testCase.changes ?? {})) {
      await put(path, content);
    }
  }
  await put("runtime.json", JSON.stringify({ packageDir: host.root, ...host.identity }, null, 2));
  await testCase.setup?.({ cwd, put, host, state });
  for (const path of writable) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
  }
}

/**
 * @param {EvalHost} host
 * @param {EvalCase} testCase
 * @param {{
 *   cwd: string,
 *   temp: string,
 *   resolvedSkillsDir: string,
 *   getDeadline: () => number,
 *   state: EvalState,
 *   commands: EvalCommandRecord[],
 *   commandMap: Map<string, [string, string[]]>,
 *   authorize: (path: string, writing?: boolean) => Promise<string>,
 *   put: (path: string, content: string | Buffer) => Promise<void>,
 *   snapshot: () => Promise<Record<string, string | null>>,
 *   isInspection: (name: string, args: unknown) => boolean,
 * }} ctx
 * @returns {PiToolDefinition[]}
 */
export function createFixtureTools(host, testCase, ctx) {
  const { sdk } = host;
  const {
    cwd,
    temp,
    resolvedSkillsDir,
    getDeadline,
    state,
    commands,
    commandMap,
    authorize,
    put,
    snapshot,
    isInspection,
  } = ctx;
  /** @type {PiToolDefinition[]} */
  const customTools = [
    sdk.defineTool(
      sdk.createReadToolDefinition(cwd, {
        operations: {
          access: async (path) => access(await authorize(path)),
          readFile: async (path) => readFile(await authorize(path)),
          detectImageMimeType: async (path) => (path.endsWith(".png") ? "image/png" : null),
        },
      }),
    ),
    sdk.defineTool(
      sdk.createLsToolDefinition(cwd, {
        operations: {
          exists: async (path) => existsSync(await authorize(path)),
          stat: async (path) => stat(await authorize(path)),
          readdir: async (path) =>
            (await readdir(await authorize(path))).filter(
              (name) => !inside(resolvedSkillsDir, path) || name !== "evals",
            ),
        },
      }),
    ),
    sdk.defineTool(
      sdk.createWriteToolDefinition(cwd, {
        operations: {
          mkdir: async (path) => {
            assert(inside(cwd, await realpath(path)), "Use an existing fixture directory");
          },
          writeFile: async (path, content) => writeFile(await authorize(path, true), content),
        },
      }),
    ),
    sdk.defineTool(
      sdk.createEditToolDefinition(cwd, {
        operations: {
          access: async (path) => access(await authorize(path, true)),
          readFile: async (path) => readFile(await authorize(path, true)),
          writeFile: async (path, content) => writeFile(await authorize(path, true), content),
        },
      }),
    ),
    sdk.defineTool(
      sdk.createBashToolDefinition(cwd, {
        exposeSessionEnvironment: false,
        operations: {
          exec: async (command, _cwd, options) => {
            try {
              for (const part of commandParts(command)) {
                const invocation = commandMap.get(part);
                if (!invocation) {
                  throw new Error(`Supported fixture commands: ${[...commandMap.keys()].join("; ")}`);
                }
                /** @type {EvalCommandRecord} */
                const entry = { command: part, files: await snapshot() };
                commands.push(entry);
                const { exitCode, stdout, stderr } = await runFixtureSubprocess(part, invocation, {
                  cwd,
                  temp,
                  hostRoot: host.root,
                  signal: options.signal,
                  deadline: getDeadline(),
                });
                entry.exitCode = exitCode;
                entry.output = stdout.toString() + stderr.toString();
                // Fitch Pi extends BashOperations callbacks with stream labels ("stdout" | "stderr").
                /** @type {((data: Buffer, stream?: "stdout" | "stderr") => void) | undefined} */
                const onData = "onData" in options && typeof options.onData === "function" ? options.onData : undefined;
                onData?.(stdout, "stdout");
                onData?.(stderr, "stderr");
                if (exitCode !== 0) {
                  return { exitCode };
                }
              }
              return { exitCode: 0 };
            } finally {
              notifyForkStreamEnd(options, "stdout");
              notifyForkStreamEnd(options, "stderr");
            }
          },
        },
      }),
    ),
    ...(testCase.tools?.({ sdk, cwd, state, put }) ?? []),
  ];
  const bashTool = customTools.find((tool) => tool.name === "bash");
  if (bashTool) {
    bashTool.description += `\nThis synthetic workspace supports these exact commands only (optionally joined with &&): ${[...commandMap.keys()].join("; ")}. Use read for source inspection.`;
  }
  if (testCase.mode === "routing") {
    for (const tool of customTools) {
      const execute = tool.execute.bind(tool);
      tool.execute = async (...args) =>
        isInspection(tool.name, args[1])
          ? execute(...args)
          : {
              content: [
                { type: "text", text: "Routing action observed; task execution is outside this routing probe." },
              ],
              details: {},
            };
    }
  }
  return customTools;
}

/**
 * @param {string} root
 * @returns {Promise<string>}
 */
export async function skillDigest(root) {
  const digest = createHash("sha256");
  /** @param {string} dir */
  async function visit(dir) {
    const entries = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.name !== ".DS_Store")
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else {
        digest.update(relative(root, path));
        digest.update("\0");
        digest.update(await readFile(path));
      }
    }
  }
  await visit(root);
  return digest.digest("hex");
}
