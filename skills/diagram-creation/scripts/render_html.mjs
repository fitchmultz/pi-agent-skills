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
  if (values.help) return;
  if (!input || !output || extra.length) throw new Error(usage);
  const scale = Number(values.scale);
  if (!(scale > 0 && scale <= 4)) throw new Error("--scale must be a positive number no greater than 4");
  for (const key of ["preview-width", "timeout"]) {
    if (!/^[1-9]\d*$/.test(values[key]) || !Number.isSafeInteger(Number(values[key]))) {
      throw new Error(`--${key} must be a positive integer`);
    }
  }
  if (!values.selector.trim()) throw new Error("--selector must be a CSS selector");
  if (!/\.html$/i.test(input) || !lstatSync(input, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`input must be a regular .html file: ${input}`);
  }
  const target = lstatSync(output, { throwIfNoEntry: false });
  if (!/\.png$/i.test(output) || (target && !target.isFile())) throw new Error(`invalid .png output: ${output}`);
  const chrome = findChrome(values.chrome);
  if (!chrome)
    throw new Error(
      "Chrome or Chromium not found. Set DIAGRAM_CHROME to a browser executable or use render_svg.sh on browserless systems such as Termux.",
    );
  return {
    input,
    output,
    chrome,
    scale,
    selector: values.selector,
    timeout: Number(values.timeout),
    previewWidth: Number(values["preview-width"]),
    embed: values["embed-fonts"],
    allowOverflow: values["allow-overflow"],
    review: values["no-review-images"] ? null : output.slice(0, -4) + "-review",
  };
}

function* candidates(explicit) {
  if (explicit) {
    yield explicit;
    return;
  }
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    path.join(
      process.platform === "darwin"
        ? path.join(homedir(), "Library/Caches")
        : process.platform === "win32"
          ? process.env.LOCALAPPDATA || path.join(homedir(), "AppData/Local")
          : process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"),
      "ms-playwright",
    );
  for (const pattern of [
    "chromium_headless_shell-*/*/{chrome-headless-shell,headless_shell}{,.exe}",
    "chromium-*/*/*.app/Contents/MacOS/{Google Chrome for Testing,Chromium}",
    "chromium-*/*/{chrome,chrome.exe}",
  ]) {
    const matches = globSync(pattern, { cwd: cache });
    for (const file of matches.sort((a, b) => b.localeCompare(a, "en", { numeric: true })))
      yield path.join(cache, file);
  }
  if (process.platform === "darwin") {
    for (const app of ["Google Chrome", "Brave Browser", "Chromium"])
      yield `/Applications/${app}.app/Contents/MacOS/${app}`;
  } else if (process.platform === "win32") {
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(
      Boolean,
    )) {
      yield path.join(root, "Google/Chrome/Application/chrome.exe");
      yield path.join(root, "Microsoft/Edge/Application/msedge.exe");
    }
    yield "chrome.exe";
    yield "msedge.exe";
  }
  yield* ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave-browser"];
}

export function findChrome(explicit = process.env.DIAGRAM_CHROME || process.env.CHROME_BIN) {
  const dirs = (process.env.PATH || "").split(path.delimiter);
  for (const candidate of candidates(explicit)) {
    for (const file of path.basename(candidate) === candidate
      ? dirs.map((dir) => path.join(dir, candidate))
      : [candidate]) {
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return path.resolve(file);
      } catch {
        /* Try the next installation. */
      }
    }
  }
}

export function embedFonts(input) {
  const html = readFileSync(input, "utf8");
  const link = /<link\b[^>]*?\sdata-diagram-fonts(?=[\s=/>])[^>]*>/gi;
  if (!html.match(link)) {
    if (/<style\s+data-diagram-fonts\b/i.test(html)) return;
    throw new Error('--embed-fonts requires a <link rel="stylesheet" data-diagram-fonts> in the input HTML');
  }
  const dir = new URL("../assets/fonts/", import.meta.url);
  const license = readFileSync(new URL("OFL.txt", dir), "utf8");
  const css = readFileSync(new URL("fonts.css", dir), "utf8").replace(
    /url\("\.\/([\w-]+\.woff2)"\)/g,
    (_, name) => `url("data:font/woff2;base64,${readFileSync(new URL(name, dir), "base64")}")`,
  );
  writeFileSync(
    input,
    html.replace(link, () => `<style data-diagram-fonts>\n/* ${license} */\n${css}</style>`),
  );
}

// Runs inside the page, after navigation. Coordinates are CSS pixels relative to the document.
async function measure(selector) {
  if (document.readyState !== "complete")
    await new Promise((resolve) => window.addEventListener("load", resolve, { once: true }));
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  await document.fonts.ready;
  while ("__DIAGRAM_READY" in window && window.__DIAGRAM_READY !== true) await nextFrame();
  await nextFrame();
  await nextFrame();
  await document.fonts.ready;
  for (const face of document.fonts) {
    if (face.status === "error") throw new Error(`Font failed to load: ${face.family} ${face.weight} ${face.style}`);
  }
  const canvas = document.querySelector(selector) || (selector === ".canvas" && document.body);
  if (!canvas) throw new Error(`No element matches ${selector}`);
  const { left, top, right, bottom, width, height } = canvas.getBoundingClientRect();
  if (!width || !height) throw new Error(`${selector} has no visible area`);
  const overflow = [],
    overlaps = [];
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
      name: el.id ? `#${el.id}` : JSON.stringify(el.textContent.trim().replace(/\s+/g, " ")),
    }))
    .filter(({ rect }) => rect.width && rect.height);
  for (const [i, a] of boxes.entries()) {
    const r = a.rect;
    if (r.left < left || r.top < top || r.right > right || r.bottom > bottom) overflow.push(`${a.name} outside canvas`);
    if (a.node && a.el instanceof HTMLElement && a.el.clientWidth && a.el.clientHeight) {
      const { scrollWidth, scrollHeight, clientWidth, clientHeight } = a.el;
      if (scrollWidth > clientWidth + 1 || scrollHeight > clientHeight + 1) {
        overflow.push(`${a.name} (${scrollWidth}x${scrollHeight} content in ${clientWidth}x${clientHeight} box)`);
      }
    }
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j];
      if (!a.node && !b.node) continue;
      if (a.node && b.node && a.el.contains(b.el)) continue;
      const s = b.rect;
      if (r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top)
        overlaps.push(`${a.name} overlaps ${b.name}`);
    }
  }
  return { x: left + scrollX, y: top + scrollY, width, height, overflow, overlaps };
}

function pageError(method, params) {
  if (method === "Network.loadingFailed" && params.blockedReason === "inspector")
    return `Blocked external ${params.type} request: diagrams must work offline`;
  if (method === "Runtime.exceptionThrown")
    return params.exceptionDetails.exception?.description || params.exceptionDetails.text;
  if (method === "Log.entryAdded" && params.entry.level === "error")
    return `${params.entry.text} ${params.entry.url || ""}`;
  if (method === "Runtime.consoleAPICalled" && params.type === "error") {
    return `console.error: ${params.args.map((arg) => arg.description ?? arg.value).join(" ")}`;
  }
}

async function withPage({ chrome, timeout, input, scale }, render) {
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
  const endpoint = Promise.withResolvers(),
    failed = Promise.withResolvers();
  const abort = (message) => failed.reject(new Error(message));
  let socket,
    stderr = "",
    id = 0;
  const closed = new Promise((resolve) => browser.once("close", resolve));
  browser.on("error", failed.reject);
  browser.on("exit", (code) => abort(`Browser exited (${code}): ${stderr.trim()}`));
  createInterface({ input: browser.stderr }).on("line", (line) => {
    const match = line.match(/DevTools listening on (ws:\/\/\S+)/);
    if (match) endpoint.resolve(new URL(match[1]));
    else stderr = (stderr + line + "\n").slice(-2000);
  });
  const timer = setTimeout(
    () => abort(`Timed out after ${timeout}ms; check page load and window.__DIAGRAM_READY`),
    timeout,
  );
  const interrupt = () => abort("Interrupted");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);

  async function run() {
    const { host } = await endpoint.promise;
    const targets = await (await fetch(`http://${host}/json/list`)).json();
    const page = targets.find((target) => target.type === "page");
    if (!page) throw new Error("Browser did not open a page target");
    socket = new WebSocket(page.webSocketDebuggerUrl);
    socket.onerror = () => abort("Browser connection failed");
    socket.onclose = () => abort("Browser connection closed");
    await once(socket, "open");
    const pending = new Map();
    let loaded;
    socket.onmessage = ({ data }) => {
      const { id, result, error, method, params } = JSON.parse(data);
      if (id) {
        const request = pending.get(id);
        pending.delete(id);
        if (error) request?.reject(new Error(error.message));
        else request?.resolve(result);
      } else if (method === "Page.loadEventFired") loaded?.resolve();
      else {
        const message = pageError(method, params);
        if (message) abort(message);
      }
    };
    function send(method, params = {}) {
      const request = Promise.withResolvers();
      pending.set(++id, request);
      socket.send(JSON.stringify({ id, method, params }));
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
    loaded = Promise.withResolvers();
    const navigation = await send("Page.navigate", { url: pathToFileURL(input).href });
    if (navigation.errorText) throw new Error(navigation.errorText);
    await loaded.promise;
    return render(send);
  }

  try {
    return await Promise.race([run(), failed.promise]);
  } finally {
    clearTimeout(timer);
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: ++id, method: "Browser.close" }));
    else browser.kill();
    const kill = setTimeout(() => browser.kill("SIGKILL"), 1000);
    await closed;
    clearTimeout(kill);
    socket?.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Match render_svg.sh: anchor the last tile at the far edge, with at least 200px overlap.
function positions(length) {
  const starts = [0];
  while (starts.at(-1) + 1900 < length) starts.push(Math.min(starts.at(-1) + 1700, length - 1900));
  return starts;
}

async function render(opts, stage, send) {
  const { scale, selector, allowOverflow, previewWidth } = opts;
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression: `(${measure})(${JSON.stringify(selector)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  const { x, y, width, height, overflow, overlaps } = result.value;
  if (overflow.length) {
    const message = `Canvas overflow: ${overflow.join("; ")}`;
    if (!allowOverflow) throw new Error(message);
    console.warn(`Warning: ${message}`);
  }
  if (overlaps.length) throw new Error(overlaps.join("; "));

  const files = [];
  async function capture(file, clip) {
    const { data } = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
    const png = Buffer.from(data, "base64");
    writeFileSync(file, png);
    files.push(file);
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), png };
  }
  const full = await capture(path.join(stage, "render.png"), { x, y, width, height, scale: 1 });
  const { width: w, height: h } = full;
  if (opts.review) {
    const review = path.join(stage, "review");
    mkdirSync(review);
    const preview = await capture(path.join(review, "preview.png"), {
      x,
      y,
      width,
      height,
      scale: previewWidth / (scale * width),
    });
    if (preview.width !== previewWidth) throw new Error(`Expected ${previewWidth}px preview, got ${preview.width}px`);
    const tileW = Math.min(w, 1900),
      tileH = Math.min(h, 1900);
    const index = (i) => String(i + 1).padStart(2, "0");
    const xs = positions(w);
    const ys = positions(h);
    if (xs.length === 1 && ys.length === 1) {
      const name = `crop-r01-c01-x0-y0-${tileW}x${tileH}.png`;
      const file = path.join(review, name);
      writeFileSync(file, full.png);
      files.push(file);
    } else {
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
  }
  return { w, h, files, crops: opts.review ? files.length - 2 : 0 };
}

function publishReview(source, review) {
  const existing = lstatSync(review, { throwIfNoEntry: false });
  if (!existing) return renameSync(source, review);
  if (!existing.isDirectory()) throw new Error(`Review path must be a real directory: ${review}`);
  const names = new Set(readdirSync(source));
  for (const name of names) renameSync(path.join(source, name), path.join(review, name));
  for (const entry of readdirSync(review, { withFileTypes: true })) {
    if (entry.isFile() && /^crop-r\d+-c\d+-x\d+-y\d+-\d+x\d+\.png$/.test(entry.name) && !names.has(entry.name))
      rmSync(path.join(review, entry.name));
  }
}

async function main(opts) {
  if (!opts) return console.log(usage);
  const { input, output, review, previewWidth, scale } = opts;
  mkdirSync(path.dirname(output), { recursive: true });
  const stage = mkdtempSync(path.join(path.dirname(output), ".diagram-html-"));
  try {
    if (opts.embed) embedFonts(input);
    const { w, h, files, crops } = await withPage(opts, (send) => render(opts, stage, send));
    for (const file of files) {
      try {
        verifyPng(file);
      } catch (error) {
        throw new Error(`verify_png.mjs: ${error.message}`);
      }
    }
    if (review) publishReview(path.join(stage, "review"), review);
    renameSync(path.join(stage, "render.png"), output);
    console.log(
      `Render: HTML; Chromium; scale=${scale}\nDimensions: PNG ${w}x${h}\nHTML source: ${input}\nPNG: ${output}`,
    );
    if (review)
      console.log(
        `Review directory: ${review}\nPreview (${previewWidth}px): ${path.join(review, "preview.png")}\nNative crops: ${crops} file(s), max 1900x1900 with 200px overlap`,
      );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await main(options());
  } catch (error) {
    console.error(`render_html.mjs: ${error.message}`);
    process.exitCode = 1;
  }
}
