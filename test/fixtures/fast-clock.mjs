// Virtual clock for offline watcher CLI tests. Preloaded via `node --import`
// so production watcher scripts need no test-only flags or seams while still
// enforcing the real 30-second minimum polling interval.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const watchPrScriptsUrl = new URL("../../skills/watch-pr/scripts/", import.meta.url).href;
const logPath = process.env["WATCH_PR_SLEEP_LOG"];

// This state belongs to the dedicated watcher subprocess, not its test runner.
let offset = 0;
const baseDateMs = Date.now();
const realDateNow = Date.now;
const realPerformanceNow = Object.getOwnPropertyDescriptor(performance, "now");
performance.now = () => offset;
Date.now = () => baseDateMs + offset;

/**
 * @template [T=void]
 * @param {number | undefined} ms
 * @param {T} [value]
 */
export function setTimeout(ms, value) {
  const parsed = Number(ms);
  const delta = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  offset += delta;
  if (logPath !== undefined && logPath.length > 0) {
    appendFileSync(logPath, `${delta}\n`);
  }
  return Promise.resolve(value);
}

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "node:timers/promises" && context.parentURL?.startsWith(watchPrScriptsUrl) === true) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

process.once("exit", () => {
  hooks.deregister();
  Date.now = realDateNow;
  if (realPerformanceNow) {
    Object.defineProperty(performance, "now", realPerformanceNow);
  } else {
    Reflect.deleteProperty(performance, "now");
  }
});
