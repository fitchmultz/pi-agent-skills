# Evidence Bundle

Use this reference after capture to decide what the agent must inspect and cite. Reports written with [templates/dogfood-report-template.md](../../templates/dogfood-report-template.md) use the fields below.

## Minimal bundle

Use the evidence location selected under the main skill's rules: the requested path, an ignored project run, or a unique directory outside the checkout when tracked-file edits are not permitted.

```text
<absolute-run>/
  meta.txt
  actions.ndjson
  video.webm
  frames/render-check.png
  frames/final.png
  reports/contact_ffmpeg_*.jpg
  reports/validation.json
  reports/validation.md
```

Terminal/TUI runs also keep `terminal.json`, `ttyd.pid`, and `logs/ttyd.log` for cleanup metadata.

Optional deep analysis adds:

```text
  anomalies.ndjson
  reports/manifest.json
  reports/review.md
  reports/contact_*.jpg
  keyframes/<finding>.<ms>ms.before|during|after.jpg
  diffs/<finding>.<ms>ms.diff.jpg
```

Correlated signals are optional, not default requirements:

```text
  logs/console*.json
  logs/errors*.txt
  network/network.har
  logs/terminal-state*.json
```

`logs/terminal-state*.json` snapshots come from `terminal-capture.js`; validation rejects any snapshot with `ok: false` (including `stale: true` from a ttyd reconnect overlay). Console, page-error, HAR, trace, profile, and terminal-buffer files support findings but do not replace inspected screenshots or video.

## Timeline

Use action order as the baseline. Add a sync marker near recording start when precise timing matters:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py sync <absolute-run> \
  --target recording-start --video-t 0 \
  --url <target-url> --viewport 1440x1000
```

```json
{ "kind": "sync", "wall": 1770000000000, "video_t": 0, "url": "https://app-under-test.local/" }
```

`wall` is epoch milliseconds. `video_t` is seconds since recording start and offsets action timestamps; sync rows are anchors and are excluded from nearest-action matches. Browser `performance.now()` is optional. Exact synchronization is useful but not worth losing the visual evidence.

For optional browser telemetry, `python3 <dogfood-skill-dir>/scripts/vfr.py observer-js` prints the default-safe observer for `eval --stdin`. Its `__QA_EVENT__` console lines are captured in `logs/console*.json`; URL query strings are stripped by default, and `window.__QA_OBSERVER_STOP__()` removes the observer.

## Agent review order

1. Read structural validation output (`reports/validation.md`). Fix fatal missing video, screenshot, contact-sheet, or invalid `terminal-state` artifacts.
2. Open `frames/render-check.png` with `read` or the host's image-capable equivalent.
3. Open `frames/final.png` with `read` or the host's image-capable equivalent.
4. Open every contact sheet in chronological order with `read` or the host's image-capable equivalent; solid pink tail cells are unused helper padding. `vfr.py contact-sheet` sheets are untimestamped 2 FPS tiles; analyzer sheets burn in `HH:MM:SS.mmm` timestamps.
5. When deep analysis exists, read `reports/review.md`, then open every top anomaly’s before/during/after frames with `read` or the host's image-capable equivalent.
6. Check optional console, page-error (`logs/errors*.txt`), network (`network/network.har`), and performance signals only around suspicious transitions.
7. Reproduce plausible issues in a shorter focused recording.

A validation pass means the bundle can be reviewed. It does not prove visual inspection happened. The report must name the exact images the agent opened.

Do not ask the user to inspect evidence. If the image-capable tool cannot open an artifact, report that limitation and lower confidence.

## What to look for

- blank, black, or white intermediate frames
- A-B-A flicker
- layout or scroll jumps unrelated to the recorded action
- clipped, overlapped, or unreadable transient content
- input, focus, or cursor loss
- stale loading indicators or missing progress
- terminal duplicate regions or redraw residue
- reconnect overlays (`Press ⏎ to Reconnect`) and stale terminal buffers
- errors that appear only between stable screenshots

Expected scrolling, navigation, resizing, animation, and theme changes are not findings unless they cause visible loss, unreadability, or broken interaction.

## Confidence

**High motion confidence** requires a verified completed video, screenshot anchors, action markers, contact sheets covering the run, and agent inspection of those images.

**Medium** means video exists but evidence is incomplete, poorly synchronized, too long, or only partly inspected.

**Low** means only steady-state screenshots exist or recording could not be verified.

## Finding evidence

Use the report template schema for each finding:

```markdown
### ISSUE-001 (High): Main content flashes blank after submit

| Field       | Value                                                     |
| ----------- | --------------------------------------------------------- |
| Severity    | high                                                      |
| Category    | visual                                                    |
| Target      | {page URL, app/window, or terminal command}               |
| Environment | {browser or app build/host, viewport or terminal size}    |
| Auth state  | {auth state}                                              |
| Evidence    | `<absolute-run>/keyframes/VIS-001.000012345ms.during.jpg` |
| Repro video | `<absolute-run>/video.webm`                               |

**Expected**

Existing content remains visible while processing.

**Actual**

Main content blanks briefly after submit.

**Repro Steps**

1. Open {URL, app window, or terminal session}.
2. Submit the form.
3. Observe the blank flash between `reports/contact_ffmpeg_001.jpg` tiles.

**Notes / Correlated Signals**

Contact sheet: `<absolute-run>/reports/contact_ffmpeg_001.jpg`; console: `<absolute-run>/logs/console*.json`; nearest action: `click Submit`.
```

Before sharing outside the local repo, inspect and redact private data, URLs/query strings, tokens, emails, headers, terminal output, and account identifiers.
