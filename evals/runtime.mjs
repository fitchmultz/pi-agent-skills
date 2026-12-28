import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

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
 * @typedef {{ id: string, path: string, url: string, clicked: boolean, reopened: boolean }} BrowserCapture
 * @typedef {{ image?: Buffer, beforeImage?: Buffer, captures?: BrowserCapture[] }} EvalState
 * @typedef {{
 *   sdk: PiSdk,
 *   cwd: string,
 *   state: EvalState,
 *   put: (path: string, content: string | Buffer) => Promise<void>,
 * }} EvalToolContext
 * @typedef {{ type: "call", id: string, tool: string, args: unknown }
 *   | { type: "result", id: string, tool: string, isError: boolean, text: string, images: number }} EvalEvent
 * @typedef {{ command: string, files: Record<string, string | null>, exitCode?: number, output?: string }} EvalCommandRecord
 * @typedef {{
 *   model: unknown,
 *   reasoning: unknown,
 *   toolNames: unknown[] | undefined,
 *   keys: string[],
 * }} EvalRequestRecord
 * @typedef {{
 *   messageIndex: number,
 *   stopReason: string,
 *   errorMessage: string,
 *   controlledRoutingStop: boolean,
 * }} EvalDiagnostic
 * @typedef {{ sha256: string, mimeType: string, bytes: number, path?: string }} EvalImageArtifact
 * @typedef {{
 *   type?: string,
 *   variant?: string,
 *   iteration?: number,
 *   id: string,
 *   skill: string,
 *   mode: string,
 *   host: HostIdentity,
 *   skillsDigest: string,
 *   withoutSkills: boolean,
 *   requestedThinking: string,
 *   thinking?: string,
 *   systemPromptChars?: number,
 *   events: EvalEvent[],
 *   commands: EvalCommandRecord[],
 *   requests: EvalRequestRecord[],
 *   violations: Array<{ path: string, writing: boolean }>,
 *   routingStop?: { reason: string, afterAssistantMessages: number },
 *   progress?: string[],
 *   output: string,
 *   stopReasons?: string[],
 *   responseModels?: string[],
 *   diagnostics?: EvalDiagnostic[],
 *   errors: string[],
 *   usage?: { tokens: { total: number } },
 *   files: Record<string, string | null>,
 *   skillsRead: string[],
 *   passed: boolean,
 *   failure?: string,
 *   elapsedMs: number,
 *   images?: EvalImageArtifact[],
 * }} EvalRecord
 * @typedef {{
 *   id: string,
 *   skill: string,
 *   mode?: string,
 *   prompt: string,
 *   shouldTrigger?: boolean,
 *   invoke?: boolean,
 *   git?: boolean,
 *   files?: Record<string, string>,
 *   changes?: Record<string, string>,
 *   writable?: string[],
 *   setup?: (context: { cwd: string, put: (path: string, content: string | Buffer) => Promise<void>, host: EvalHost, state: EvalState }) => Promise<void>,
 *   tools?: (context: EvalToolContext) => PiToolDefinition[],
 *   check?: (record: EvalRecord, context: { cwd: string, state: EvalState, host: EvalHost }) => Promise<void> | void,
 * }} EvalCase
 */

const exec = promisify(execFile);
/** @param {string | Buffer} value */
const hash = (value) => createHash("sha256").update(value).digest("hex");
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
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {{ abort: () => Promise<void> | void }} session
 * @returns {Promise<string | undefined>}
 */
async function abortSessionWithGrace(session) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<void>} */
  let abort;
  try {
    abort = Promise.resolve(session.abort()).then(() => undefined);
  } catch (error) {
    return errorMessage(error);
  }
  try {
    /** @type {Promise<string>} */
    const timeout = new Promise((finish) => {
      timer = setTimeout(() => finish("Session abort timed out"), 2000);
    });
    const result = await Promise.race([abort, timeout]);
    return typeof result === "string" ? result : undefined;
  } catch (error) {
    return errorMessage(error);
  } finally {
    clearTimeout(timer);
  }
}

/** @type {readonly ["off", "minimal", "low", "medium", "high", "xhigh", "max"]} */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** @typedef {(typeof THINKING_LEVELS)[number]} EvalThinkingLevel */

/**
 * @param {unknown} model
 * @returns {EvalThinkingLevel[]}
 */
export function supportedThinkingLevels(model) {
  if (!isRecord(model) || model.reasoning !== true) {
    return ["off"];
  }
  const thinkingLevelMap = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : {};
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

export const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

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
    const owner = value[namespace];
    const isOwner = (typeof owner === "object" && owner !== null) || typeof owner === "function";
    assert(
      isOwner && typeof Reflect.get(owner, method) === "function",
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
  index = process.env.PI_HOST_INDEX,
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
  process.env.PI_PACKAGE_DIR = root;
  /** @type {unknown} */
  const rawSdk = await import(url);
  assertPiSdk(rawSdk);
  const sdk = rawSdk;
  const resourceRoot = await realpath(sdk.getPackageDir());
  assert(resourceRoot === root, "Native SDK resources must belong to the selected host");
  /** @type {unknown} */
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const version = isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : "";
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: authPath ?? join(sdk.getAgentDir(), "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = modelRuntime.getModel(provider, modelId);
  assert(model, `Model unavailable in this host: ${provider}/${modelId}; no fallback is allowed`);
  const receiptPath = resolve(root, "../../..", "fork-release.json");
  /** @type {unknown} */
  const receipt = existsSync(receiptPath) ? JSON.parse(await readFile(receiptPath, "utf8")) : undefined;
  const sourceCommit = isRecord(receipt) && typeof receipt.commit === "string" ? receipt.commit : undefined;
  return {
    sdk,
    root,
    modelRuntime,
    model,
    identity: {
      label: process.env.PI_COMPAT_HOST ?? "installed",
      version,
      sdk: fileURLToPath(url),
      resourceRoot,
      sdkSha256: hash(await readFile(fileURLToPath(url))),
      sourceCommit,
      provider: model.provider,
      model: model.id,
      api: model.api,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    },
  };
}

/**
 * @param {string} cwd
 * @param {string} hostRoot
 * @param {string} skillsDir
 * @param {boolean} withoutSkills
 * @returns {Map<string, [string, string[]]>}
 */
function buildCommandMap(cwd, hostRoot, skillsDir, withoutSkills) {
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
 * @param {unknown} payload
 * @returns {EvalRequestRecord}
 */
function summarizeRequest(payload) {
  /** @type {unknown} */
  const copy = JSON.parse(JSON.stringify(payload));
  const record = isRecord(copy) ? copy : {};
  const toolNames = Array.isArray(record.tools)
    ? record.tools.map((tool) => (isRecord(tool) ? (tool.name ?? tool.type) : undefined))
    : undefined;
  return {
    model: record.model ?? record.modelId,
    reasoning: record.reasoning,
    toolNames,
    keys: Object.keys(record).sort((a, b) => a.localeCompare(b)),
  };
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
        PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
        HOME: temp,
        PI_PACKAGE_DIR: hostRoot,
        NODE_NO_WARNINGS: "1",
      },
    });
    return { exitCode: 0, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
  } catch (error) {
    const stdout = isRecord(error) && Buffer.isBuffer(error.stdout) ? Buffer.from(error.stdout) : Buffer.alloc(0);
    const stderr = isRecord(error) && Buffer.isBuffer(error.stderr) ? Buffer.from(error.stderr) : Buffer.alloc(0);
    if (isRecord(error) && typeof error.code === "number") {
      return { exitCode: error.code, stdout, stderr };
    }
    return {
      exitCode: 1,
      stdout,
      stderr: stderr.length > 0 ? stderr : Buffer.from(`${part}: ${errorMessage(error)}\n`),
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
 * @param {unknown} result
 * @param {Map<string, { bytes: Buffer, mimeType: string }>} images
 * @returns {{ text: string, imageCount: number }}
 */
function extractToolResultContent(result, images) {
  const content = isRecord(result) && Array.isArray(result.content) ? result.content : [];
  let imageCount = 0;
  /** @type {string[]} */
  const textParts = [];
  for (const part of content) {
    if (!isRecord(part)) {
      continue;
    }
    if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
      const bytes = Buffer.from(part.data, "base64");
      images.set(hash(bytes), { bytes, mimeType: part.mimeType });
      imageCount++;
    } else if (part.type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
    }
  }
  return { text: textParts.join("\n"), imageCount };
}

/**
 * @param {readonly { role: string, content: Array<{ type: string, text?: string }>, stopReason: string, responseModel?: string, model?: string, errorMessage?: string }[]} messages
 * @param {{ timedOut: boolean, routingStop: EvalRecord["routingStop"] }} status
 * @param {readonly string[]} abortErrors
 */
function summarizeAssistantMessages(messages, status, abortErrors) {
  const progress = messages
    .slice(0, -1)
    .flatMap((message) =>
      message.content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])),
    );
  const lastMessage = messages.at(-1);
  const output =
    lastMessage?.content
      .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
      .join("\n") ?? "";
  const diagnostics = messages.flatMap((message, messageIndex) => {
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      return [];
    }
    const controlledRoutingStop =
      !status.timedOut &&
      status.routingStop !== undefined &&
      messageIndex >= status.routingStop.afterAssistantMessages &&
      (message.stopReason === "aborted" || message.errorMessage === "This operation was aborted");
    return [
      {
        messageIndex,
        stopReason: message.stopReason,
        errorMessage: message.errorMessage ?? message.stopReason,
        controlledRoutingStop,
      },
    ];
  });
  return {
    progress,
    lastMessage,
    output,
    stopReasons: messages.map((message) => message.stopReason),
    responseModels: [...new Set(messages.map((message) => message.responseModel ?? message.model ?? ""))],
    diagnostics,
    errors: [
      ...abortErrors,
      ...diagnostics
        .filter((diagnostic) => !diagnostic.controlledRoutingStop)
        .map((diagnostic) => diagnostic.errorMessage),
    ],
  };
}

/**
 * @param {Map<string, { bytes: Buffer, mimeType: string }>} images
 * @param {string | undefined} artifactDir
 * @returns {Promise<EvalImageArtifact[]>}
 */
async function persistEvalImages(images, artifactDir) {
  /** @type {EvalImageArtifact[]} */
  const artifacts = [];
  for (const [sha256, image] of images) {
    /** @type {EvalImageArtifact} */
    const artifact = { sha256, mimeType: image.mimeType, bytes: image.bytes.length };
    if (artifactDir !== undefined) {
      await mkdir(artifactDir, { recursive: true });
      const ext = image.mimeType.split("/")[1] ?? "bin";
      artifact.path = join(artifactDir, `${sha256}.${ext}`);
      await writeFile(artifact.path, image.bytes, { flag: "wx" });
    }
    artifacts.push(artifact);
  }
  return artifacts;
}

/**
 * @param {EvalRecord} record
 * @param {EvalCase} testCase
 * @param {{
 *   runStatus: { timedOut: boolean },
 *   violations: readonly unknown[],
 *   lastMessage: { stopReason: string } | undefined,
 *   requests: readonly EvalRequestRecord[],
 *   modelId: string,
 *   cwd: string,
 *   state: EvalState,
 *   host: EvalHost,
 * }} ctx
 */
async function assertEvalOutcome(
  record,
  testCase,
  { runStatus, violations, lastMessage, requests, modelId, cwd, state, host },
) {
  assert(!runStatus.timedOut, "Evaluation deadline expired");
  assert.equal(record.errors.length, 0, record.errors.join("\n"));
  assert.equal(violations.length, 0, "Agent attempted an out-of-scope file operation");
  assert(lastMessage !== undefined, "No model response");
  if (record.routingStop === undefined) {
    assert.equal(lastMessage.stopReason, "stop", "Model did not finish the task");
  }
  assert(
    requests.length > 0 && requests.every((request) => request.model === modelId),
    "The exact selected model must reach the provider request",
  );
  if (testCase.mode === "routing") {
    assert.equal(
      record.skillsRead.includes(testCase.skill),
      testCase.shouldTrigger,
      `Routing mismatch: ${record.skillsRead.length > 0 ? record.skillsRead.join(", ") : "no skill"}`,
    );
  } else {
    assert(testCase.check !== undefined, `Non-routing eval case "${testCase.id}" must define check()`);
    await testCase.check(record, { cwd, state, host });
  }
}

/**
 * @param {EvalHost} host
 * @param {EvalCase} testCase
 * @param {{ withoutSkills: boolean, beforeDigest: string, thinking: string }} env
 */
function createRunState(host, testCase, env) {
  /** @type {EvalEvent[]} */
  const events = [];
  /** @type {EvalCommandRecord[]} */
  const commands = [];
  /** @type {Array<{ path: string, writing: boolean }>} */
  const violations = [];
  /** @type {EvalRequestRecord[]} */
  const requests = [];
  /** @type {string[]} */
  const abortErrors = [];
  /** @type {Map<string, { bytes: Buffer, mimeType: string }>} */
  const images = new Map();
  /** @type {EvalState} */
  const state = {};
  /** @type {EvalRecord} */
  const record = {
    id: testCase.id,
    skill: testCase.skill,
    mode: testCase.mode ?? "task",
    host: host.identity,
    skillsDigest: env.beforeDigest,
    withoutSkills: env.withoutSkills,
    requestedThinking: env.thinking,
    events,
    commands,
    requests,
    violations,
    errors: [],
    output: "",
    files: {},
    skillsRead: [],
    passed: false,
    elapsedMs: 0,
  };
  const writable = new Set((testCase.writable ?? []).map((path) => path.replaceAll("\\", "/")));
  return { events, commands, violations, requests, abortErrors, images, state, record, writable };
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
function createFixtureFileOps(cwd, temp, hostRoot, resolvedSkillsDir, withoutSkills, writable, violations) {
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
      env: { PATH: process.env.PATH, HOME: temp },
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
async function populateFixtureWorkspace(host, testCase, cwd, state, writable, put, git) {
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
 * @param {string} cwd
 * @param {string} agentDir
 * @param {string} resolvedSkillsDir
 * @param {boolean} withoutSkills
 * @param {string} profile
 * @param {EvalRequestRecord[]} requests
 */
async function createEvalResourceLoader(host, cwd, agentDir, resolvedSkillsDir, withoutSkills, profile, requests) {
  /** @type {Parameters<PiSdk["SettingsManager"]["inMemory"]>[0]} */
  const evalSettings = {
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
    transport: "sse",
  };
  // Fitch Pi fork setting (ignored by official Pi 1.12.0).
  Object.assign(evalSettings, { providerRetry: { maxRetries: 0 } });
  const settingsManager = host.sdk.SettingsManager.inMemory(evalSettings);
  const loader = new host.sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalSkillPaths: withoutSkills ? [] : [resolvedSkillsDir],
    agentsFilesOverride: () => ({
      agentsFiles: profile.length > 0 ? [{ path: join(cwd, "AGENTS.md"), content: profile }] : [],
    }),
    extensionFactories: [
      (pi) => {
        pi.on("before_provider_request", (event) => {
          requests.push(summarizeRequest(event.payload));
        });
      },
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getSkills().diagnostics, []);
  return { settingsManager, loader };
}

/**
 * @param {Awaited<ReturnType<PiSdk["createAgentSession"]>>["session"]} activeSession
 * @param {EvalCase} testCase
 * @param {EvalRecord} record
 * @param {{
 *   calls: Map<string, { toolName: string, args: unknown }>,
 *   events: EvalEvent[],
 *   images: Map<string, { bytes: Buffer, mimeType: string }>,
 *   abortErrors: string[],
 *   cwd: string,
 *   skills: readonly { name: string, filePath: string }[],
 *   isInspection: (name: string, args: unknown) => boolean,
 *   abortSession: () => Promise<string | undefined>,
 * }} ctx
 */
function subscribeEvalSession(activeSession, testCase, record, ctx) {
  /** @type {string | undefined} */
  let routingDecision;
  const recordToolEnd = (
    /** @type {{ toolCallId: string, toolName: string, isError: boolean, result: unknown }} */ event,
  ) => {
    const call = ctx.calls.get(event.toolCallId);
    const { text, imageCount } = extractToolResultContent(event.result, ctx.images);
    ctx.events.push({
      type: "result",
      id: event.toolCallId,
      tool: event.toolName,
      isError: event.isError,
      text,
      images: imageCount,
    });
    if (testCase.mode !== "routing" || !call) {
      return;
    }
    const callPath = isRecord(call.args) && typeof call.args.path === "string" ? call.args.path : undefined;
    const readTarget =
      !event.isError &&
      call.toolName === "read" &&
      callPath !== undefined &&
      ctx.skills.some((skill) => skill.name === testCase.skill && resolve(ctx.cwd, callPath) === skill.filePath);
    if (readTarget) {
      routingDecision = "target-skill";
    } else if (!ctx.isInspection(call.toolName, call.args)) {
      routingDecision ??= "task-action";
    }
  };
  activeSession.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      ctx.calls.set(event.toolCallId, { toolName: event.toolName, args: event.args });
      ctx.events.push({ type: "call", id: event.toolCallId, tool: event.toolName, args: event.args });
    } else if (event.type === "tool_execution_end") {
      recordToolEnd(event);
    } else if (event.type === "turn_end" && routingDecision !== undefined && record.routingStop === undefined) {
      record.routingStop = {
        reason: routingDecision,
        afterAssistantMessages: activeSession.messages.filter((message) => message.role === "assistant").length,
      };
      ctx
        .abortSession()
        .then((error) => {
          if (error !== undefined) {
            ctx.abortErrors.push(error);
          }
        })
        .catch(() => undefined);
    }
  });
}

/**
 * @param {readonly EvalEvent[]} events
 * @param {ReadonlyMap<string, { toolName: string, args: unknown }>} calls
 * @param {readonly { name: string, filePath: string }[]} skills
 * @param {string} cwd
 * @returns {string[]}
 */
function collectSkillsRead(events, calls, skills, cwd) {
  return events
    .filter((event) => event.type === "result" && event.tool === "read" && !event.isError)
    .flatMap((event) => {
      const call = calls.get(event.id);
      const callPath =
        call !== undefined && isRecord(call.args) && typeof call.args.path === "string" ? call.args.path : undefined;
      if (callPath === undefined) {
        return [];
      }
      return skills.filter((skill) => resolve(cwd, callPath) === skill.filePath).map((skill) => skill.name);
    });
}

/**
 * @param {EvalRecord} record
 * @param {Awaited<ReturnType<PiSdk["createAgentSession"]>>["session"]} session
 * @param {{
 *   runStatus: { timedOut: boolean },
 *   abortErrors: readonly string[],
 *   events: readonly EvalEvent[],
 *   calls: ReadonlyMap<string, { toolName: string, args: unknown }>,
 *   skills: readonly { name: string, filePath: string }[],
 *   cwd: string,
 * }} ctx
 */
function populateSessionRecord(record, session, ctx) {
  const messages = session.messages.filter((message) => message.role === "assistant");
  const summary = summarizeAssistantMessages(
    messages,
    { timedOut: ctx.runStatus.timedOut, routingStop: record.routingStop },
    ctx.abortErrors,
  );
  Object.assign(record, {
    progress: summary.progress,
    output: summary.output,
    stopReasons: summary.stopReasons,
    responseModels: summary.responseModels,
    diagnostics: summary.diagnostics,
    errors: summary.errors,
    usage: session.getSessionStats(),
    skillsRead: collectSkillsRead(ctx.events, ctx.calls, ctx.skills, ctx.cwd),
  });
  return summary;
}

/**
 * @param {EvalRecord} record
 * @param {{
 *   session: Awaited<ReturnType<PiSdk["createAgentSession"]>>["session"] | undefined,
 *   timer: ReturnType<typeof setTimeout> | undefined,
 *   start: number,
 *   snapshot: () => Promise<Record<string, string | null>>,
 *   images: Map<string, { bytes: Buffer, mimeType: string }>,
 *   artifactDir: string | undefined,
 *   resolvedSkillsDir: string,
 *   beforeDigest: string,
 *   temp: string,
 *   abortSession: () => Promise<string | undefined>,
 *   runStatus: { timedOut: boolean },
 *   abortErrors: string[],
 *   events: readonly EvalEvent[],
 *   calls: ReadonlyMap<string, { toolName: string, args: unknown }>,
 *   skills: readonly { name: string, filePath: string }[],
 *   cwd: string,
 * }} ctx
 */
async function cleanupRunCase(record, ctx) {
  /** @param {string} detail */
  const addCleanupFailure = (detail) => {
    record.passed = false;
    record.failure =
      record.failure === undefined || record.failure === "" ? detail : `${record.failure}; cleanup: ${detail}`;
  };
  clearTimeout(ctx.timer);
  try {
    if (ctx.session !== undefined) {
      const abortFailure = await ctx.abortSession();
      if (abortFailure !== undefined) {
        addCleanupFailure(`Session cleanup failed: ${abortFailure}`);
      }
      if (record.diagnostics === undefined && ctx.runStatus.timedOut) {
        try {
          populateSessionRecord(record, ctx.session, ctx);
        } catch (error) {
          addCleanupFailure(`Session cleanup failed: ${errorMessage(error)}`);
        }
      }
      try {
        // Fitch Pi can return a promise when the session owns its model runtime.
        /** @type {{ dispose(): void | Promise<void> }} */
        const session = ctx.session;
        await Promise.resolve(session.dispose());
      } catch (error) {
        addCleanupFailure(`Session cleanup failed: ${errorMessage(error)}`);
      }
    }
    record.elapsedMs = Math.round(performance.now() - ctx.start);
    if (Object.keys(record.files).length === 0) {
      try {
        record.files = await ctx.snapshot();
      } catch (error) {
        addCleanupFailure(`Fixture snapshot failed: ${errorMessage(error)}`);
      }
    }
    try {
      record.images = await persistEvalImages(ctx.images, ctx.artifactDir);
    } catch (error) {
      record.images = [];
      addCleanupFailure(`Image evidence could not be saved: ${errorMessage(error)}`);
    }
    try {
      if ((await skillDigest(ctx.resolvedSkillsDir)) !== ctx.beforeDigest) {
        addCleanupFailure("Skill sources changed during evaluation");
      }
    } catch (error) {
      addCleanupFailure(`Skill sources could not be verified: ${errorMessage(error)}`);
    }
  } finally {
    await rm(ctx.temp, { recursive: true, force: true });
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
function createFixtureTools(host, testCase, ctx) {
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
 * @param {EvalHost} host
 * @param {EvalCase} testCase
 * @param {{
 *   skillsDir: string,
 *   thinking?: string | undefined,
 *   timeoutMs?: number | undefined,
 *   withoutSkills?: boolean | undefined,
 *   profile?: string | undefined,
 *   artifactDir?: string | undefined,
 * }} options
 * @returns {Promise<EvalRecord>}
 */
export async function runCase(
  host,
  testCase,
  { skillsDir, thinking = "max", timeoutMs = 120000, withoutSkills = false, profile = "", artifactDir },
) {
  const { sdk, modelRuntime, model } = host;
  const resolvedSkillsDir = await realpath(skillsDir);
  const beforeDigest = await skillDigest(resolvedSkillsDir);
  const temp = await realpath(await mkdtemp(join(tmpdir(), "pi-skill-eval-")));
  const cwd = join(temp, "workspace");
  const agentDir = join(temp, "profile");
  await mkdir(cwd);
  await mkdir(agentDir);
  const { events, commands, violations, requests, abortErrors, images, state, record, writable } = createRunState(
    host,
    testCase,
    { withoutSkills, beforeDigest, thinking },
  );
  /** @type {Awaited<ReturnType<PiSdk["createAgentSession"]>>["session"] | undefined} */
  let session;
  /** @type {Promise<string | undefined> | undefined} */
  let abortPromise;
  const abortSession = () => {
    if (session === undefined) {
      return Promise.resolve("Session abort requested before session creation");
    }
    abortPromise ??= abortSessionWithGrace(session);
    return abortPromise;
  };
  /** @type {Map<string, { toolName: string, args: unknown }>} */
  const calls = new Map();
  /** @type {readonly { name: string, filePath: string }[]} */
  let skills = [];
  const runStatus = { timedOut: false };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const start = performance.now();
  let deadlineAt = 0;
  /** @type {(error: Error) => void} */
  let failDeadline = () => {
    throw new Error("Evaluation deadline is not initialized");
  };
  const deadline = new Promise((_, reject) => {
    failDeadline = reject;
  });
  deadline.catch(() => undefined);
  const { put, git, authorize, snapshot } = createFixtureFileOps(
    cwd,
    temp,
    host.root,
    resolvedSkillsDir,
    withoutSkills,
    writable,
    violations,
  );
  try {
    await populateFixtureWorkspace(host, testCase, cwd, state, writable, put, git);
    const commandMap = buildCommandMap(cwd, host.root, resolvedSkillsDir, withoutSkills);
    /**
     * @param {string} name
     * @param {unknown} args
     */
    const isInspection = (name, args) =>
      name === "read" ||
      name === "ls" ||
      (name === "bash" &&
        isRecord(args) &&
        typeof args.command === "string" &&
        commandParts(args.command).every(
          (part) => commandMap.has(part) && part !== "npm test" && part !== "node --test",
        ));
    const customTools = createFixtureTools(host, testCase, {
      cwd,
      temp,
      resolvedSkillsDir,
      getDeadline: () => deadlineAt,
      state,
      commands,
      commandMap,
      authorize,
      put,
      snapshot,
      isInspection,
    });
    const { settingsManager, loader } = await createEvalResourceLoader(
      host,
      cwd,
      agentDir,
      resolvedSkillsDir,
      withoutSkills,
      profile,
      requests,
    );
    skills = loader.getSkills().skills;
    const sessionManager = sdk.SessionManager.inMemory(cwd);
    const thinkingLevel = supportedThinkingLevels(model).find((level) => level === thinking);
    const created = await sdk.createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      tools: customTools.map((tool) => tool.name),
      customTools,
      resourceLoader: loader,
      settingsManager,
      sessionManager,
    });
    session = created.session;
    await session.bindExtensions({ mode: "print" });
    record.thinking = session.thinkingLevel;
    record.systemPromptChars = session.systemPrompt.length;
    assert(
      session.systemPrompt.includes("<available_skills>") === !withoutSkills,
      "Native skill discovery must actually reach the model",
    );
    const activeSession = session;
    subscribeEvalSession(activeSession, testCase, record, {
      calls,
      events,
      images,
      abortErrors,
      cwd,
      skills,
      isInspection,
      abortSession,
    });
    const prompt = testCase.prompt.replaceAll("{cwd}", cwd);
    deadlineAt = performance.now() + timeoutMs;
    timer = setTimeout(() => {
      runStatus.timedOut = true;
      failDeadline(new Error("Evaluation deadline expired"));
    }, timeoutMs);
    await Promise.race([
      activeSession.prompt(testCase.invoke === true && !withoutSkills ? `/skill:${testCase.skill} ${prompt}` : prompt),
      deadline,
    ]);
    await Promise.race([activeSession.waitForIdle(), deadline]);
    const summary = populateSessionRecord(record, activeSession, {
      runStatus,
      abortErrors,
      events,
      calls,
      skills,
      cwd,
    });
    record.files = await snapshot();
    await assertEvalOutcome(record, testCase, {
      runStatus,
      violations,
      lastMessage: summary.lastMessage,
      requests,
      modelId: model.id,
      cwd,
      state,
      host,
    });
    record.passed = true;
  } catch (error) {
    record.passed = false;
    record.failure = errorMessage(error);
  } finally {
    await cleanupRunCase(record, {
      session,
      timer,
      start,
      snapshot,
      images,
      artifactDir,
      resolvedSkillsDir,
      beforeDigest,
      temp,
      abortSession,
      runStatus,
      abortErrors,
      events,
      calls,
      skills,
      cwd,
    });
  }
  return record;
}
