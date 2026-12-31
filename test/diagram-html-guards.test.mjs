import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";
import { createTempWorkspace, htmlBrowserSkip, renderHtmlOk, runHtml } from "./fixtures/diagram-render.mjs";

const live = htmlBrowserSkip();

await test(
  "HTML geometry waits for __DIAGRAM_READY and detects canvas overflow, self-clipping, and edge clipping",
  live,
  () => {
    using workspace = createTempWorkspace("diagram-html-overflow-");
    const input = path.join(workspace.path, "overflow.html");
    const output = path.join(workspace.path, "overflow.png");
    const args = ["--selector", "#flow", "--no-review-images", input, output];
    writeFileSync(
      input,
      `<!doctype html><style>
      body { margin: 0 }
      #flow { position: relative; width: 240px; height: 120px }
      .node { position: absolute }
    </style><main id="flow">
      <div class="node" id="wide" style="left:10px;top:10px;width:40px;height:20px"></div>
      <div class="node" id="worker" style="left:10px;top:10px;width:100px;height:20px;overflow:hidden">
        <div style="height:60px">Worker</div>
      </div>
      <div class="node" id="clipped" style="left:20px;top:50px;width:80px;height:30px;overflow:hidden">
        <span style="display:block;margin-left:-12px">Label</span>
      </div>
      <div class="node" id="aria-clipped" style="left:120px;top:50px;width:80px;height:30px;overflow:hidden">
        <span aria-hidden="true" style="display:block;margin-left:-12px">Icon</span>
      </div>
    </main><script>
      window.__DIAGRAM_READY = false;
      setTimeout(() => {
        document.querySelector('#wide').style.left = '210px';
        window.__DIAGRAM_READY = true;
      }, 80);
    </script>`,
    );

    const rejected = runHtml(args);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /overflow:.*#wide outside canvas/);
    assert.match(rejected.stderr, /#worker \(100x60 content in 100x20 box\)/);
    assert.match(rejected.stderr, /#clipped clips content at its left or top edge/);
    assert.match(rejected.stderr, /#aria-clipped clips content at its left or top edge/);
    assert.equal(existsSync(output), false);

    const allowed = renderHtmlOk(["--allow-overflow", ...args]);
    assert.match(allowed.stderr, /Warning: Canvas overflow:/);
    assert.match(allowed.stderr, /#wide outside canvas/);
    assert.match(allowed.stderr, /#worker \(100x60 content in 100x20 box\)/);
    assert.deepEqual(verifyPng(output), { width: 480, height: 240 });
  },
);

await test("HTML geometry allows unclipped overflow and non-painted children without false positives", live, () => {
  using workspace = createTempWorkspace("diagram-html-clean-");
  const input = path.join(workspace.path, "clean.html");
  const output = path.join(workspace.path, "clean.png");
  writeFileSync(
    input,
    `<!doctype html><style>body { margin: 0 }</style>
    <main class="canvas" style="position:relative;width:240px;height:120px">
      <div class="node" id="flat" style="position:absolute;left:20px;top:20px;width:80px;height:30px">
        <span style="display:block;margin-left:-12px">Badge</span>
      </div>
      <div class="node" id="nonpainted" style="position:absolute;left:120px;top:20px;width:100px;height:60px;overflow:hidden">
        <span style="display:block;margin-left:-12px;visibility:hidden">Hidden</span>
        <span style="display:block;margin-left:-12px;opacity:0">Transparent</span>
        <div style="opacity:0"><span style="display:block;margin-left:-12px">Nested</span></div>
      </div>
    </main>`,
  );

  renderHtmlOk(["--no-review-images", input, output]);
  assert.deepEqual(verifyPng(output), { width: 480, height: 240 });
});

await test("HTML geometry rejects overlapping nodes and edge labels even with --allow-overflow", live, () => {
  using workspace = createTempWorkspace("diagram-html-overlap-");
  const input = path.join(workspace.path, "overlap.html");
  const output = path.join(workspace.path, "overlap.png");
  writeFileSync(
    input,
    `<!doctype html><style>
      #flow { position: relative; width: 200px; height: 90px }
      .node, .edge { position: absolute; top: 10px; left: 10px; width: 80px; height: 30px }
    </style><main id="flow">
      <div class="node" id="one"></div>
      <div class="node" id="two"></div>
      <span class="edge">Send job</span>
    </main>`,
  );

  const overlap = runHtml(["--allow-overflow", "--selector", "#flow", "--no-review-images", input, output]);
  assert.notEqual(overlap.status, 0);
  assert.match(overlap.stderr, /#one overlaps #two/);
  assert.match(overlap.stderr, /#one overlaps "Send job"/);
  assert.equal(existsSync(output), false);
});

await test("HTML geometry rejects invalid selectors and negative page origins", live, () => {
  using workspace = createTempWorkspace("diagram-html-origin-");
  const input = path.join(workspace.path, "geom.html");
  const output = path.join(workspace.path, "geom.png");
  /** @type {readonly (readonly [string, string, readonly string[], RegExp])[]} */
  const cases = [
    [
      "invalid-selector",
      '<!doctype html><style>body { margin: 0 }</style><main class="canvas" style="width:120px;height:80px"></main>',
      ["--selector", "["],
      /Invalid selector/,
    ],
    [
      "negative-origin",
      '<!doctype html><style>body { margin: 0 }</style><main class="canvas" style="width:120px;height:80px;margin-left:-10px;margin-top:-10px"></main>',
      [],
      /negative page coordinates/,
    ],
  ];
  for (const [label, html, extraArgs, expected] of cases) {
    writeFileSync(input, html);
    const result = runHtml([...extraArgs, "--no-review-images", input, output]);
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, expected, label);
    assert.equal(existsSync(output), false, label);
  }
});

await test(
  "page exceptions, console errors, broken fonts, and blocked network requests fail before export",
  live,
  () => {
    using workspace = createTempWorkspace("diagram-html-errors-");
    const input = path.join(workspace.path, "bad.html");
    const output = path.join(workspace.path, "bad.png");
    /** @type {readonly (readonly [string, string, RegExp])[]} */
    const failureCases = [
      [
        "runtime-exception",
        "<script>window.__DIAGRAM_READY = false; throw Error('broken wire')</script>",
        /broken wire/,
      ],
      ["console-error", "<script>console.error('missing port')</script>", /missing port/],
      [
        "broken-font",
        "<style>@font-face {font-family:Bad; src:url(data:font/woff2;base64,abc)} body {font-family:Bad}</style>",
        /Font failed to load|Failed to decode|OTS parsing error/,
      ],
      [
        "blocked-network",
        '<img src="https://example.invalid/unavailable.png">',
        /Blocked external|ERR_BLOCKED_BY_CLIENT/,
      ],
    ];
    for (const [label, markup, expected] of failureCases) {
      writeFileSync(input, `<!doctype html><main class="canvas">Diagram${markup}</main>`);
      const result = runHtml(["--no-review-images", input, output]);
      assert.notEqual(result.status, 0, label);
      assert.match(result.stderr, expected, label);
      assert.equal(existsSync(output), false, label);
    }
  },
);
