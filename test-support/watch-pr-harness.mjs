// Shared in-process virtual-clock and CLI interceptor harness for watch-pr tests.
// Import this module BEFORE dynamically importing watch-pr scripts so registerHooks
// wires node:timers/promises and node:child_process without test-only production seams.

import { AsyncLocalStorage } from "node:async_hooks";
import * as realChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { PassThrough } from "node:stream";
import { setTimeout as realDelay } from "node:timers/promises";
import { format, promisify } from "node:util";

const realExecFileAsync = promisify(realChildProcess.execFile);
const origPerfNow = performance.now.bind(performance);
const origDateNow = Date.now.bind(Date);
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);
const origConsoleLog = console.log.bind(console);
const origConsoleError = console.error.bind(console);

const harnessStorage = new AsyncLocalStorage();

performance.now = () => origPerfNow() + (harnessStorage.getStore()?.offsetMs ?? 0);
Date.now = () => origDateNow() + (harnessStorage.getStore()?.offsetMs ?? 0);

process.stdout.write = (chunk, encoding, callback) => {
  const store = harnessStorage.getStore();
  if (store && typeof chunk === "string") {
    store.stdout += chunk;
    if (typeof encoding === "function") encoding();
    else if (typeof callback === "function") callback();
    return true;
  }
  return origStdoutWrite(chunk, encoding, callback);
};

process.stderr.write = (chunk, encoding, callback) => {
  const store = harnessStorage.getStore();
  if (store && typeof chunk === "string") {
    store.stderr += chunk;
    if (typeof encoding === "function") encoding();
    else if (typeof callback === "function") callback();
    return true;
  }
  return origStderrWrite(chunk, encoding, callback);
};

console.log = (...parts) => {
  const store = harnessStorage.getStore();
  if (store) {
    store.stdout += `${format(...parts)}\n`;
    return;
  }
  origConsoleLog(...parts);
};

console.error = (...parts) => {
  const store = harnessStorage.getStore();
  if (store) {
    store.stderr += `${format(...parts)}\n`;
    return;
  }
  origConsoleError(...parts);
};

async function hookedSetTimeout(ms, value) {
  const store = harnessStorage.getStore();
  if (!store || !store.fastClock) {
    return realDelay(ms, value);
  }
  const delta = Math.max(0, Number(ms) || 0);
  store.offsetMs += delta;
  store.sleeps.push(delta);
  return value;
}

function hookedSpawn(command, args = [], options = {}) {
  const handler = harnessStorage.getStore()?.cliHandler;
  if (!handler || !handler.accept(command, args, options)) {
    return realChildProcess.spawn(command, args, options);
  }

  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const pipeStdin = Array.isArray(options?.stdio) ? options.stdio[0] === "pipe" : options?.stdio === "pipe";
  child.stdin = pipeStdin ? new PassThrough() : null;
  child.kill = () => true;

  let settled = false;
  if (options?.signal) {
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      child.emit("error", err);
    };
    if (options.signal.aborted) {
      queueMicrotask(onAbort);
      return child;
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  (async () => {
    let stdinText;
    if (child.stdin) {
      const chunks = [];
      for await (const chunk of child.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      stdinText = Buffer.concat(chunks).toString("utf8");
    }
    if (settled) return;
    const { code = 0, stdout = "", stderr = "" } = await handler.invoke(command, args, options, stdinText);
    if (settled) return;
    settled = true;
    if (stdout) child.stdout.write(stdout);
    child.stdout.end();
    if (stderr) child.stderr.write(stderr);
    child.stderr.end();
    setImmediate(() => child.emit("close", code));
  })().catch((error) => {
    if (settled) return;
    settled = true;
    setImmediate(() => child.emit("error", error));
  });

  return child;
}

function hookedExecFile(command, args, options, callback) {
  let normalizedArgs = Array.isArray(args) ? args : [];
  let normalizedOptions = options;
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
  if (!handler || !handler.accept(command, normalizedArgs, normalizedOptions)) {
    return realChildProcess.execFile(command, normalizedArgs, normalizedOptions, cb);
  }
  Promise.resolve()
    .then(() => handler.invoke(command, normalizedArgs, normalizedOptions, undefined))
    .then(({ code = 0, stdout = "", stderr = "" }) => {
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
    })
    .catch((err) => cb?.(err, "", ""));
  return new EventEmitter();
}

hookedExecFile[promisify.custom] = async (command, args = [], options = {}) => {
  const normalizedArgs = Array.isArray(args) ? args : [];
  const normalizedOptions = Array.isArray(args) ? options : (args ?? {});
  const handler = harnessStorage.getStore()?.cliHandler;
  if (!handler || !handler.accept(command, normalizedArgs, normalizedOptions)) {
    return realExecFileAsync(command, normalizedArgs, normalizedOptions);
  }
  const { code = 0, stdout = "", stderr = "" } = await handler.invoke(
    command,
    normalizedArgs,
    normalizedOptions,
    undefined,
  );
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
};

globalThis.__watchPrHarness = {
  setTimeout: hookedSetTimeout,
  spawn: hookedSpawn,
  execFile: hookedExecFile,
  spawnSync: realChildProcess.spawnSync,
  execFileSync: realChildProcess.execFileSync,
  exec: realChildProcess.exec,
  execSync: realChildProcess.execSync,
  fork: realChildProcess.fork,
};

const selfUrl = import.meta.url;

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === selfUrl) return next(specifier, context);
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
 */
export async function runWithHarness(fn, { fastClock = true, cliHandler = null } = {}) {
  const store = {
    fastClock,
    offsetMs: 0,
    sleeps: [],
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
