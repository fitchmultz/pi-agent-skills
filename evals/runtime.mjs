import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCommandMap,
  createFixtureFileOps,
  createFixtureTools,
  isFixtureInspection,
  populateFixtureWorkspace,
  skillDigest,
} from "./fixture.mjs";
import { supportedThinkingLevels } from "./host.mjs";
import { isRecord } from "./inputs.mjs";

export { skillDigest } from "./fixture.mjs";
export { createHost, supportedThinkingLevels } from "./host.mjs";

/**
 * @typedef {import("./host.mjs").EvalHost} EvalHost
 * @typedef {import("./host.mjs").HostIdentity} HostIdentity
 * @typedef {import("./host.mjs").PiSdk} PiSdk
 * @typedef {import("./host.mjs").PiToolDefinition} PiToolDefinition
 * @typedef {import("./host.mjs").EvalThinkingLevel} EvalThinkingLevel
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

/** @param {string | Buffer} value */
const hash = (value) => createHash("sha256").update(value).digest("hex");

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

export const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * @param {unknown} payload
 * @returns {EvalRequestRecord}
 */
function summarizeRequest(payload) {
  /** @type {unknown} */
  const copy = JSON.parse(JSON.stringify(payload));
  const record = isRecord(copy) ? copy : {};
  const toolNames = Array.isArray(record["tools"])
    ? record["tools"].map((tool) => (isRecord(tool) ? (tool["name"] ?? tool["type"]) : undefined))
    : undefined;
  return {
    model: record["model"] ?? record["modelId"],
    reasoning: record["reasoning"],
    toolNames,
    keys: Object.keys(record).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * @param {unknown} result
 * @param {Map<string, { bytes: Buffer, mimeType: string }>} images
 * @returns {{ text: string, imageCount: number }}
 */
function extractToolResultContent(result, images) {
  const content = isRecord(result) && Array.isArray(result["content"]) ? result["content"] : [];
  let imageCount = 0;
  /** @type {string[]} */
  const textParts = [];
  for (const part of content) {
    if (!isRecord(part)) {
      continue;
    }
    if (part["type"] === "image" && typeof part["data"] === "string" && typeof part["mimeType"] === "string") {
      const bytes = Buffer.from(part["data"], "base64");
      images.set(hash(bytes), { bytes, mimeType: part["mimeType"] });
      imageCount++;
    } else if (part["type"] === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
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
 *   cwd: string,
 *   skills: readonly { name: string, filePath: string }[],
 *   isInspection: (name: string, args: unknown) => boolean,
 *   requestAbort: () => void,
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
    const callPath = isRecord(call.args) && typeof call.args["path"] === "string" ? call.args["path"] : undefined;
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
      ctx.requestAbort();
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
        call !== undefined && isRecord(call.args) && typeof call.args["path"] === "string"
          ? call.args["path"]
          : undefined;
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
 *   abortSession: () => Promise<string | undefined> | undefined,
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
  /** @type {{ timedOut: boolean, abortPromise: Promise<string | undefined> | undefined }} */
  const runStatus = { timedOut: false, abortPromise: undefined };
  const requestAbort = () => {
    if (session !== undefined) {
      runStatus.abortPromise ??= abortSessionWithGrace(session).catch(errorMessage);
    }
  };
  /** @type {Map<string, { toolName: string, args: unknown }>} */
  const calls = new Map();
  /** @type {readonly { name: string, filePath: string }[]} */
  let skills = [];
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const start = performance.now();
  let deadlineAt = 0;
  /** @type {(error: Error) => void} */
  let failDeadline = () => {
    throw new Error("Evaluation deadline is not initialized");
  };
  /** @type {Promise<never>} */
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
    const isInspection = (name, args) => isFixtureInspection(commandMap, name, args);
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
      cwd,
      skills,
      isInspection,
      requestAbort,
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
    if (runStatus.abortPromise !== undefined) {
      const abortError = await Promise.race([runStatus.abortPromise, deadline]);
      if (abortError !== undefined) {
        abortErrors.push(abortError);
      }
    }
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
      abortSession: () => {
        requestAbort();
        return runStatus.abortPromise;
      },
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
