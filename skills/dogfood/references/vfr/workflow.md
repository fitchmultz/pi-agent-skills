---
name: dogfood-vfr-workflow
description: Recording, verification, and inspection with a recording-capable browser tool.
---

# Dogfood Visual Flight Recorder Workflow

Use this reference for flicker, streaming, animation, loading, first-paint, resize, and other motion defects. The agent must inspect derived images itself. The user is not the review surface.

Do not start this workflow for the Cloudflare targets guarded by the main dogfood skill. That guard routes them to the configured Cloudflare tools, reports unavailable operations truthfully, and still permits direct capture of customer apps merely hosted by Cloudflare.

## Non-negotiable contract

1. Preflight ffmpeg before starting any recording.
2. Use a browser tool supporting video recording and file/stdin capture, one focused flow, one absolute output path, and a run-owned managed session unless the user supplied a caller-owned authenticated session to reuse.
3. Treat `record start` as pending. Treat any recording dependency warning as a blocker.
4. Attempt `record stop` exactly once for each recording you start. Only accept the video after a successful stop and file verification.
5. Close the run-owned browser after the attempt, even on failure. Leave caller-owned sessions open.
6. For a verified recording, generate contact sheets and open them with `read` or the host's image-capable equivalent.

Do not add HAR, observer telemetry, trace, profiler, or live stream capture unless the suspected defect needs that signal.

## 1. Prepare a unique run

Resolve relative helper paths against the directory containing the dogfood `SKILL.md`. Do not invent `VFR_ROOT` or ask the user where the skill is installed.

Select the evidence location under the main skill's rules, then run:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py doctor --run-dir <absolute-run>
python3 <dogfood-skill-dir>/scripts/vfr.py init \
  <absolute-run> \
  --target-url <target-url> \
  --viewport 1440x1000
```

`doctor` exits nonzero when ffmpeg is unavailable or lacks `-fps_mode` support (FFmpeg 5.1+). Do not call `record start` until preflight passes. Install or update ffmpeg when current or standing environment policy permits, then rerun `doctor`; do not ask again for a covered install. If installation is prohibited or unavailable, use the inspected-screenshot fallback in the main dogfood skill ([SKILL.md](../../SKILL.md)) and report low motion confidence rather than hoping `record stop` will work later.

`init` prints the absolute run path. Pi shell state does not persist between `bash` calls, so copy that literal absolute path into every later command and browser artifact path. Do not rely on `$RUN` surviving another tool call.

Use the app’s normal startup command with a PID or other deterministic cleanup handle. Keep the capture focused: 10–30 seconds and one user journey by default. Split longer scenarios into separately named recordings.

## 2. Orient before recording

These examples use `agent_browser` with a run-owned browser. For equivalent tools, follow the live schema and preserve the same session throughout. For `agent_browser`, repeat `sessionMode: "fresh"` on every call, including interactions and cleanup. For a caller-owned session, use its routing throughout and skip `close`.

```json
{ "sessionMode": "fresh", "args": ["open", "<target-url>"] }
{ "sessionMode": "fresh", "args": ["set", "viewport", "1440", "1000"] }
{ "sessionMode": "fresh", "args": ["snapshot", "-i"] }
{ "sessionMode": "fresh", "args": ["screenshot", "<absolute-run>/frames/render-check.png"] }
```

Open `frames/render-check.png` with `read` or the host's image-capable equivalent. Fix the test setup before continuing if the page is blank, clipped, incorrectly sized, unauthenticated, or on the wrong tab.

For first-paint work, begin on `about:blank`, start recording, set the viewport again, then navigate to the target. For ordinary interaction work, orient on the target first so setup noise is not part of the evidence.

## 3. Start one recording

```json
{ "sessionMode": "fresh", "args": ["record", "start", "<absolute-run>/video.webm"] }
```

Check that start succeeded and that any reported path matches the requested path. The video need not exist until stop. If a recording dependency warning appears despite preflight, skip the flow, stop any recording you started, close only the run-owned browser, and report motion capture as blocked.

Add a marker immediately before the important action:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py action \
  <absolute-run> click "<control>" --note "<expected transition>"
```

Use native snapshots, refs, semantic actions, or `batch` for the flow. Use human-visible cadence when testing typing or streaming. Take screenshots at meaningful states, not every step.

Do not call another `record start` while active. Do not use `record restart` to recover a failed stop; use a separate run for another segment.

## 4. Stop and prove the file

Capture the final visible state before stopping:

```json
{ "sessionMode": "fresh", "args": ["screenshot", "<absolute-run>/frames/final.png"] }
{ "sessionMode": "fresh", "args": ["record", "stop"] }
```

Require a successful stop and a nonempty file at the exact path passed to start. When available, use `ffprobe` to confirm a readable video stream with at least one decoded frame:

```bash
test -s "<absolute-run>/video.webm" && ffprobe -v error -select_streams v:0 -count_frames \
  -show_entries stream=nb_read_frames -of csv=p=0 "<absolute-run>/video.webm"
```

Expect a positive frame count, not empty output or `N/A`. Without `ffprobe`, check the file size and use the ffmpeg contact sheets below to confirm decoding. A failed stop, missing file, or unreadable video blocks motion claims; preserve screenshots and clean up.

## 5. Close the capture surface

After the stop attempt, close the run-owned browser before any post-processing:

```json
{ "sessionMode": "fresh", "args": ["close"] }
```

If the run reused a caller-owned authenticated session, leave it open instead.

Do this even when contact-sheet generation or analysis may fail. Stop the app process started by the run when browser interaction is finished. For terminal capture, also run `vfr.py terminal-stop` before post-processing.

## 6. Turn video into images

The default review helper needs only ffmpeg, which recording already requires:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py contact-sheet <absolute-run>
python3 <dogfood-skill-dir>/scripts/vfr.py validate <absolute-run>
```

`contact-sheet` samples at 2 FPS and emits one or more `reports/contact_ffmpeg_*.jpg` files. Open these with `read` or the host's image-capable equivalent, in order:

1. `frames/render-check.png`
2. `frames/final.png`
3. every `reports/contact_ffmpeg_*.jpg`

Inspect the whole sheet, not only the first tile. Solid pink cells at the end of the last sheet are unused helper padding, not video frames. Look for blank frames, A-B-A flicker, layout jumps, clipped or unreadable intermediate states, lost focus/input, broken loading states, and visual changes that do not match the recorded action.

The ffmpeg sheets are untimestamped 2 FPS tiles in chronological order. Use tile order and action markers, or the timestamped analyzer sheets below, when exact timing matters.

Do not ask the user to inspect the images. If no available image tool can render them, report that tooling blocker and lower motion confidence.

### Deep anomaly analysis

Use the heavier analyzer only when contact sheets look suspicious, the user explicitly asks for exhaustive transient analysis, or the defect may be shorter than the default sampling interval:

```bash
uv run <dogfood-skill-dir>/scripts/analyze-video.py \
  --video <absolute-run>/video.webm \
  --out-dir <absolute-run> \
  --sample-fps 6 \
  --contact-fps 2 \
  --max-anomalies 20
```

Read `reports/review.md`, then open all analyzer contact sheets and the before/during/after images for every top anomaly with `read` or the host's image-capable equivalent. Treat mechanical scores as triage hints, not findings. Expected route changes, scrolls, viewport changes, and theme switches are not defects unless frames show blanking, flicker, layout loss, lost input, or unreadable state.

Extract individual timestamps with ffmpeg only after a sheet or anomaly points to a narrow window. Do not create dozens of arbitrary frames before reviewing the generated sheets.

See [anomaly-detection.md](anomaly-detection.md) for implemented detector thresholds and limitations.

## 7. Optional correlated signals

Add only what the suspected defect needs:

- Console/page errors: after a suspicious transition or at the end; capture in `logs/console*.json` and page errors in `logs/errors*.txt`.
- Network requests or HAR: request failures, loading hangs, or response-driven flicker; save `network/network.har`.
- Browser observer: for focused performance correlation where ordinary browser diagnostics are insufficient, run `python3 <dogfood-skill-dir>/scripts/vfr.py observer-js` and pass the output to `agent_browser` `eval --stdin` or its host equivalent. Its `__QA_EVENT__` console lines land in `logs/console*.json`; call `window.__QA_OBSERVER_STOP__()` to remove it. The observer strips URL query strings by default.
- Sync marker: run `python3 <dogfood-skill-dir>/scripts/vfr.py sync <absolute-run> --target recording-start --video-t <seconds>` near recording start (optionally with `--url`, `--viewport`, and `--performance-now`). Sync rows record `kind: "sync"`, epoch `wall`, and `video_t` so action timestamps align with video; the analyzer excludes sync rows from nearest-action matches.
- Trace or profiler: short performance repro, never both at once.
- Stream: only when a dedicated local watcher consumes it.

Missing optional signals do not invalidate a verified video and inspected visual evidence. Correlated errors can still raise finding severity.

## Failure recovery

| Signal                                       | Action                                                                                                                                                                                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor` reports missing ffmpeg              | Do not start recording. Install or update ffmpeg under current or standing environment policy, then rerun `doctor` and continue only after it passes. If installation is prohibited or unavailable, use inspected screenshots and report low motion confidence. |
| Start reports the wrong path                 | Stop immediately; do not continue or restart over another run’s artifact.                                                                                                                                                                                       |
| Start says recording already active          | Never stop a pre-existing or caller-owned recording. Stop and verify only a recording this run started; otherwise use a separate run for your flow.                                                                                                             |
| Stop fails                                   | Do not retry or restart. Preserve screenshots, report the failure, and make no motion claims. Close only the run-owned browser.                                                                                                                                 |
| Page becomes `about:blank` or wrong tab      | Use `tab list`, select the intended tab, then `snapshot -i`; do not reuse old refs.                                                                                                                                                                             |
| Recording is long or sheets are overwhelming | Redo one 10–30 second focused flow.                                                                                                                                                                                                                             |
| Contact-sheet or analyzer command fails      | The browser should already be closed. Keep the verified video/screenshots, report the post-processing blocker, and do not claim motion confidence.                                                                                                              |
| Contact sheet is inconclusive                | Run deep anomaly analysis or extract only the suspected timestamp window.                                                                                                                                                                                       |

## Evidence claim

High motion confidence requires all of the following:

- verified completed video
- render-check and final screenshots
- action marker identifying the tested transition
- contact sheets covering the run
- exact image paths opened by the agent and named in the report

A structural validator pass means the bundle is reviewable. It does not prove anyone inspected the images.

Use [evidence-bundle.md](evidence-bundle.md) for the bundle contents, review order, and finding evidence schema.
