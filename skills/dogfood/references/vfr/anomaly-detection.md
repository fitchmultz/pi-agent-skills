# Anomaly Detection

Use this reference when tuning `analyze-video.py` thresholds or building stream watchers. It distinguishes what the bundled analyzer implements from background guidance that remains manual.

## Implemented core detectors

### Blank frame

Implemented in `analyze-video.py`. A sampled frame is suspicious if it is nearly all white or black:

```text
grayscale stddev < 3
and mean > 245  -> white blank
or  mean < 10   -> black blank
```

Raise severity if it occurs after initial load, after a click, during streaming, or between two normal frames. Leading blank samples are suppressed only during a 1.5-second warmup grace window; an all-blank recording still reports blank anomalies (the 0.75-second dedup window still applies, so not every sample is listed), and a longer stuck blank screen is flagged.

### Major visual delta

Implemented in `analyze-video.py`. Compare sampled frame `N` with frame `N-1` after resizing to a smaller analysis width.

```text
changed_ratio = pixels where abs(gray_N - gray_prev) > 30 / total pixels
major change default threshold = 25%
```

Major deltas are hints, not bugs. They become findings when unexpected for the scenario.

### Flicker / A-B-A pattern

Implemented in `analyze-video.py` as a changed-pixel check:

```text
changed_ratio(N, N-1) > 10%   (adjacent frame differs)
two_back_ratio(N, N-2) < 2%   (frame resembles two frames ago)
```

This catches one-frame overlays, empty-state flashes, and popover jumps. The analyzer does not separately require `diff(N-1, N-2)` to be high.

### Anomaly selection and timing

- Anomalies are deduplicated within ~0.75-second windows, keeping the highest score per window.
- The top `--max-anomalies` are selected by score before being sorted chronologically, so late high-severity blank frames are not dropped.
- Frame timestamps use actual `ffprobe` PTS when available (and the achieved FPS is reported); otherwise the analyzer falls back to OpenCV frame time and handles invalid or negative WebM frame counts by using decoded frames and elapsed time.
- Nearest action matching incorporates a sync row’s `video_t` offset and ignores `sync` rows themselves.

## Guidance not implemented as mechanical detectors

### Freeze / no-op after action

Not implemented in `analyze-video.py`; it only attaches the nearest action marker to a visual anomaly. Investigating a suspected dead button requires action markers plus console, network, accessibility/DOM, or trace evidence:

```text
visual delta < 1%
no DOM/a11y change
no network request
no console event
for > 800 ms
```

### Layout jump

Not implemented as a visual detector in `analyze-video.py`. The browser observer accumulates standard CLS session windows (1s gap, 5s maximum window) from `layout-shift` entries, and Long Animation Frame attribution can identify the source. Visual fallback remains manual:

- large changed region mostly vertical/horizontal movement
- text blocks remain visually similar but move by many pixels
- repeated movement after content append

## Contact sheets

- `analyze-video.py` contact sheets burn `HH:MM:SS.mmm` timestamps into each tile.
- `vfr.py contact-sheet` emits untimestamped 2 FPS 4x4 ffmpeg tiles. Tile order is chronological; use action markers, tile order, or analyzer sheets when exact timestamps matter.
- Use 1 fps for overview, 2 fps for moderate interaction, and 6-15 fps for suspicious windows.

## High-value transient issues

Look for:

- white/black/blank flashes
- loading spinners that cover usable controls
- stale content flash before fresh content
- optimistic UI rollback flicker
- modal/popover wrong position for one frame
- layout jump after images/fonts/content load
- scroll jumps while content streams
- focus moving away from active input
- text cursor jumping while typing
- disabled controls that still react
- error toasts that disappear too fast to read

## False positives to dismiss

- deliberate route/page transitions
- skeleton loaders on initial load
- expected sidebar/panel animation inside the animated region
- theme switches requested by the user
- video compression artifacts in low-quality recordings
- cursor blink in a text input
- streaming text append in the expected output region

Use project masks for dynamic regions when repeat runs produce too many false positives.

## Useful local commands

Substitute literal absolute paths for `$VIDEO` and `$RUN` in each tool call, or set `VIDEO` and `RUN` in the same shell invocation as the command. Shell variables do not persist between calls.

Extract overview frames:

```bash
ffmpeg -hide_banner -y -i "$VIDEO" -vf "fps=1,scale=1280:-1" "$RUN/frames/frame_%06d.jpg"
```

Scene keyframes:

```bash
ffmpeg -hide_banner -y -i "$VIDEO" \
  -vf "select='gt(scene,0.12)',scale=1280:-1" \
  -fps_mode vfr "$RUN/keyframes/scene_%05d.jpg"
```

Suspicious-window frames:

```bash
ffmpeg -hide_banner -y -ss 00:00:18 -to 00:00:22 -i "$VIDEO" \
  -vf "fps=12,scale=1280:-1" "$RUN/frames/suspect_%06d.jpg"
```

OCR a candidate frame (anomaly keyframes use `<ms>ms` in the filename; create the output directory first):

```bash
mkdir -p "$RUN/ocr"
tesseract "$RUN/keyframes/VIS-001.<ms>ms.during.jpg" stdout > "$RUN/ocr/VIS-001.txt"
```
