// Preloaded fetch transport for test/lyrics.test.mjs.

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/** @type {unknown} */
const parsed = JSON.parse(process.env["LYRICS_TEST_ROUTES"] ?? "{}");
/** @type {Record<string, unknown>} */
const routes = isRecord(parsed) ? parsed : {};

globalThis.fetch = async (input) => {
  const url = new URL(requestUrl(input));
  const entry = routes[`${url.pathname}${url.search}`] ?? routes[url.pathname];
  const status = isRecord(entry) && typeof entry["status"] === "number" ? entry["status"] : 404;
  const body = isRecord(entry) ? entry["body"] : null;
  return new Response(body === null || body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
};
