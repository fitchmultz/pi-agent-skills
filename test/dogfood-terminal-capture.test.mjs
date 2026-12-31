import assert from "node:assert/strict";
import test from "node:test";
import { makeTerm, runTerminalCapture } from "./fixtures/dogfood-terminal-capture.mjs";

await test("terminal capture rejects only visible reconnect overlays", () => {
  const cases = [
    { name: "return symbol overlay", overlay: { textContent: "Press ⏎ to Reconnect" }, ok: false, stale: true },
    { name: "Enter text overlay", overlay: { textContent: "Press Enter to Reconnect" }, ok: false, stale: true },
    { name: "xterm screen decoy", screenText: "Press ⏎ to Reconnect", ok: true },
    { name: "document body text", bodyText: "Press ⏎ to Reconnect", ok: true },
    { name: "unrelated overlay text", overlay: { textContent: "Reconnected" }, ok: true },
    { name: "display:none overlay", overlay: { textContent: "Press ⏎ to Reconnect", display: "none" }, ok: true },
    {
      name: "visibility:hidden overlay",
      overlay: { textContent: "Press ⏎ to Reconnect", visibility: "hidden" },
      ok: true,
    },
    { name: "opacity:0 overlay", overlay: { textContent: "Press ⏎ to Reconnect", opacity: "0" }, ok: true },
    { name: "zero-width overlay", overlay: { textContent: "Press ⏎ to Reconnect", width: 0 }, ok: true },
  ];

  for (const { name, ok, stale, ...input } of cases) {
    const result = runTerminalCapture({ term: makeTerm(95), ...input });
    assert.equal(result["ok"], ok, name);
    assert.equal(result["stale"], stale, name);
  }
});

await test("terminal capture reports viewport-relative cursor coordinates and visibility", () => {
  const cases = [
    { name: "cursor inside viewport", viewportY: 95, cursor: { x: 3, y: 10, absoluteY: 105, visible: true } },
    {
      name: "cursor below scrolled-back viewport",
      viewportY: 0,
      cursor: { x: 3, y: 105, absoluteY: 105, visible: false },
    },
  ];

  for (const { name, viewportY, cursor } of cases) {
    const result = runTerminalCapture({ term: makeTerm(viewportY) });
    assert.equal(result["ok"], true, name);
    assert.deepEqual(result["cursor"], cursor, name);
  }
});
