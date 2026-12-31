import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { isRecord } from "../../test-support/source-files.mjs";

const captureSource = readFileSync(new URL("../../skills/dogfood/assets/terminal-capture.js", import.meta.url), "utf8");

/**
 * @typedef {{
 *   textContent: string,
 *   display?: string,
 *   visibility?: string,
 *   opacity?: string,
 *   width?: number,
 *   height?: number,
 * }} OverlayFixture
 */

/** @param {number} viewportY @param {number} [rows] */
export function makeTerm(viewportY, rows = 24) {
  return {
    rows,
    cols: 80,
    buffer: {
      active: {
        viewportY,
        baseY: 100,
        cursorX: 3,
        cursorY: 5,
        /** @param {number} y */
        getLine: (y) => ({ translateToString: () => `line ${y}` }),
      },
    },
  };
}

/**
 * @param {{
 *   term?: Record<string, unknown>,
 *   overlay?: OverlayFixture,
 *   screenText?: string,
 *   bodyText?: string,
 * }} [options]
 */
export function runTerminalCapture(options = {}) {
  const screenText = options.screenText ?? "";
  const terminalChildren = [
    {
      tagName: "DIV",
      className: "xterm-screen",
      textContent: screenText,
      childNodes: [{ nodeType: 1, textContent: screenText }],
      style: { display: "block", visibility: "visible", opacity: "1" },
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    },
  ];
  if (options.overlay !== undefined) {
    const overlay = options.overlay;
    terminalChildren.push({
      tagName: "DIV",
      className: "",
      textContent: overlay.textContent,
      childNodes: [{ nodeType: 3, textContent: overlay.textContent }],
      style: {
        display: overlay.display ?? "block",
        visibility: overlay.visibility ?? "visible",
        opacity: overlay.opacity ?? "0.75",
      },
      getBoundingClientRect: () => ({
        width: overlay.width ?? 120,
        height: overlay.height ?? 24,
      }),
    });
  }
  const bodyText = options.bodyText ?? "";
  /** @type {unknown} */
  const result = runInNewContext(
    captureSource,
    {
      window: { term: { ...options.term, element: { children: terminalChildren } } },
      document: { title: "ttyd", body: { innerText: bodyText, textContent: bodyText } },
      location: { href: "http://127.0.0.1:7681/" },
      /** @param {{ style: Record<string, string> }} element */
      getComputedStyle: (element) => element.style,
    },
    { filename: "terminal-capture.js" },
  );
  assert.ok(isRecord(result), "terminal capture did not return an object");
  return structuredClone(result);
}
