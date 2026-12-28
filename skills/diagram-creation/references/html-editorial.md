# Editorial diagrams in HTML and CSS

Use the DOM for typography and layout, inline SVG for precise routes, and headless Chromium for the 2x PNG. Design for the width where the diagram will be read. More pixels sharpen an edge; they do not make a label larger.

## Set the page before drawing wires

Work in a new HTML file or copy `../assets/html-starter.html` and replace its composition. Keep CSS, script and glyphs inline. Include this hook in the head:

```html
<link rel="stylesheet" href="./fonts/fonts.css" data-diagram-fonts />
```

The link is relative to the starter. Keep the `data-diagram-fonts` attribute on the stylesheet link: it is the marker `render_html.mjs --embed-fonts` looks for. On a standalone copy, run `render_html.mjs --embed-fonts` before judging text fit. It replaces that marked `<link ... data-diagram-fonts>` tag in place with a `<style data-diagram-fonts>` block containing the bundled font data and license, so reruns are idempotent and only the marked link is rewritten; without the marker the helper exits with guidance. Keep the resulting style block. Reopen the HTML away from the skill directory to verify it stands alone.

- Set a fixed `.canvas` width near the destination width. Use CSS Grid for tracks and Flexbox for rows within a node. Let copy set heights. Give the frame 32–48px margins, cards 16–24px padding and routes their own gutters.
- Size type in CSS pixels: `target size × canvas width / display width`. A 1200px canvas shown at 900px needs 20px source text for 15px reading size. Aim for 14–16px or larger for meaningful labels, with 1.35–1.5 line height. Reserve microtype for redundant cues.
- Use Inter 400/500/600/700 for prose and hierarchy, JetBrains Mono 400/500 for IDs, units and tabular figures, Instrument Serif 400 normal or italic for display. Align numbers on the decimal or right edge. Never synthesize a heavy serif or bold mono.
- Spend about 85% of the field on quiet ground and ink, 10% on supporting structure, 5% on the electric accent. Give ground no lift, groups a tint or hairline, and the focal mechanism the strongest separation. Squint: one thing should still lead.

## Four art directions

Adapt one system to the subject. These are surface and type choices, not page templates. Apply texture to open ground only; make reading surfaces opaque.

### Stripe crisp light | architecture and durable handoffs

```css
.canvas {
  --paper: #fcfdfe;
  --ink: #14213d;
  --accent: #2563eb;
  --route: #635bff;
  background: radial-gradient(#dde4ef 0.8px, transparent 1px) 0 0/16px 16px var(--paper);
}
.band {
  background: #f6f8fb;
  border: 1px solid #e5eaf2;
  border-radius: 20px;
}
.node {
  background: white;
  border: 1px solid #dfe6f0;
  border-radius: 14px;
}
```

Set Inter 700 display at 38px/1.1 with `-.035em` tracking. Pair 600 node names with mono 500 entries. Keep ordinary nodes flat inside zones and lift only the focus node or transaction ledger; use blue for the committed value or violet for the publication route. Do not outline every service in accent ink.

### Tailscale warm archival editorial | staged rollouts and state

```css
.canvas {
  --paper: #f9f7f5;
  --ink: #322d29;
  --go: #247253;
  --stop: #b75032;
  --hold: #98661b;
  background: var(--paper);
}
.band {
  background: #f2efeb;
  border-top: 1px solid #ded7d0;
}
.hero {
  background: #fffefc;
  border: 1px solid #ded7d0;
  border-radius: 12px;
  box-shadow:
    0 3px 0 #e6dfd7,
    0 9px 16px -10px #49352340;
}
h1 {
  font:
    400 50px/1.02 "Instrument Serif",
    serif;
  letter-spacing: -0.02em;
}
```

Italicize one consequential word in the headline. Number the bands in mono, label policy in Inter 500 and set the actual predicate next to its branch. Use green for advance, ochre for hold and clay for rollback. Give the traffic meter a recessed track and a thin top highlight on the filled segments.

### Vercel high-contrast precision | concurrency and scheduling

```css
.canvas {
  --paper: #fff;
  --ink: #14171f;
  --accent: #2563eb;
  background: var(--paper);
}
.track {
  background: #f6f7f9;
  border-block: 1px solid #e4e7ec;
}
.scheduler {
  color: white;
  background: #14171f;
  border: 1px solid #070a10;
  box-shadow:
    inset 0 1px #ffffff21,
    0 6px 12px -7px #14171f66;
}
.cpu {
  background: var(--accent);
}
.io {
  background: repeating-linear-gradient(135deg, #2563eb20 0 4px, #2563eb80 4px 6px);
}
```

Set a shared mono time ruler above the tracks. Assign each task a color and keep that identity across solid CPU and hatched I/O marks. Put the actual scheduler strip or summary in the obsidian bar. Use Inter 700 at 32px for the result, smaller mono for the unit and interval. Avoid a second dark banner competing with it.

### Linear / Cloudflare precision dark | routing and failover

```css
.canvas {
  --paper: #0d1017;
  --ink: #edf2fa;
  --primary: #36d399;
  --alternate: #6495ff;
  --failure: #f5b454;
  background: radial-gradient(#222939 0.75px, transparent 1px) 0 0/18px 18px var(--paper);
}
.band {
  background: #141923;
  border: 1px solid #262f40;
  border-radius: 16px;
}
.hero {
  background: #1a2130;
  border: 1px solid #39465d;
  border-radius: 12px;
  box-shadow:
    inset 0 1px #ffffff0d,
    0 10px 24px -10px #0009;
}
```

Pair Inter 600 titles with mono 500 region codes. Use emerald for the chosen route, cobalt for alternatives and amber for exceptional paths. Support color with a verb or dash pattern. Get separation from the 1px rim and changes in surface value, never neon blur.

## Give the centerpiece a job

Choose the one mechanism that proves the thesis. Let peripheral nodes carry just a name and a distinguishing fact. Use verified inputs; the numbers below illustrate construction only.

- **Split ledger.** Put debits and credits in aligned columns with a shared total rule. If 120 requests split into 90 served and 30 deferred, show `90 + 30 = 120` and size the bar with `grid-template-columns:90fr 30fr`. Keep both counts on the same denominator.
- **Time tracks.** For a shared window `[t0,t1]`, place each interval at `(start-t0)/(t1-t0)` of the track and give it width `(end-start)/(t1-t0)`. Align all tracks to the same ticks. Hatch waits; leave true idle gaps empty. Drop vertical rules across lanes at overlap boundaries and label the interval in milliseconds. On one core, CPU slices cannot overlap.
- **Traffic and policy.** For 5% increments use 20 equal cells, filling one at 5% and five at 25%. For other steps use a continuous fill rather than rounding away traffic. Place the observed value, comparison operator, SLO threshold and window together at the gate. Show what happens on equality.
- **Routing table.** Align `match`, `pool` and `fallback` in compact rows. Highlight the selected row and launch the wire at its own port. A breaker evaluated by the router branches there, before the unavailable pool. Never imply that pool forwarded the request.
- **Glyphs.** Draw a small inline SVG or use a consistent Lucide glyph on a 24-unit grid, `fill="none"`, `stroke="currentColor"`, 1.75–2px rounded strokes. Use one recognizable silhouette per role. Name the role in text too.

## Measure ports, then draw

Reorder nodes and ports before adding bends. Reserve a corridor for each trunk, another for retry or failover. Use solid arrows for the primary path, labeled dashes for asynchronous delivery and a separate return lane for retries. Show the outbox write, relay and queue handoff explicitly. A convenient straight line must never suggest synchronous completion.

Use a positioned, untransformed `.canvas` with no border. Give its direct child `svg.connectors` absolute `inset:0; width:100%; height:100%; pointer-events:none`. Layer bands below wires and `.node` content above. Reuse the starter's SVG marker `id="arrow"` with its reference point at the tip. Add `<span class="edge">publishes</span>` directly inside the canvas and center it on a clear segment:

```css
.edge {
  position: absolute;
  z-index: 3;
  transform: translate(-50%, -50%);
  background: var(--paper);
  color: var(--ink);
  padding: 3px 8px;
  border-radius: 999px;
  white-space: nowrap;
}
```

Put the script after the markup. This example connects two horizontally separated nodes with an open vertical gutter. Use the SVG's own rectangle as the origin so page margins and scrolling cancel out.

```js
window.__DIAGRAM_READY = false;
window.addEventListener("load", async () => {
  await document.fonts.ready;
  const svg = document.querySelector("svg.connectors");
  const box = svg.getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  function port(id, u, v) {
    const b = document.getElementById(id).getBoundingClientRect();
    return [b.left - box.left + u * b.width, b.top - box.top + v * b.height];
  }
  function wire([x1, y1], [x2, y2], label, ink, ground) {
    const mx = (x1 + x2) / 2,
      sx = Math.sign(x2 - x1) || 1,
      sy = Math.sign(y2 - y1);
    const r = Math.min(12, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2);
    const d = sy
      ? `M${x1},${y1} H${mx - sx * r} Q${mx},${y1} ${mx},${y1 + sy * r}
      V${y2 - sy * r} Q${mx},${y2} ${mx + sx * r},${y2} H${x2}`
      : `M${x1},${y1} H${x2}`;
    for (const [stroke, width] of [
      [ground, 7],
      [ink, 2],
    ]) {
      const p = document.createElementNS(svg.namespaceURI, "path");
      for (const [key, value] of Object.entries({ d, fill: "none", stroke, "stroke-width": width }))
        p.setAttribute(key, value);
      if (width === 2) p.setAttribute("marker-end", "url(#arrow)");
      svg.append(p);
    }
    Object.assign(label.style, { left: `${mx}px`, top: `${(y1 + y2) / 2}px` });
  }
  wire(port("relay", 1, 0.5), port("queue", 0, 0.5), document.querySelector(".edge"), "var(--accent)", "var(--paper)");
  window.__DIAGRAM_READY = true;
});
```

Clamp corner radii to the available runs (normally 10–12px). For a smooth fan-out replace the elbow path with `M x1,y1 C mx,y1 mx,y2 x2,y2`. Paint the background halo immediately before each foreground stroke so a crossing reads as a gap, not a junction. Match the actual surface under the crossing. Keep each route's stroke and arrowhead fill on the same CSS variable or color so the marker never disagrees with its line; the starter's `#arrow` marker uses `fill="var(--accent)"`. Keep the pill clear of turns, tips and unrelated wires. When the canvas can resize, clear generated paths and remeasure on resize.

## Diagnose the rendered image

The renderer checks `.node` and `.edge` bounds, node overlaps and label-to-node collisions. Inspect label pairs and trace every route yourself on the PNG. Check `<stem>-review/preview.png` and the native crops before removing the review directory.

| Symptom                             | Repair                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------ |
| Wall of identical boxes             | Expand the decision or data transformation; compress the rest into rows. |
| Rainbow pastels                     | Return groups to neutral; give each remaining color one meaning.         |
| Blurred async boundary              | Separate acceptance from delivery and label the handoff.                 |
| Serpentine right-to-left second row | Restart at the left with numbered phases or switch to a vertical spine.  |
| Cramped labels                      | Widen the lane, move detail into the owning node or stack phases.        |
| Floating badges                     | Attach status to its subject or anchor the condition to its branch.      |
