// Preloaded PocketMux fleet transport for test/spin-off.test.mjs.
import { readFileSync, writeFileSync } from "node:fs";

/**
 * @param {string | URL | Request} input
 * @returns {string}
 */
function requestUrl(input) {
  if (input instanceof URL) {
    return input.href;
  }
  return typeof input === "string" ? input : input.url;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function stringArray(value) {
  if (!Array.isArray(value)) {
    throw new TypeError("tmux.json must be string[]");
  }
  /** @type {string[]} */
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new TypeError("tmux.json must be string[]");
    }
    out.push(item);
  }
  return out;
}

globalThis.fetch = async (input, options) => {
  const url = requestUrl(input);
  const method = options?.method ?? "GET";
  writeFileSync("request.json", JSON.stringify({ url, method }));
  if (process.env["OFFLINE"] === "1") {
    throw new Error("Server unavailable");
  }
  const args = stringArray(JSON.parse(readFileSync("tmux.json", "utf8")));
  const sessionId = args[args.indexOf("--session-id") + 1];
  const baseSession = {
    name: "Catalog / export",
    agentKind: "pi",
    activeWindow: { panePath: process.cwd() },
    livePiPanes: [{ sessionId }],
  };
  /**
   * @param {string} id
   * @param {Record<string, unknown>} [changes]
   */
  const host = (id, changes = {}) => ({ id, status: { sessions: [{ ...baseSession, ...changes }] } });
  return Response.json({
    hosts: [
      { id: "offline", status: { kind: "offline" } },
      host("source", { livePiPanes: [{ sessionId: "original" }] }),
      host("wrong-dir", { activeWindow: { panePath: "/other" } }),
      host("renamed", { name: "Catalog / export-2" }),
      host("here"),
    ],
  });
};
