---
name: diagram-creation
description: "Rendered technical diagrams (architecture, sequence, data flow, state) with editable HTML/SVG/D2 source. Not charts, slides, or illustrations."
metadata:
  version: "3.0.0"
  owner: "local"
  status: "active"
---

# Diagram Creation

Start with a verified model and a one-sentence thesis: what should the reader understand at a glance?
Inspect the source or supplied facts before styling. Separate current behavior from proposals.
Honor the requested views, format and style. For review only, inspect the supplied image against the facts without rebuilding it.

## Prerequisites and mode selection

Resolve paths from this skill directory. Check only the selected mode's tools. Respect install restrictions and keep renderers out of project dependencies unless the project needs them.
Prerequisites depend on the selected mode: HTML needs Node and a discovered Chromium browser, SVG-native needs Node and `rsvg-convert`, and D2 adds `d2` and Python 3. When current or standing environment policy permits installs and the selected fallback mode needs them, on macOS use `brew install librsvg` for SVG-native and `brew install d2` plus `brew install python` for D2; on Linux install `librsvg` (such as `librsvg2-bin` or `librsvg`), Python 3 via the system package manager, and `d2` from upstream releases (`d2lang.com`). Do not ask again for covered installs.

Choose one mode per view:

1. **HTML/CSS with DOM-measured SVG connectors (default).** Use for static technical diagrams delivered as editable HTML and a 2x PNG, not for interactive web briefs, dashboards or apps. Runs on macOS, Linux and Windows with Node and a Chromium browser; no npm runtime dependencies.
   `render_html.mjs` discovers a browser from `--chrome`, `DIAGRAM_CHROME`, `CHROME_BIN`, cached Playwright Chromium (`PLAYWRIGHT_BROWSERS_PATH` or the platform cache), then installed Chrome, Brave or Chromium on `PATH` or platform app paths. A bad explicit `--chrome` or environment path is reported with that path; correct it or clear it so auto-discovery can run. If no browser is installed, switch to SVG-native rather than adding project dependencies.
   Read [HTML editorial design](references/html-editorial.md) before authoring. Use the bundled OFL fonts in `assets/fonts/fonts.css`.
   `assets/html-starter.html` is optional, not a prescribed layout. Use `--embed-fonts` for standalone HTML outside the skill directory; if bundled `.woff2` font files are absent (for example in text-only skill bundles), remove the `<link ... data-diagram-fonts>` stylesheet reference, use installed system fonts, omit `--embed-fonts`, and deliver standalone HTML without embedded fonts (or switch to SVG-native).
2. **Pure editable SVG.** Use for an explicit `.svg` source request or a browserless host such as Android/Termux.
   Read [SVG-native design](references/svg-native.md). The Bash helper needs Node and `rsvg-convert` (librsvg), which ignores embedded `@font-face` and uses installed fonts.
3. **D2.** Use when requested or when graph density clearly calls for automatic layout.
   Read [the D2 guide](references/style-guide.md). In addition to the SVG tools, publication needs `d2` and Python 3 with `fcntl.flock` (macOS/Linux).
   D2 0.12+ includes open-source `tala` alongside `elk` and `dagre`. The helper defaults to ELK.

## Prove the edges

List the paths the reader must be able to trace. For each arrow name the source, verb, destination and condition.
Check ownership, order, concurrency, retry identity, and the success and failure outcomes against the evidence.

- A directed arrow asserts real causality, ordering or dependency. Use containment or proximity for association.
- Mark the sync/async handoff. If a transaction writes an outbox and a relay publishes to a queue, show both steps. Never draw a direct synchronous call to the consumer.
- Start failure branches at the decision maker. A router's circuit breaker diverts traffic at the router, not at the exit of a downstream pool.
- Keep independent effects on separate paths. Recheck every path after reflow. Never drop a required edge to avoid a crossing.

## Compose for the destination

Choose the display width, aspect ratio, entry point and reading direction. Reserve connector lanes before placing labels.

| Question                     | Visual grammar                                                          |
| ---------------------------- | ----------------------------------------------------------------------- |
| How does work move?          | A primary spine with explicit handoffs and side branches                |
| Who acts when?               | Swimlanes with one event per row, or a shared-axis timeline for overlap |
| What changes?                | Before/after small multiples with matching positions and scale          |
| Who owns what?               | A system map with real boundaries or an exploded stack for layers       |
| Which transitions are legal? | A clean state-machine corridor with separate retry and failure lanes    |

Make **one centerpiece materially richer** than the periphery. Show the mechanism: a ledger that adds up, scaled time tracks, an SLO threshold gate, a routing table or a segmented traffic meter. Never invent measurements.

Budget attention: **85% quiet, 10% supporting, 5% electric**. Use three elevations: ground, grouped surfaces, raised focus.
Reserve the strongest contrast for the thesis. Pair semantic color with words or shape. Keep meaningful text at least 14–16px at display width.
Reflow before shrinking type. For difficult boundaries or routing, see [layout and traceability](references/style-guide.md).

## Render and inspect

Shell variables do not persist across separate shell tool calls. Pass this skill's resolved absolute directory directly in each command, or set `SKILL_DIR` inside the same shell invocation. On hosts storing skill bundles outside the workspace filesystem (for example standalone `pi-durable`), materialize the skill first and use the returned on-disk directory as `SKILL_DIR` before running any renderer (rematerializing after a workspace restart). Invoke `.sh` helpers through `bash` so hosts that materialize skill files without executable mode bits still run them. Substitute the destination width for 900, or omit `--preview-width` for the 980px default.

```bash
# HTML: work on a copy. Embedding fonts updates the HTML in place.
SKILL_DIR="/path/to/diagram-creation"
node "$SKILL_DIR/scripts/render_html.mjs" --embed-fonts --preview-width 900 diagram.html diagram.png

# SVG: keep the source editable.
SKILL_DIR="/path/to/diagram-creation"
bash "$SKILL_DIR/scripts/render_svg.sh" --preview-width 900 diagram.svg diagram.png

# D2: output base produces both SVG and PNG.
SKILL_DIR="/path/to/diagram-creation"
d2 validate diagram.d2
bash "$SKILL_DIR/scripts/render_diagram.sh" --preview-width 900 diagram.d2 diagram
```

1. Resolve the HTML renderer's DOM overflow and node/label collision findings. Require full PNG decode for every mode. Neither check proves the drawing is correct.
2. **Open the complete PNG, exact-width preview and every overlapping native crop.** Read the preview at display size. Trace each arrowhead, label and boundary in the crops; check for clipping, font shifts and missing strokes.
3. Fix structure first: wrap, stack phases, move ports or reserve another lane. Render and inspect again after changes.
4. Remove rejected candidates and review directories. Rerender the selected source to a temporary output with `--no-review-images` and the same settings. Compare with the inspected export. If it differs, resolve why and inspect the replacement before delivery.

## Deliver

- HTML editorial: standalone editable `.html` with embedded fonts (or installed system fonts without `<link ... data-diagram-fonts>` when bundled `.woff2` assets are absent) and a 2x `.png`.
- SVG-native: editable `.svg` and rendered `.png`.
- D2: editable `.d2`, rendered `.svg` and `.png`.

Keep final deliverables in a persistent workspace path (such as `/workspace` in containerized Durable hosts); in Roam, delivered paths belong to the conversation's execution machine.
Give final paths, renderer and dimensions. Report actual decode, source/export alignment and visual inspection results, plus any unresolved factual or visual limits.
