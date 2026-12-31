// Shared in-process virtual-clock and CLI interceptor harness for watch-pr tests.
// Import this module BEFORE dynamically importing watch-pr scripts so registerHooks
// wires node:timers/promises and node:child_process without test-only production seams.

import { AsyncLocalStorage } from "node:async_hooks";
import * as realChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn, setTimeout as realDelay } from "node:timers/promises";
import { format, promisify } from "node:util";

/**
 * @typedef {{ code?: number, stdout?: string, stderr?: string }} MockCliResult
 * @typedef {{
 *   accept: (command: string, args: readonly string[], options: Record<string, unknown> | undefined) => boolean,
 *   invoke: (
 *     command: string,
 *     args: readonly string[],
 *     options: Record<string, unknown> | undefined,
 *     stdinText: string | undefined,
 *   ) => Promise<MockCliResult> | MockCliResult,
 * }} MockCliHandler
 * @typedef {{
 *   fastClock: boolean,
 *   baseDateMs: number,
 *   offsetMs: number,
 *   sleeps: number[],
 *   readyCliCallbacks: number,
 *   cliHandler: MockCliHandler | null,
 *   stdout: string,
 *   stderr: string,
 * }} HarnessStore
 */

const realExecFileAsync = promisify(realChildProcess.execFile);
const origPerfNow = performance.now.bind(performance);
const origDateNow = Date.now.bind(Date);
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);
const origConsoleLog = console.log.bind(console);
const origConsoleError = console.error.bind(console);

/** @type {AsyncLocalStorage<HarnessStore>} */
const harnessStorage = new AsyncLocalStorage();

performance.now = () => {
  const store = harnessStorage.getStore();
  return store?.fastClock === true ? store.offsetMs : origPerfNow();
};
Date.now = () => {
  const store = harnessStorage.getStore();
  return store?.fastClock === true ? store.baseDateMs + store.offsetMs : origDateNow();
};

/** @param {number} milliseconds */
export function advanceWatchClock(milliseconds) {
  const store = harnessStorage.getStore();
  if (store?.fastClock !== true) {
    throw new Error("A virtual watcher clock is required");
  }
  store.offsetMs += milliseconds;
}

/**
 * @param {string | Uint8Array} chunk
 * @param {BufferEncoding | ((err?: Error | null) => void) | undefined} encoding
 * @param {((err?: Error | null) => void) | undefined} callback
 * @param {"stdout" | "stderr"} stream
 * @param {typeof origStdoutWrite} original
 * @returns {boolean}
 */
function interceptedWrite(chunk, encoding, callback, stream, original) {
  const store = harnessStorage.getStore();
  if (store && typeof chunk === "string") {
    store[stream] += chunk;
    if (typeof encoding === "function") {
      encoding();
    } else if (typeof callback === "function") {
      callback();
    }
    return true;
  }
  if (typeof encoding === "function") {
    return original(chunk, encoding);
  }
  return original(chunk, encoding, callback);
}

/**
 * @param {"stdout" | "stderr"} stream
 * @param {typeof origStdoutWrite} original
 * @returns {typeof process.stdout.write}
 */
function makeWriteHook(stream, original) {
  /**
   * @overload
   * @param {string | Uint8Array} buffer
   * @param {((err?: Error | null) => void)} [cb]
   * @returns {boolean}
   */
  /**
   * @overload
   * @param {string | Uint8Array} str
   * @param {BufferEncoding} [encoding]
   * @param {((err?: Error | null) => void)} [cb]
   * @returns {boolean}
   */
  /**
   * @param {string | Uint8Array} chunk
   * @param {BufferEncoding | ((err?: Error | null) => void)} [encoding]
   * @param {(err?: Error | null) => void} [callback]
   * @returns {boolean}
   */
  return function write(chunk, encoding, callback) {
    return interceptedWrite(chunk, encoding, callback, stream, original);
  };
}

process.stdout.write = makeWriteHook("stdout", origStdoutWrite);
process.stderr.write = makeWriteHook("stderr", origStderrWrite);

console.log = (/** @type {unknown[]} */ ...parts) => {
  const store = harnessStorage.getStore();
  if (store) {
    store.stdout += `${format(...parts)}\n`;
    return;
  }
  origConsoleLog(...parts);
};

console.error = (/** @type {unknown[]} */ ...parts) => {
  const store = harnessStorage.getStore();
  if (store) {
    store.stderr += `${format(...parts)}\n`;
    return;
  }
  origConsoleError(...parts);
};

/**
 * @template [T=void]
 * @param {number | undefined} ms
 * @param {T} [value]
 * @param {import("node:timers").TimerOptions} [options]
 * @returns {Promise<T | undefined>}
 */
async function hookedSetTimeout(ms, value, options) {
  const store = harnessStorage.getStore();
  if (!store || !store.fastClock) {
    return realDelay(ms, value, options);
  }
  // A cancellable watcher wake must allow already queued mock CLI responses to finish first.
  const signal = options?.signal;
  if (signal !== undefined) {
    do {
      await nextTurn(undefined, { signal });
    } while (store.readyCliCallbacks > 0);
  }
  const parsed = Number(ms);
  const delta = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  store.offsetMs += delta;
  store.sleeps.push(delta);
  return value;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} command
 * @param {readonly string[]} [args]
 * @param {Record<string, unknown>} [options]
 */
function hookedSpawn(command, args = [], options = {}) {
  const current = harnessStorage.getStore();
  const handler = current?.cliHandler;
  if (!current || !handler || !handler.accept(command, args, options)) {
    return realChildProcess.spawn(command, args, options);
  }

  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  const pipeStdin = Array.isArray(options["stdio"]) ? options["stdio"][0] === "pipe" : options["stdio"] === "pipe";
  const stdinStream = pipeStdin ? new PassThrough() : null;
  const child = Object.assign(new EventEmitter(), {
    stdout: stdoutStream,
    stderr: stderrStream,
    stdin: stdinStream,
    kill: () => true,
  });

  let settled = false;
  const signal = options["signal"] instanceof AbortSignal ? options["signal"] : undefined;
  if (signal) {
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      child.emit("error", err);
    };
    if (signal.aborted) {
      queueMicrotask(onAbort);
      return child;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  /** @param {() => void} callback */
  const finish = (callback) => {
    current.readyCliCallbacks++;
    setImmediate(() => {
      current.readyCliCallbacks--;
      callback();
    });
  };

  const runChild = async () => {
    /** @type {string | undefined} */
    let stdinText;
    if (stdinStream) {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const chunk of stdinStream) {
        if (typeof chunk === "string") {
          chunks.push(Buffer.from(chunk));
        } else if (chunk instanceof Uint8Array) {
          chunks.push(Buffer.from(chunk));
        }
      }
      stdinText = Buffer.concat(chunks).toString("utf8");
    }
    const { code = 0, stdout = "", stderr = "" } = await handler.invoke(command, args, options, stdinText);
    if (settled) {
      return;
    }
    settled = true;
    if (stdout.length > 0) {
      stdoutStream.write(stdout);
    }
    stdoutStream.end();
    if (stderr.length > 0) {
      stderrStream.write(stderr);
    }
    stderrStream.end();
    finish(() => {
      child.emit("close", code);
    });
  };
  runChild().catch((/** @type {unknown} */ error) => {
    if (settled) {
      return;
    }
    settled = true;
    finish(() => {
      child.emit("error", error);
    });
  });

  return child;
}

/**
 * @param {string} command
 * @param {readonly string[] | ((error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void)} [args]
 * @param {import("node:child_process").ExecFileOptions | ((error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void)} [options]
 * @param {((error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void)} [callback]
 */
function hookedExecFile(command, args, options, callback) {
  /** @type {readonly string[]} */
  let normalizedArgs = Array.isArray(args) ? args : [];
  /** @type {import("node:child_process").ExecFileOptions | undefined} */
  let normalizedOptions = isRecord(options) ? options : undefined;
  let cb = callback;
  if (typeof args === "function") {
    cb = args;
    normalizedArgs = [];
    normalizedOptions = {};
  } else if (typeof options === "function") {
    cb = options;
    normalizedOptions = {};
  }
  const handler = harnessStorage.getStore()?.cliHandler;
  /** @type {Record<string, unknown>} */
  const handlerOptions = { ...normalizedOptions };
  if (!handler || !handler.accept(command, normalizedArgs, handlerOptions)) {
    if (cb !== undefined) {
      return realChildProcess.execFile(command, normalizedArgs, normalizedOptions ?? {}, cb);
    }
    return normalizedOptions !== undefined
      ? realChildProcess.execFile(command, normalizedArgs, normalizedOptions, undefined)
      : realChildProcess.execFile(command, normalizedArgs);
  }
  /** @param {unknown} err */
  const handleError = (err) => {
    cb?.(err instanceof Error ? err : new Error(String(err)), "", "");
  };
  const runExecFile = async () => {
    const {
      code = 0,
      stdout = "",
      stderr = "",
    } = await handler.invoke(command, normalizedArgs, handlerOptions, undefined);
    if (code !== 0) {
      const err = Object.assign(new Error(`Command failed: ${command} ${normalizedArgs.join(" ")}\n${stderr}`), {
        code,
        stdout,
        stderr,
        killed: false,
        signal: null,
      });
      cb?.(err, stdout, stderr);
    } else {
      cb?.(null, stdout, stderr);
    }
  };
  runExecFile().catch(handleError);
  return new EventEmitter();
}

/**
 * @param {string} command
 * @param {readonly string[] | import("node:child_process").ExecFileOptions} [args]
 * @param {import("node:child_process").ExecFileOptions} [options]
 */
async function hookedExecFileAsync(command, args = [], options = {}) {
  /** @type {readonly string[]} */
  const normalizedArgs = Array.isArray(args) ? args : [];
  /** @type {import("node:child_process").ExecFileOptions} */
  let normalizedOptions = {};
  if (Array.isArray(args)) {
    normalizedOptions = options;
  } else if (isRecord(args)) {
    normalizedOptions = args;
  }
  const handler = harnessStorage.getStore()?.cliHandler;
  /** @type {Record<string, unknown>} */
  const handlerOptions = { ...normalizedOptions };
  if (!handler || !handler.accept(command, normalizedArgs, handlerOptions)) {
    return realExecFileAsync(command, normalizedArgs, normalizedOptions);
  }
  const {
    code = 0,
    stdout = "",
    stderr = "",
  } = await handler.invoke(command, normalizedArgs, handlerOptions, undefined);
  if (code !== 0) {
    throw Object.assign(new Error(`Command failed: ${command} ${normalizedArgs.join(" ")}\n${stderr}`), {
      code,
      stdout,
      stderr,
      killed: false,
      signal: null,
    });
  }
  return { stdout, stderr };
}

Object.defineProperty(hookedExecFile, promisify.custom, { value: hookedExecFileAsync });

const harnessApi = {
  setTimeout: hookedSetTimeout,
  spawn: hookedSpawn,
  execFile: hookedExecFile,
  spawnSync: realChildProcess.spawnSync,
  execFileSync: realChildProcess.execFileSync,
  exec: realChildProcess.exec,
  execSync: realChildProcess.execSync,
  fork: realChildProcess.fork,
};

Object.defineProperty(globalThis, "__watchPrHarness", { value: harnessApi, configurable: true });

const watchPrScriptsUrl = new URL("../skills/watch-pr/scripts/", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(watchPrScriptsUrl) !== true) {
      return next(specifier, context);
    }
    if (specifier === "node:timers/promises") {
      return {
        url: "data:text/javascript,export const setTimeout = (...a) => globalThis.__watchPrHarness.setTimeout(...a);",
        shortCircuit: true,
      };
    }
    if (specifier === "node:child_process") {
      return {
        url: [
          "data:text/javascript,",
          "const h = globalThis.__watchPrHarness;",
          "export const { spawn, execFile, spawnSync, execFileSync, exec, execSync, fork } = h;",
          "export default h;",
        ].join(""),
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

export { realDelay };

/**
 * Runs an async watcher entrypoint in-process while capturing stdout/stderr,
 * virtual sleeps, and mock CLI invocations via AsyncLocalStorage.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ fastClock?: boolean, cliHandler?: MockCliHandler | null }} [options]
 * @returns {Promise<{ code: T, stdout: string, stderr: string, sleeps: number[] }>}
 */
export async function runWithHarness(fn, { fastClock = true, cliHandler = null } = {}) {
  /** @type {HarnessStore} */
  const store = {
    fastClock,
    baseDateMs: origDateNow(),
    offsetMs: 0,
    sleeps: [],
    readyCliCallbacks: 0,
    cliHandler,
    stdout: "",
    stderr: "",
  };
  const code = await harnessStorage.run(store, fn);
  return {
    code,
    stdout: store.stdout,
    stderr: store.stderr,
    sleeps: store.sleeps,
  };
}
