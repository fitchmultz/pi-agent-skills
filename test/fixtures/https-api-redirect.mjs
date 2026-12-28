// Preloaded via `node --import` in offline HTTPS end-to-end tests so unmodified
// production scripts (`watch-pr.mjs`, `watch-run.mjs`, `pr-threads.mjs`) talk to
// a local loopback `node:https` server instead of the live internet.
import https from "node:https";

const targetBase = process.env.WATCH_PR_TEST_API_BASE;
if (targetBase !== undefined && targetBase.length > 0) {
  const originalRequest = https.request.bind(https);
  /**
   * @param {string | URL | import("node:https").RequestOptions} input
   * @param {import("node:https").RequestOptions | ((res: import("node:http").IncomingMessage) => void)} [options]
   * @param {(res: import("node:http").IncomingMessage) => void} [callback]
   */
  function redirectedHttpsRequest(input, options, callback) {
    if (input instanceof URL && input.hostname === "api.github.com") {
      const redirected = new URL(`${input.pathname}${input.search}`, targetBase);
      if (typeof options === "function") {
        return originalRequest(redirected, options);
      }
      if (options !== undefined) {
        return originalRequest(redirected, options, callback);
      }
      return originalRequest(redirected, callback);
    }
    if (typeof options === "function") {
      if (typeof input === "string" || input instanceof URL) {
        return originalRequest(input, options);
      }
      return originalRequest(input, options);
    }
    if (options !== undefined) {
      return originalRequest(input, options, callback);
    }
    return originalRequest(input, callback);
  }
  https.request = redirectedHttpsRequest;
}
