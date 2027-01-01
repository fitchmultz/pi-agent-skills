# Terminal and TUI VFR

Use this reference for cursor jumps, redraw flicker, streaming output, focus/input loss, broken colors, unreadable layouts, spinners, and full-screen TUI transitions.

## Contract

The terminal path requires `ttyd` on PATH and a browser tool supporting video recording and file/stdin capture. The examples use `agent_browser`; adapt them to the live tool schema. The helper wraps the target command in localhost-only ttyd, then uses the same browser lifecycle as ordinary VFR:

```text
terminal-start -> render-check -> record -> interact -> record stop -> close run-owned browser -> terminal-stop -> contact sheets -> agent image review
```

Read `workflow.md` first. Its ffmpeg preflight, absolute paths, artifact verification, self-inspection, session ownership, and stop-before-close rules all apply here.

## 1. Start the terminal helper

Resolve helper paths against the dogfood skill directory, then run:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py doctor --run-dir <absolute-run>
python3 <dogfood-skill-dir>/scripts/vfr.py init \
  <absolute-run> \
  --viewport 1600x1000
python3 <dogfood-skill-dir>/scripts/vfr.py terminal-start \
  <absolute-run> --cwd <project> -- <command-under-test>
```

`terminal-start` prints a localhost URL and PID. It binds ttyd to `127.0.0.1`, enables input, sets stable terminal colors/font/scrollback, and records cleanup metadata. Use the printed literal URL and absolute run path; shell variables do not persist across Pi tool calls.

If you interrupt startup with Ctrl+C or SIGTERM, the helper cleans up its ttyd process group. After a successful start, use `terminal-stop` for cleanup.

Do not hand-build ttyd commands unless debugging the helper. Do not expose ttyd beyond localhost.

## 2. Verify rendering before the real flow

```json
{ "sessionMode": "fresh", "args": ["open", "<printed-url>"] }
{ "sessionMode": "fresh", "args": ["set", "viewport", "1600", "1000"] }
{ "sessionMode": "fresh", "args": ["screenshot", "<absolute-run>/frames/render-check.png"] }
```

Open `render-check.png` with `read` or the host's image-capable equivalent immediately. Close the run-owned browser and then stop ttyd if it shows duplicated panes, crushed spacing, missing colors, a reconnect screen (`Press ⏎ to Reconnect`), an empty terminal after unexpected command exit, or unreadable layout:

```json
{ "sessionMode": "fresh", "args": ["close"] }
```

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py terminal-stop <absolute-run>
```

Fix setup before attempting a long capture.

## 3. Record and interact

```json
{ "sessionMode": "fresh", "args": ["record", "start", "<absolute-run>/video.webm"] }
```

Check start as described in `workflow.md`. With `agent_browser`, keep `sessionMode: "fresh"` on every call so input and recording stay in the same browser.

Use the current `Terminal input` textbox ref from `snapshot -i` in place of `@e1`. For human-paced typing:

```json
{ "sessionMode": "fresh", "args": ["snapshot", "-i"] }
{ "sessionMode": "fresh", "args": ["type", "@e1", "--delay", "20", "--", "<test input>"] }
{ "sessionMode": "fresh", "args": ["press", "Enter"] }
```

Add action markers before important input, interrupts, resizes, or mode changes. Avoid huge instant paste when the point is typing, cursor, or redraw behavior.

## 4. Capture terminal state

Screenshots are the source of truth for appearance. The xterm.js text buffer is optional correlated evidence and can contain secrets, prompts, paths, or account data.

Print the capture script:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py terminal-capture-js
```

Pass that output through `agent_browser`'s `eval --stdin` or its host equivalent and save the result:

```json
{
  "sessionMode": "fresh",
  "args": ["eval", "--stdin"],
  "stdin": "<terminal-capture-js output>",
  "outputPath": "<absolute-run>/logs/terminal-state.final.json"
}
```

The capture returns `cursor.y` viewport-relative (`absoluteY - viewportStart`) with a `visible` flag alongside `absoluteY`. If ttyd shows `Press ⏎ to Reconnect`, the overlay is detected and the capture returns `ok: false, stale: true` instead of returning a stale buffer.

## 5. Stop, analyze, and inspect

Capture the final state while still visible, then stop recording before stopping ttyd:

```json
{ "sessionMode": "fresh", "args": ["screenshot", "<absolute-run>/frames/final.png"] }
{ "sessionMode": "fresh", "args": ["record", "stop"] }
```

Attempt stop once and check the video file only on success, as in `workflow.md`. Even on failure, close the run-owned browser and stop ttyd; leave a caller-owned authenticated session open:

```json
{ "sessionMode": "fresh", "args": ["close"] }
```

Always stop ttyd. Only run the contact-sheet and validation commands if recording succeeded:

```bash
python3 <dogfood-skill-dir>/scripts/vfr.py terminal-stop <absolute-run>
python3 <dogfood-skill-dir>/scripts/vfr.py contact-sheet <absolute-run>
python3 <dogfood-skill-dir>/scripts/vfr.py validate <absolute-run>
```

Open, in order, with `read` or the host's image-capable equivalent:

1. `frames/render-check.png`
2. `frames/final.png`
3. every `reports/contact_ffmpeg_*.jpg`
4. focused anomaly frames when deep analysis was needed

Check cursor stability, duplicate/redrawn regions, intermediate readability, wrapping, colors, spinner behavior, focus/input retention, and whether the final state was visible long enough for a human.

## Gotchas

- Do not wrap Pi or rich TUIs in `script(1)`; a real capture produced duplicated/broken-looking sections.
- If the command exits before the final screenshot, ttyd may show a blank page. Review the video sheets before calling that a product defect.
- Cursor blink, intentional spinners, and full-screen redraws can look anomalous in frame diffs.
- Browser viewport and font size determine terminal dimensions; retain both in run metadata.
- A fresh browser session can idle-timeout after about 5 minutes and disconnect from ttyd, showing `Press ⏎ to Reconnect`. Treat that overlay as stale capture: reconnect or reopen in a fresh run-owned browser and restart capture. `vfr.py validate` rejects `ok: false` terminal-state snapshots.
- Always run `terminal-stop`, including browser or recording failure paths.
- Redact screenshots, video frames, terminal-state JSON, and logs before sharing outside the local repo.
