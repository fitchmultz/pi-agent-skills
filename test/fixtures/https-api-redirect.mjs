// Preloaded via `node --import` in offline HTTPS end-to-end tests so unmodified
// production scripts (`watch-pr.mjs`, `watch-run.mjs`, `pr-threads.mjs`) talk to
// a local loopback `node:https` server instead of the live internet.
import assert from "node:assert/strict";
import { ClientRequest } from "node:http";
import https from "node:https";

const targetBase = process.env["WATCH_PR_TEST_API_BASE"];
if (targetBase !== undefined && targetBase.length > 0) {
  const originalRequest = https.request.bind(https);
  /**
   * @param {string | URL | import("node:https").RequestOptions} input
   * @param {import("node:https").RequestOptions | ((res: import("node:http").IncomingMessage) => void)} [options]
   * @param {(res: import("node:http").IncomingMessage) => void} [callback]
   */
  function redirectedHttpsRequest(input, options, callback) {
    const target =
      input instanceof URL && input.hostname === "api.github.com"
        ? new URL(`${input.pathname}${input.search}`, targetBase)
        : input;
    if (options === undefined || typeof options === "function") {
      return originalRequest(target, options ?? callback);
    }
    if (typeof target === "string" || target instanceof URL) {
      return originalRequest(target, options, callback);
    }
    /** @type {unknown} */
    const request = Reflect.apply(originalRequest, https, arguments);
    assert(request instanceof ClientRequest);
    return request;
  }
  https.request = redirectedHttpsRequest;
}
