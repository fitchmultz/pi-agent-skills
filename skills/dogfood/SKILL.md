---
name: dogfood
description: "Exploratory QA of web apps and terminal UIs through real user flows, including visual jank. Not backend-only checks, code review, or fixes."
compatibility: "Requires separately installed agent_browser tools and an image-capable read tool. Cloudflare work uses configured cloudflare_api_docs/search/execute. Motion capture needs Python 3.9+ and FFmpeg 5.1+ on Pi's PATH; terminal capture needs ttyd and a POSIX host or WSL (vfr.py uses os.fork and os.killpg). Optional deep analysis uses uv."
---

# Dogfood

## Goal

Explore a browser-visible product like a real user, find meaningful issues, and produce evidence the agent can inspect without asking the user to be its eyes.

## Success criteria

- Requested flows and high-risk paths within scope were exercised through the UI.
- Findings are user-impactful, severity-ranked, and reproducible.
- Every finding has steps, expected vs actual behavior, environment, and evidence paths.
- The agent opened representative screenshots itself with an image-capable tool before making visual claims.
- Motion claims are backed by a verified video plus agent-inspected contact sheets or focused frames, not final screenshots alone.
- Console, page errors, failed requests, accessibility basics, responsive behavior, and important state changes were checked when relevant.
- No recording, browser session, terminal helper, or app process started by the run was left active.
- Untested areas and blockers are explicit.

## Inputs and defaults

Only the target URL/app is required. Current user instructions control scope, evidence location, and reporting over skill defaults, within system and environment policy. QA does not authorize product fixes. Discover a local URL when the user asks to start the app. Focus on user-specified flows and high-risk paths within the requested scope. Use authenticated access covered by current or standing authorization; ask only when authentication actually requires the user's presence. Preserve caller-owned sessions.

Honor requested evidence paths. Otherwise use a unique project-root `.dogfood/` run when that directory is ignored or the task permits updating `.gitignore`. If artifacts are permitted but tracked-file edits are not, use a unique directory outside the checkout and report its path. Never delete or overwrite evidence from an earlier run unless explicitly authorized.

## Tool and safety rules

- Never use `agent_browser` for Cloudflare's control plane, dashboard, documentation, APIs, or product properties. Use `cloudflare_api_docs` for documentation, `cloudflare_api_search` for endpoint discovery, and `cloudflare_api_execute` for authorized authenticated operations. Keep exploratory QA read-only; use a mutating API operation only with explicit user authorization and when broader production-control policy permits it. Discover configured MCP tools before declaring them unavailable. If they remain unavailable, or the request needs dashboard-only visual QA, report the Cloudflare work as unavailable instead of falling back to a browser.
- This guard does not apply when the target is customer code merely hosted by Cloudflare, including a customer app on its own domain or a `*.pages.dev` or `*.workers.dev` preview. Use the normal browser workflow directly against that app. Treat any flow that requires completing a Cloudflare Access, managed or bot challenge, or Turnstile interaction as a Cloudflare product property regardless of its domain. If the app redirects to one, stop and report that path as unavailable unless a caller-owned authenticated session opens directly to the app. An embedded Turnstile widget does not by itself block QA of the surrounding customer app, but do not interact with it; if it blocks the requested flow, report that path as unavailable unless a caller-owned authenticated session opens directly to the customer app after the challenge.
- Use the separately installed `agent_browser` tool for permitted browser actions. Host `toolExposure` may defer `agent_browser`: if `agent_browser` is not active, load it with `tool_search` (and use the schema exposed on the next model request) or call it from `codemode` before reporting it unavailable. Searching does not install a browser extension or grant access; `agent_browser` remains extension-provided on official Pi and forks. If `agent_browser` remains unavailable after checking, report that prerequisite; never shell out to `agent-browser` as a substitute.
- Use `open` → `snapshot -i` → visible refs or semantic actions → fresh snapshot after navigation, scrolling, or rerender.
- Use absolute paths at the evidence location selected above.
- Check command success and the file at the requested absolute path. For screenshots, compare `screenshotPath` (or `details.screenshotPaths` when available) with the requested path and open the file with `read`.
- The agent is the visual reviewer. Open generated screenshots, contact sheets, and anomaly frames with `read`; do not ask the user to interpret them.
- Do not use target source code as evidence for a browser finding.
- Do not cross irreversible purchase, order, delete, post, or submit boundaries without applicable explicit permission. Honor existing standing authorization and explicit holds; a skill supplies neither new permission nor an exception.

## Session ownership

Use a fresh managed browser session for a capture run unless the user supplied an authenticated session that must be reused. Pass `sessionMode: "fresh"` on **every** call in a fresh session, including `record stop` and `close`; omitting it routes to the default browser. Only close sessions created by this run. If reusing a caller-owned session, stop the recording and leave the session open.

For each recording you start, attempt `record stop` exactly once before cleanup. Even if stop fails, close the run-owned browser and leave caller-owned sessions open. A failed stop rules out using the video as evidence; preserve screenshots and report the failure. Never start again while recording or use `record restart` as recovery. A recording dependency warning blocks capture.

## Workflow

1. **Initialize**
   - Resolve the project root with `git rev-parse --show-toplevel` when available.
   - Use a new run directory at the selected evidence location. Record target, viewport, browser/session, auth state, and scope.
   - Start the app only with its normal command and a cleanup-safe process handle.

2. **Orient**
   - Open the target, capture an initial screenshot, and inspect it.
   - Identify primary journeys, risky forms/actions, loading/error/empty states, settings/account areas, and responsive breakpoints.
   - Read `references/issue-taxonomy.md` only when severity calibration is unclear.

3. **Explore**
   - Exercise meaningful flows end to end before peripheral polish.
   - Before clicking, check what looks clickable and predict where its label, icon, and placement will take you. Compare that prediction with what actually happens.
   - Check controls, forms, navigation, persistence, auth boundaries, keyboard/focus basics, responsive layout, and state transitions.
   - For slow actions, compare two delays from the same input: time to the first visible acknowledgement and time to a usable result. A spinner acknowledges a click; it does not mean the next step works.
   - If a background refresh fails, check whether it wipes out still-usable content.
   - Check console, page errors, and failed requests after suspicious actions.

4. **Capture findings immediately**
   - Retry a possible issue once when safe.
   - One inspected screenshot is enough for a static issue. Reuse existing screenshots and motion evidence only when the build, session state, viewport, and tested flow still match; do not rerun unaffected flows merely to refresh timestamps.
   - Use Visual Flight Recorder mode for flicker, streaming, animation, loading, redraw, or other transient behavior.

5. **Report and clean up**
   - If writing a report file, use the user's requested path without relocating it under the screenshot/video run directory.
   - Reconcile finding counts, coverage, blockers, and untested areas.
   - Name the exact visual artifacts the agent opened.
   - Close the run-owned session after the stop attempt. Stop app and terminal processes started by the run.

## Visual Flight Recorder mode

Use VFR when the user asks about jank, flicker, streaming, animation, loading, first paint, terminal/TUI redraw, or when a static screenshot cannot prove the behavior.

Before recording, read [references/vfr/workflow.md](references/vfr/workflow.md) and follow its mandatory lifecycle: pass `vfr.py doctor` preflight before `record start`, record one focused flow to an absolute path, attempt stop once, verify the video on disk if stop succeeded, and close any run-owned browser even on failure. For a verified recording, generate contact sheets and inspect every sheet plus `render-check.png` and `final.png` with `read` (running `analyze-video.py` only for suspected transient defects or explicit requests).

Read `references/vfr/terminal-tui.md` before terminal/TUI capture. The same verification and self-inspection contract applies.

If ffmpeg is unavailable, do not start recording. Install or update it when current or standing environment policy permits, then rerun preflight and continue recording only after it passes. If installation is prohibited or unavailable, continue with inspected screenshots only and state that motion confidence is low; do not imply that steady-state evidence proves flicker or streaming quality.

## Report format

When writing a report file, put full detail (target, scope, environment, coverage, repro steps, expected vs actual, exact evidence paths, untested areas, and separate steady-state vs motion confidence, using `templates/dogfood-report-template.md` for larger passes and colons instead of em/en dashes) in the report file and keep the chat reply to a terse 3–6 bullet summary of findings, blockers/untested areas, and the report path—never dump the full template into chat. In chat-only runs with no report file, still keep chat concise while including compact per-finding repro steps, expected vs actual behavior, exact evidence paths, untested areas, and steady-state vs motion confidence so every finding stays reproducible.

## Stop rules

Stop when the requested QA scope is covered, each finding is reproducible, visual claims are backed by artifacts the agent actually opened, and blockers/untested areas are explicit. Continue for remaining requested coverage or evidence needed to substantiate a finding.
