#!/usr/bin/env node

import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  accessSync,
  constants,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { verifyPng } from "./verify_png.mjs";

/**
 * @typedef {{
 *   input: string,
 *   output: string,
 *   chrome: string,
 *   scale: number,
 *   selector: string,
 *   timeout: number,
 *   previewWidth: number,
 *   embed: boolean,
 *   allowOverflow: boolean,
 *   review: string | null,
 * }} RenderOptions
 */
/**
 * @typedef {{
 *   id?: number,
 *   result?: Record<string, unknown>,
 *   error?: { message?: string },
 *   method?: string,
 *   params?: Record<string, unknown>,
 * }} CdpMessage
 */
/** @typedef {(method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} CdpSend */
/** @typedef {{ x: number, y: number, width: number, height: number, scale: number }} ClipRect */

const usage = `Usage: node render_html.mjs [options] <input.html> <output.png>

Render a local diagram in headless Chromium with HTTP(S) blocked. Verify every
PNG and refresh preview.png and native crops in <output-stem>-review/.

  --scale N             PNG pixels per CSS pixel (default: 2, maximum: 4)
  --preview-width PX    Review preview width (default: 980)
  --selector CSS        Capture this element (default: .canvas, then body)
  --no-review-images    Write only the final PNG
  --embed-fonts         Inline bundled fonts in the input HTML in place
                        (replace the link marked data-diagram-fonts)
  --allow-overflow      Warn instead of failing on canvas overflow
  --timeout MS          Browser and render timeout (default: 30000)
  --chrome PATH         Browser executable (also DIAGRAM_CHROME or CHROME_BIN)
  -h, --help            Show this help`;

/**
 * @param {string} name
 * @param {string} raw
 * @returns {number}
 */
function parsePositiveInt(name, raw) {
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return Number(raw);
}

/**
 * @param {string} input
 * @param {string} output
 */
function validatePaths(input, output) {
  if (!/\.html$/i.test(input) || lstatSync(input, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`input must be a regular .html file: ${input}`);
  }
  const target = lstatSync(output, { throwIfNoEntry: false });
  if (!/\.png$/i.test(output) || (target && !target.isFile())) {
    throw new Error(`invalid .png output: ${output}`);
  }
}

/** @returns {RenderOptions | undefined} */
function options() {
  const {
    values,
    positionals: [input, output, ...extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      scale: { type: "string", default: "2" },
      "preview-width": { type: "string", default: "980" },
      selector: { type: "string", default: ".canvas" },
      "no-review-images": { type: "boolean" },
      "embed-fonts": { type: "boolean" },
      "allow-overflow": { type: "boolean" },
      timeout: { type: "string", default: "30000" },
      chrome: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    return;
  }
  if (input === undefined || input.length === 0 || output === undefined || output.length === 0 || extra.length > 0) {
    throw new Error(usage);
  }
  const scale = Number(values.scale);
  if (!(scale > 0 && scale <= 4)) {
    throw new Error("--scale must be a positive number no greater than 4");
  }
  const previewWidth = parsePositiveInt("preview-width", values["preview-width"]);
  const timeout = parsePositiveInt("timeout", values.timeout);
  if (values.selector.trim().length === 0) {
    throw new Error("--selector must be a CSS selector");
  }
  validatePaths(input, output);
  const chrome = findChrome(values.chrome);
  if (chrome === undefined || chrome.length === 0) {
    throw new Error(
      "Chrome or Chromium not found. Set DIAGRAM_CHROME to a browser executable or use render_svg.sh on browserless systems such as Termux.",
    );
  }
  return {
    input,
    output,
    chrome,
    scale,
    selector: values.selector,
    timeout,
    previewWidth,
    embed: values["embed-fonts"] === true,
    allowOverflow: values["allow-overflow"] === true,
    review: values["no-review-images"] === true ? null : `${output.slice(0, -4)}-review`,
  };
}

/** @returns {string} */
function playwrightCacheDir() {
  const envCache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (envCache !== undefined && envCache.length > 0) {
    return envCache;
  }
  let base;
  if (process.platform === "darwin") {
    base = path.join(homedir(), "Library/Caches");
  } else if (process.platform === "win32") {
    base = process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData/Local");
  } else {
    base = process.env.XDG_CACHE_HOME ?? path.join(homedir(), ".cache");
  }
  return path.join(base, "ms-playwright");
}

/**
 * @param {string | undefined} explicit
 * @returns {Generator<string>}
 */
function* candidates(explicit) {
  if (explicit !== undefined && explicit.length > 0) {
    yield explicit;
    return;
  }
  const cache = playwrightCacheDir();
  for (const pattern of [
    "chromium_headless_shell-*/*/{chrome-headless-shell,headless_shell}{,.exe}",
    "chromium-*/*/*.app/Contents/MacOS/{Google Chrome for Testing,Chromium}",
    "chromium-*/*/{chrome,chrome.exe}",
  ]) {
    const matches = globSync(pattern, { cwd: cache });
    for (const file of matches.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
      yield path.join(cache, file);
    }
  }
  if (process.platform === "darwin") {
    for (const app of ["Google Chrome", "Brave Browser", "Chromium"]) {
      yield `/Applications/${app}.app/Contents/MacOS/${app}`;
    }
  } else if (process.platform === "win32") {
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]) {
      if (root === undefined || root.length === 0) {
        continue;
      }
      yield path.join(root, "Google/Chrome/Application/chrome.exe");
      yield path.join(root, "Microsoft/Edge/Application/msedge.exe");
    }
    yield "chrome.exe";
    yield "msedge.exe";
  }
  yield* ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave-browser"];
}

/**
 * @param {string} [explicit]
 * @returns {string | undefined}
 */
export function findChrome(
  explicit = process.env.DIAGRAM_CHROME !== undefined && process.env.DIAGRAM_CHROME !== ""
    ? process.env.DIAGRAM_CHROME
    : process.env.CHROME_BIN,
) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  for (const candidate of candidates(explicit)) {
    const paths = path.basename(candidate) === candidate ? dirs.map((dir) => path.join(dir, candidate)) : [candidate];
    for (const file of paths) {
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) {
          return path.resolve(file);
        }
      } catch {
        /* Try the next installation. */
      }
    }
  }
  return;
}

/** @param {string} input */
export function embedFonts(input) {
  const html = readFileSync(input, "utf8");
  const link = /<link\b[^>]*?\sdata-diagram-fonts(?=[\s=/>])[^>]*>/gi;
  if (!html.match(link)) {
    if (/<style\s+data-diagram-fonts\b/i.test(html)) {
      return;
    }
    throw new Error('--embed-fonts requires a <link rel="stylesheet" data-diagram-fonts> in the input HTML');
  }
  const dir = new URL("../assets/fonts/", import.meta.url);
  const license = readFileSync(new URL("OFL.txt", dir), "utf8");
  const css = readFileSync(new URL("fonts.css", dir), "utf8").replace(
    /url\("\.\/([\w-]+\.woff2)"\)/g,
    (_, /** @type {string} */ name) => `url("data:font/woff2;base64,${readFileSync(new URL(name, dir), "base64")}")`,
  );
  writeFileSync(
    input,
    html.replace(link, () => `<style data-diagram-fonts>\n/* ${license} */\n${css}</style>`),
  );
}

/**
 * Runs inside the page, after navigation. Coordinates are CSS pixels relative to the document.
 * @param {string} selector
 * @returns {Promise<{ x: number, y: number, width: number, height: number, overflow: string[], overlaps: string[] }>}
 */
async function measure(selector) {
  /** @returns {Promise<void>} */
  const waitLoad = () => {
    if (document.readyState === "complete") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      window.addEventListener(
        "load",
        () => {
          resolve();
        },
        { once: true },
      );
    });
  };
  /** @returns {Promise<void>} */
  const nextFrame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
  /**
   * @param {Element} el
   * @returns {string}
   */
  const boxName = (el) => (el.id.length > 0 ? `#${el.id}` : JSON.stringify(el.textContent.trim().replace(/\s+/g, " ")));
  /**
   * @param {{ el: Element, rect: DOMRect, node: boolean, name: string }} a
   * @param {DOMRect} bounds
   * @param {string[]} overflow
   */
  const checkBoxOverflow = (a, bounds, overflow) => {
    const r = a.rect;
    if (r.left < bounds.left || r.top < bounds.top || r.right > bounds.right || r.bottom > bounds.bottom) {
      overflow.push(`${a.name} outside canvas`);
    }
    if (a.node && a.el instanceof HTMLElement && a.el.clientWidth > 0 && a.el.clientHeight > 0) {
      const { scrollWidth, scrollHeight, clientWidth, clientHeight } = a.el;
      if (scrollWidth > clientWidth + 1 || scrollHeight > clientHeight + 1) {
        overflow.push(`${a.name} (${scrollWidth}x${scrollHeight} content in ${clientWidth}x${clientHeight} box)`);
      }
    }
  };
  /**
   * @param {Element} canvas
   * @param {DOMRect} bounds
   * @returns {{ overflow: string[], overlaps: string[] }}
   */
  const inspectLayout = (canvas, bounds) => {
    /** @type {string[]} */
    const overflow = [];
    /** @type {string[]} */
    const overlaps = [];
    if (canvas.scrollWidth > canvas.clientWidth + 1 || canvas.scrollHeight > canvas.clientHeight + 1) {
      overflow.push(
        `${canvas.scrollWidth}x${canvas.scrollHeight} content in ${canvas.clientWidth}x${canvas.clientHeight} canvas`,
      );
    }
    const boxes = [...canvas.querySelectorAll(".node, .edge")]
      .map((el) => ({
        el,
        rect: el.getBoundingClientRect(),
        node: el.matches(".node"),
        name: boxName(el),
      }))
      .filter(({ rect }) => rect.width > 0 && rect.height > 0);
    for (const [i, a] of boxes.entries()) {
      checkBoxOverflow(a, bounds, overflow);
      const r = a.rect;
      for (let j = i + 1; j < boxes.length; j += 1) {
        const b = boxes.at(j);
        if (b === undefined || (!a.node && !b.node)) {
          continue;
        }
        if (a.node && b.node && a.el.contains(b.el)) {
          continue;
        }
        const s = b.rect;
        if (r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top) {
          overlaps.push(`${a.name} overlaps ${b.name}`);
        }
      }
    }
    return { overflow, overlaps };
  };

  await waitLoad();
  await document.fonts.ready;
  /** @type {Window & typeof globalThis & { __DIAGRAM_READY?: unknown }} */
  const diagramWindow = window;
  // oxlint-disable-next-line no-unmodified-loop-condition -- page script sets window.__DIAGRAM_READY asynchronously across animation frames.
  while ("__DIAGRAM_READY" in diagramWindow && diagramWindow.__DIAGRAM_READY !== true) {
    await nextFrame();
  }
  await nextFrame();
  await nextFrame();
  await document.fonts.ready;
  for (const face of document.fonts) {
    if (face.status === "error") {
      throw new Error(`Font failed to load: ${face.family} ${face.weight} ${face.style}`);
    }
  }
  const canvas = document.querySelector(selector) || (selector === ".canvas" ? document.body : null);
  if (!canvas) {
    throw new Error(`No element matches ${selector}`);
  }
  const bounds = canvas.getBoundingClientRect();
  if (bounds.width === 0 || bounds.height === 0) {
    throw new Error(`${selector} has no visible area`);
  }
  const { overflow, overlaps } = inspectLayout(canvas, bounds);
  return {
    x: bounds.left + scrollX,
    y: bounds.top + scrollY,
    width: bounds.width,
    height: bounds.height,
    overflow,
    overlaps,
  };
}

/**
 * @param {unknown} detailsValue
 * @returns {string}
 */
function formatExceptionDetails(detailsValue) {
  const details = isRecord(detailsValue) ? detailsValue : undefined;
  const exception = details && isRecord(details.exception) ? details.exception : undefined;
  if (typeof exception?.description === "string") {
    return exception.description;
  }
  if (typeof details?.text === "string") {
    return details.text;
  }
  return "Runtime exception";
}

/**
 * @param {unknown} arg
 * @returns {string}
 */
function formatConsoleArg(arg) {
  if (!isRecord(arg)) {
    return String(arg);
  }
  if (typeof arg.description === "string") {
    return arg.description;
  }
  const value = arg.value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

/**
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @returns {string | undefined}
 */
function pageError(method, params) {
  if (method === "Network.loadingFailed" && params.blockedReason === "inspector") {
    const requestType = typeof params.type === "string" ? params.type : "resource";
    return `Blocked external ${requestType} request: diagrams must work offline`;
  }
  if (method === "Runtime.exceptionThrown") {
    return formatExceptionDetails(params.exceptionDetails);
  }
  if (method === "Log.entryAdded") {
    const entry = isRecord(params.entry) ? params.entry : undefined;
    if (entry?.level === "error") {
      const text = typeof entry.text === "string" ? entry.text : "";
      const url = typeof entry.url === "string" ? entry.url : "";
      return `${text} ${url}`;
    }
  }
  if (method === "Runtime.consoleAPICalled" && params.type === "error") {
    const args = Array.isArray(params.args) ? params.args : [];
    return `console.error: ${args.map(formatConsoleArg).join(" ")}`;
  }
  return;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {CdpMessage}
 */
function parseCdpMessage(text) {
  /** @type {unknown} */
  const raw = JSON.parse(text);
  if (!isRecord(raw)) {
    throw new Error("Invalid CDP message payload");
  }
  /** @type {CdpMessage} */
  const message = {};
  if (typeof raw.id === "number") {
    message.id = raw.id;
  }
  if (isRecord(raw.result)) {
    message.result = raw.result;
  }
  if (isRecord(raw.error)) {
    message.error = typeof raw.error.message === "string" ? { message: raw.error.message } : {};
  }
  if (typeof raw.method === "string") {
    message.method = raw.method;
  }
  if (isRecord(raw.params)) {
    message.params = raw.params;
  }
  return message;
}

/**
 * @template T
 * @param {RenderOptions} opts
 * @param {(send: CdpSend) => Promise<T>} renderFn
 * @returns {Promise<T>}
 */
async function withPage({ chrome, timeout, input, scale }, renderFn) {
  const profile = mkdtempSync(path.join(tmpdir(), "diagram-chrome-"));
  const browser = spawn(
    chrome,
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      /headless[-_]shell/i.test(path.basename(chrome)) ? "--headless" : "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      ...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
      ...(process.platform === "linux" && process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  /** @type {PromiseWithResolvers<URL>} */
  const endpoint = Promise.withResolvers();
  /** @type {PromiseWithResolvers<never>} */
  const failed = Promise.withResolvers();
  /** @param {string} message */
  const abort = (message) => failed.reject(new Error(message));
  /** @type {WebSocket | undefined} */
  let socket;
  let stderr = "";
  let requestId = 0;
  const closed = new Promise((resolve) => {
    browser.once("close", resolve);
  });
  browser.on("error", failed.reject);
  browser.on("exit", (code) => abort(`Browser exited (${String(code)}): ${stderr.trim()}`));
  createInterface({ input: browser.stderr }).on("line", (line) => {
    const match = line.match(/DevTools listening on (ws:\/\/\S+)/);
    const wsUrl = match?.[1];
    if (wsUrl !== undefined && wsUrl.length > 0) {
      endpoint.resolve(new URL(wsUrl));
    } else {
      stderr = `${stderr}${line}\n`.slice(-2000);
    }
  });
  const timer = setTimeout(
    () => abort(`Timed out after ${timeout}ms; check page load and window.__DIAGRAM_READY`),
    timeout,
  );
  const interrupt = () => abort("Interrupted");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);

  /** @returns {Promise<T>} */
  async function run() {
    const targetHost = (await endpoint.promise).host;
    /** @type {unknown} */
    const rawTargets = await (await fetch(`http://${targetHost}/json/list`)).json();
    const targets = Array.isArray(rawTargets) ? rawTargets : [];
    /** @type {unknown} */
    const page = targets.find((target) => isRecord(target) && target.type === "page");
    if (!isRecord(page) || typeof page.webSocketDebuggerUrl !== "string") {
      throw new Error("Browser did not open a page target");
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    socket = ws;
    ws.addEventListener("error", () => {
      abort("Browser connection failed");
    });
    ws.addEventListener("close", () => {
      abort("Browser connection closed");
    });
    await once(ws, "open");
    /** @type {Map<number, PromiseWithResolvers<Record<string, unknown>>>} */
    const pending = new Map();
    /** @type {{ current: PromiseWithResolvers<void> | undefined }} */
    const loadWaiter = { current: undefined };
    ws.addEventListener("message", (/** @type {{ readonly data: unknown }} */ event) => {
      const text = typeof event.data === "string" ? event.data : "";
      if (text.length === 0) {
        abort("Browser sent a non-text CDP message");
        return;
      }
      const message = parseCdpMessage(text);
      if (message.id !== undefined) {
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          request?.reject(new Error(message.error.message ?? "CDP command failed"));
        } else {
          request?.resolve(message.result ?? {});
        }
      } else if (message.method === "Page.loadEventFired") {
        loadWaiter.current?.resolve();
      } else if (message.method !== undefined && message.params !== undefined) {
        const errMessage = pageError(message.method, message.params);
        if (errMessage !== undefined) {
          abort(errMessage);
        }
      }
    });
    /** @type {CdpSend} */
    function send(method, params = {}) {
      /** @type {PromiseWithResolvers<Record<string, unknown>>} */
      const request = Promise.withResolvers();
      requestId += 1;
      pending.set(requestId, request);
      ws.send(JSON.stringify({ id: requestId, method, params }));
      return request.promise;
    }
    await Promise.all([
      ...["Page", "Runtime", "Log", "Network"].map((domain) => send(`${domain}.enable`)),
      send("Network.setBlockedURLs", { urls: ["http://*/*", "https://*/*"] }),
      send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 860,
        deviceScaleFactor: scale,
        mobile: false,
      }),
    ]);
    // Arm load waiter right before navigation so prior about:blank load events cannot resolve it.
    const loaded = Promise.withResolvers();
    loadWaiter.current = loaded;
    const navigation = await send("Page.navigate", { url: pathToFileURL(input).href });
    if (typeof navigation.errorText === "string" && navigation.errorText.length > 0) {
      throw new Error(navigation.errorText);
    }
    await loaded.promise;
    return renderFn(send);
  }

  try {
    return await Promise.race([run(), failed.promise]);
  } finally {
    clearTimeout(timer);
    if (socket?.readyState === WebSocket.OPEN) {
      requestId += 1;
      socket.send(JSON.stringify({ id: requestId, method: "Browser.close" }));
    } else {
      browser.kill();
    }
    const kill = setTimeout(() => browser.kill("SIGKILL"), 1000);
    await closed;
    clearTimeout(kill);
    socket?.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Match render_svg.sh: anchor the last tile at the far edge, with at least 200px overlap.
 * @param {number} length
 * @returns {number[]}
 */
function positions(length) {
  const starts = [0];
  for (;;) {
    const last = starts.at(-1) ?? 0;
    if (last + 1900 >= length) {
      break;
    }
    starts.push(Math.min(last + 1700, length - 1900));
  }
  return starts;
}

/**
 * @param {unknown} value
 * @returns {{ x: number, y: number, width: number, height: number, overflow: string[], overlaps: string[] }}
 */
function parseMeasurement(value) {
  if (!isRecord(value)) {
    throw new Error("Invalid measurement result");
  }
  const { x, y, width, height, overflow, overlaps } = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Array.isArray(overflow) ||
    !Array.isArray(overlaps)
  ) {
    throw new Error("Incomplete measurement result");
  }
  return {
    x,
    y,
    width,
    height,
    overflow: overflow.map(String),
    overlaps: overlaps.map(String),
  };
}

/**
 * @param {string} stage
 * @param {RenderOptions} opts
 * @param {{ x: number, y: number, width: number, height: number, pixelWidth: number, pixelHeight: number, png: Buffer }} full
 * @param {(file: string, clip: ClipRect) => Promise<{ width: number, height: number, png: Buffer }>} capture
 * @returns {Promise<void>}
 */
async function captureReviewImages(stage, opts, full, capture) {
  const { previewWidth, scale } = opts;
  const { x, y, width, height, pixelWidth, pixelHeight } = full;
  const review = path.join(stage, "review");
  mkdirSync(review);
  const preview = await capture(path.join(review, "preview.png"), {
    x,
    y,
    width,
    height,
    scale: previewWidth / (scale * width),
  });
  if (preview.width !== previewWidth) {
    throw new Error(`Expected ${previewWidth}px preview, got ${preview.width}px`);
  }
  const tileW = Math.min(pixelWidth, 1900);
  const tileH = Math.min(pixelHeight, 1900);
  /** @param {number} i */
  const index = (i) => String(i + 1).padStart(2, "0");
  const xs = positions(pixelWidth);
  const ys = positions(pixelHeight);
  if (xs.length === 1 && ys.length === 1) {
    const file = path.join(review, `crop-r01-c01-x0-y0-${tileW}x${tileH}.png`);
    writeFileSync(file, full.png);
    return;
  }
  for (const [row, dy] of ys.entries()) {
    for (const [column, dx] of xs.entries()) {
      const name = `crop-r${index(row)}-c${index(column)}-x${dx}-y${dy}-${tileW}x${tileH}.png`;
      await capture(path.join(review, name), {
        x: x + dx / scale,
        y: y + dy / scale,
        width: tileW / scale,
        height: tileH / scale,
        scale: 1,
      });
    }
  }
}

/**
 * @param {RenderOptions} opts
 * @param {string} stage
 * @param {CdpSend} send
 */
async function render(opts, stage, send) {
  const { selector, allowOverflow } = opts;
  const response = await send("Runtime.evaluate", {
    expression: `(${measure.toString()})(${JSON.stringify(selector)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (isRecord(response.exceptionDetails)) {
    throw new Error(formatExceptionDetails(response.exceptionDetails));
  }
  const resultObj = isRecord(response.result) ? response.result : undefined;
  const { x, y, width, height, overflow, overlaps } = parseMeasurement(resultObj?.value);
  if (overflow.length > 0) {
    const message = `Canvas overflow: ${overflow.join("; ")}`;
    if (!allowOverflow) {
      throw new Error(message);
    }
    console.warn(`Warning: ${message}`);
  }
  if (overlaps.length > 0) {
    throw new Error(overlaps.join("; "));
  }

  /** @type {string[]} */
  const files = [];
  /**
   * @param {string} file
   * @param {ClipRect} clip
   */
  async function capture(file, clip) {
    const screenshot = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
    if (typeof screenshot.data !== "string") {
      throw new Error("Browser returned no screenshot data");
    }
    const png = Buffer.from(screenshot.data, "base64");
    writeFileSync(file, png);
    files.push(file);
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), png };
  }
  const full = await capture(path.join(stage, "render.png"), { x, y, width, height, scale: 1 });
  const { width: w, height: h } = full;
  if (opts.review !== null) {
    await captureReviewImages(
      stage,
      opts,
      { x, y, width, height, pixelWidth: w, pixelHeight: h, png: full.png },
      capture,
    );
    const singleCrop = path.join(stage, "review", `crop-r01-c01-x0-y0-${Math.min(w, 1900)}x${Math.min(h, 1900)}.png`);
    if (files.length === 2 && lstatSync(singleCrop, { throwIfNoEntry: false })?.isFile() === true) {
      files.push(singleCrop);
    }
  }
  return { w, h, files, crops: opts.review !== null ? files.length - 2 : 0 };
}

/**
 * @param {string} source
 * @param {string} review
 */
function publishReview(source, review) {
  const existing = lstatSync(review, { throwIfNoEntry: false });
  if (!existing) {
    renameSync(source, review);
    return;
  }
  if (!existing.isDirectory()) {
    throw new Error(`Review path must be a real directory: ${review}`);
  }
  const names = new Set(readdirSync(source));
  for (const name of names) {
    renameSync(path.join(source, name), path.join(review, name));
  }
  for (const entry of readdirSync(review, { withFileTypes: true })) {
    if (entry.isFile() && /^crop-r\d+-c\d+-x\d+-y\d+-\d+x\d+\.png$/.test(entry.name) && !names.has(entry.name)) {
      rmSync(path.join(review, entry.name));
    }
  }
}

/** @param {RenderOptions | undefined} opts */
async function main(opts) {
  if (!opts) {
    console.log(usage);
    return;
  }
  const { input, output, review, previewWidth, scale } = opts;
  mkdirSync(path.dirname(output), { recursive: true });
  const stage = mkdtempSync(path.join(path.dirname(output), ".diagram-html-"));
  try {
    if (opts.embed) {
      embedFonts(input);
    }
    const { w, h, files, crops } = await withPage(opts, (send) => render(opts, stage, send));
    for (const file of files) {
      try {
        verifyPng(file);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`verify_png.mjs: ${message}`, { cause: error });
      }
    }
    if (review !== null) {
      publishReview(path.join(stage, "review"), review);
    }
    renameSync(path.join(stage, "render.png"), output);
    console.log(
      `Render: HTML; Chromium; scale=${scale}\nDimensions: PNG ${w}x${h}\nHTML source: ${input}\nPNG: ${output}`,
    );
    if (review !== null) {
      console.log(
        `Review directory: ${review}\nPreview (${previewWidth}px): ${path.join(review, "preview.png")}\nNative crops: ${crops} file(s), max 1900x1900 with 200px overlap`,
      );
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await main(options());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`render_html.mjs: ${message}`);
    process.exitCode = 1;
  }
}
