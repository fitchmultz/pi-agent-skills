import { accessSync, constants, globSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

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

/**
 * @param {URL} dir
 * @param {string} filename
 * @param {BufferEncoding} encoding
 * @returns {string}
 */
function readBundledFontAsset(dir, filename, encoding) {
  try {
    return readFileSync(new URL(filename, dir), encoding);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `Missing bundled font asset "${filename}" (for example in a text-only skill bundle). Remove the <link ... data-diagram-fonts> tag and render without --embed-fonts using installed system fonts, or switch to SVG-native.`,
        { cause: error },
      );
    }
    throw error;
  }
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
  const license = readBundledFontAsset(dir, "OFL.txt", "utf8");
  const css = readBundledFontAsset(dir, "fonts.css", "utf8").replace(
    /url\("\.\/([\w-]+\.woff2)"\)/g,
    (_, /** @type {string} */ name) => `url("data:font/woff2;base64,${readBundledFontAsset(dir, name, "base64")}")`,
  );
  writeFileSync(
    input,
    html.replace(link, () => `<style data-diagram-fonts>\n/* ${license} */\n${css}</style>`),
  );
}
