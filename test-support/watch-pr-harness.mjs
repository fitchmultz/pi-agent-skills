// In-process virtual clock, CLI interception, and output capture for watch-pr tests.

import { AsyncLocalStorage } from "node:async_hooks";
import * as realChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn, setTimeout as realDelay } from "node:timers/promises";
import { format, promisify } from "node:util";
import { isRecord } from "./source-files.mjs";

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
 *   active: boolean,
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
const origDateNow = Date.now.bind(Date);

/** @type {AsyncLocalStorage<HarnessStore>} */
const harnessStorage = new AsyncLocalStorage();

function currentStore() {
  const store = harnessStorage.getStore();
  return store?.active === true ? store : undefined;
}

/** @param {number} milliseconds */
export function advanceWatchClock(milliseconds) {
  const store = currentStore();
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
 * @param {typeof process.stdout.write} original
 * @returns {boolean}
 */
function interceptedWrite(chunk, encoding, callback, stream, original) {
  const store = currentStore();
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
 * @param {typeof process.stdout.write} original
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

/**
 * @param {object} target
 * @param {string} key
 * @param {unknown} value
 */
function interceptMethod(target, key, value) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, original ? { ...original, value } : { configurable: true, value, writable: true });
  return () => {
    if (original) {
      Object.defineProperty(target, key, original);
    } else {
      Reflect.deleteProperty(target, key);
    }
  };
}

function interceptHost() {
  const perfNow = performance.now.bind(performance);
  const dateNow = Date.now.bind(Date);
  const consoleLog = console.log.bind(console);
  const consoleError = console.error.bind(console);
  const restore = [
    interceptMethod(performance, "now", () => {
      const store = currentStore();
      return store?.fastClock === true ? store.offsetMs : perfNow();
    }),
    interceptMethod(Date, "now", () => {
      const store = currentStore();
      return store?.fastClock === true ? store.baseDateMs + store.offsetMs : dateNow();
    }),
    interceptMethod(process.stdout, "write", makeWriteHook("stdout", process.stdout.write.bind(process.stdout))),
    interceptMethod(process.stderr, "write", makeWriteHook("stderr", process.stderr.write.bind(process.stderr))),
    interceptMethod(console, "log", (/** @type {unknown[]} */ ...parts) => {
      const store = currentStore();
      if (store) {
        store.stdout += `${format(...parts)}\n`;
      } else {
        consoleLog(...parts);
      }
    }),
    interceptMethod(console, "error", (/** @type {unknown[]} */ ...parts) => {
      const store = currentStore();
      if (store) {
        store.stderr += `${format(...parts)}\n`;
      } else {
        consoleError(...parts);
      }
    }),
  ];
  return () => {
    for (const reset of restore.reverse()) {
      reset();
    }
  };
}

// The dispatchers are shared only while calls overlap. Each call owns its own state.
let activeCalls = 0;
/** @type {(() => void) | undefined} */
let restoreHost;

/**
 * @template [T=void]
 * @param {number | undefined} ms
 * @param {T} [value]
 * @param {import("node:timers").TimerOptions} [options]
 * @returns {Promise<T | undefined>}
 */
async function hookedSetTimeout(ms, value, options) {
  const store = currentStore();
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
 * @param {string} command
 * @param {readonly string[]} [args]
 * @param {Record<string, unknown>} [options]
 */
function hookedSpawn(command, args = [], options = {}) {
  const current = currentStore();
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
  const handler = currentStore()?.cliHandler;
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
  const handler = currentStore()?.cliHandler;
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

const watchPrScriptsUrl = new URL("../skills/watch-pr/scripts/", import.meta.url).href;
const testModuleSuffix = "?watch-pr-harness";
/** @type {AsyncLocalStorage<boolean>} */
const watchPrImport = new AsyncLocalStorage();

// The shim is this module, so no synthetic source or global registry is needed.
export { hookedExecFile as execFile, hookedSetTimeout as setTimeout, hookedSpawn as spawn };

/**
 * Load the watcher graph with intercepted built-ins without replacing unmocked modules
 * already in Node's cache. The hook is removed even if the import fails.
 * @template T
 * @param {() => Promise<T>} load
 * @returns {Promise<T>}
 */
export async function importWatchPr(load) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL;
      const watcherParent = parent?.startsWith(watchPrScriptsUrl) === true && parent.endsWith(testModuleSuffix);
      if (watcherParent && (specifier === "node:timers/promises" || specifier === "node:child_process")) {
        return { url: import.meta.url, shortCircuit: true };
      }
      const resolved = next(specifier, context);
      if (
        (watcherParent || watchPrImport.getStore() === true) &&
        resolved.url.startsWith(watchPrScriptsUrl) &&
        !resolved.url.endsWith(testModuleSuffix)
      ) {
        return { ...resolved, url: `${resolved.url}${testModuleSuffix}` };
      }
      return resolved;
    },
  });
  try {
    return await watchPrImport.run(true, load);
  } finally {
    hooks.deregister();
  }
}

/**
 * Runs an async watcher entrypoint in-process while capturing stdout/stderr,
 * virtual sleeps, and mock CLI invocations via AsyncLocalStorage.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ fastClock?: boolean, cliHandler?: MockCliHandler | null }} [options]
 * @returns {Promise<{ code: T, stdout: string, stderr: string, sleeps: number[] }>}
 */
export async function runWithHarness(fn, { fastClock = true, cliHandler = null } = {}) {
  if (activeCalls === 0) {
    restoreHost = interceptHost();
  }
  activeCalls++;
  /** @type {HarnessStore} */
  const store = {
    active: true,
    fastClock,
    baseDateMs: origDateNow(),
    offsetMs: 0,
    sleeps: [],
    readyCliCallbacks: 0,
    cliHandler,
    stdout: "",
    stderr: "",
  };
  try {
    const code = await harnessStorage.run(store, fn);
    return { code, stdout: store.stdout, stderr: store.stderr, sleeps: [...store.sleeps] };
  } finally {
    store.active = false;
    if (--activeCalls === 0) {
      restoreHost?.();
      restoreHost = undefined;
    }
  }
}
