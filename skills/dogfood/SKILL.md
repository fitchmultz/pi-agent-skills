---
name: dogfood
description: "Hands-on exploratory QA of running web apps, native macOS apps and terminal UIs for bugs and visual jank, or independent verification of a changed user journey on the running product. Not code, design, or existing-evidence review (manual ux-review), routine tests or fixes."
compatibility: "Requires a browser or device tool (agent_browser, macuse on macOS, or a host equivalent) and image inspection. Cloudflare work uses configured cloudflare_api_docs/search/execute. VFR needs a browser tool supporting video recording and file/stdin capture (such as agent_browser), Python 3.9+, and FFmpeg 5.1+ on PATH; terminal capture needs ttyd and a POSIX host or WSL (vfr.py uses os.killpg). Optional deep analysis uses uv."
---

# Dogfood

## Goal

Explore a user-facing product (web app, terminal UI, or native macOS desktop app) like a real user, find meaningful issues, and produce evidence the agent can inspect without asking the user to be its eyes.

This skill is hands-on QA against a running product. For a read-only review of code, designs, plans, or existing evidence, perform that review directly without making the user repeat themselves, or note explicit `ux-review` invocation (`/skill:ux-review` on coding-agent hosts, `@ux-review` on Roam, or `expandBundledSkill("ux-review", ...).text` on Durable) when they want that workflow.

## Success criteria

- Requested flows and high-risk paths within scope were exercised through the UI.
- Findings are user-impactful, severity-ranked, and reproducible.
- Every finding has steps, expected vs actual behavior, environment, and evidence paths.
- The agent opened representative screenshots itself with `read` or the host's image-capable equivalent before making visual claims.
- Motion claims are backed by a verified video plus agent-inspected contact sheets or focused frames, not final screenshots alone (report motion-only jank or flicker as unverified when continuous video capture is unavailable).
- Console, page errors, failed requests, accessibility basics, responsive behavior, and important state changes were checked when relevant.
- No recording, browser session, terminal helper, or app process started by the run was left active.
- Untested areas and blockers are explicit.

## Inputs and defaults

Only the target URL/app is required. Current user instructions control scope, evidence location, and reporting over skill defaults, within system and environment policy. QA does not authorize product fixes. Discover a local URL when the user asks to start the app. Focus on user-specified flows and high-risk paths within the requested scope. Use authenticated access covered by current or standing authorization; ask only when authentication actually requires the user's presence. Preserve caller-owned sessions.

Honor requested evidence paths. Otherwise use a unique project-root `.dogfood/` run when that directory is ignored or the task permits updating `.gitignore`. If artifacts are permitted but tracked-file edits are not, use a unique directory outside the checkout and report its path. Never delete or overwrite evidence from an earlier run unless explicitly authorized.

Resolve `<dogfood-skill-dir>` from the host's path to this `SKILL.md`. If the host stores skills outside the workspace filesystem, materialize this skill with its helpers and assets first, use the returned on-disk directory, and rematerialize after a workspace restart. When `/tmp` is ephemeral, keep evidence in persistent workspace storage. On Roam, identify the execution machine alongside remote artifact paths.

## Independent journey checks

When verifying a consequential change you built or supervised, use a fresh perspective for any user outcome still unproven. If a fresh read-only delegation tool is available (for example, `delegate` from `pi-subagents` or a host's subagent tool), assign that check from the main session instead of running it twice. For `delegate`, set `context: "fresh"` and `readOnly: true`. Continue other work while it runs. For direct QA, routine changes, child sessions or hosts without delegation, run the workflow below yourself. Reuse valid evidence for paths already covered.

Tell the child to read this `SKILL.md` by its absolute path. Give it the user's request and latest corrections, the running URL or installed app and build, starting state, permissions, limits and observable end result. Leave out implementation details, the builder's verdict and suggested steps. Keep caller-owned sessions and work intact; a fresh conversation does not isolate a shared browser or desktop. The main session owns any requested report and follow-through.

## Tool routing

Check active tools and the host's discovery mechanisms first, including configured MCP tools. `agent_browser` and `macuse` are separate extensions, not bundled with bare Durable or Roam. If deferred, load tools with `tool_search` or call them through `codemode` where provided. Roam exposes plugin tools through `codemode` without model-facing `tool_search`. Discovery does not install a tool or grant access. For image inspection, use `read` or the host's image-capable equivalent.

- **Default (`agent_browser` across Linux, macOS, and Windows):** Use `agent_browser` as the primary tool for web app QA, localhost dev servers, responsive viewport testing, console/network/error inspection, and Visual Flight Recorder (VFR) video or terminal/TUI capture.
- **macOS (`macuse`):** Use `macuse` for native `.app` windows. For signed-in web apps, switch to `macuse` when `agent_browser` hits an SSO, Okta, Google, or passkey prompt and you need neither VFR video nor synthetic viewport emulation. Follow the `macuse` skill and live tool schema for tab pinning, authorized sign-in and passkeys, app launches, AX, OCR, screenshots, and when to use background actions or brief native focus.
- **Host equivalents:** For permitted QA, use the available surface (for example, standalone `pi-durable`'s `browser`, `mcp`, or `local_device`) according to its live schema. Report missing capabilities precisely: no browser, no `record` for video, or no `stdin` or `outputPath` for scripted captures. Continue supported checks, but do not claim VFR coverage without the verified recording and inspection below. Never shell out to `agent-browser` or launch raw GUI binaries in `bash` as a substitute.

## Tool and safety rules

- Never use a browser or device tool (including `agent_browser` and `macuse`) for Cloudflare's control plane, dashboard, documentation, APIs, or product properties. Use `cloudflare_api_docs` for documentation, `cloudflare_api_search` for endpoint discovery, and `cloudflare_api_execute` for authorized authenticated operations. Keep exploratory QA read-only; use a mutating API operation only with explicit user authorization and when broader production-control policy permits it. Discover configured MCP tools before declaring them unavailable. If they remain unavailable, or the request needs dashboard-only visual QA, report the Cloudflare work as unavailable instead of falling back to a browser.
- This guard does not apply when the target is customer code merely hosted by Cloudflare, including a customer app on its own domain or a `*.pages.dev` or `*.workers.dev` preview. Use the normal browser workflow directly against that app. Treat any flow that requires completing a Cloudflare Access, managed or bot challenge, or Turnstile interaction as a Cloudflare product property regardless of its domain. If the app redirects to one, stop and report that path as unavailable unless a caller-owned authenticated session (including an already-signed-in linked browser tab via `macuse` on macOS) opens directly to the app. An embedded Turnstile widget does not by itself block QA of the surrounding customer app, but do not interact with it; if it blocks the requested flow, report that path as unavailable unless a caller-owned authenticated session opens directly to the customer app after the challenge.
- For `agent_browser`, use `open` → `snapshot -i` → visible refs or semantic actions → fresh snapshot after navigation, scrolling, or rerender.
- Use absolute paths at the evidence location selected above.
- Check command success and the file at the requested absolute path. For `agent_browser` screenshots, compare `screenshotPath` (or `details.screenshotPaths` when available) with the requested path; for `macuse` screenshots, verify the saved path against the request.
- The agent is the visual reviewer. Open generated screenshots, contact sheets, and anomaly frames with `read` or the host's image-capable equivalent; do not ask the user to interpret them.
- Do not use target source code as evidence for a UI finding.
- Do not cross irreversible purchase, order, delete, post, or submit boundaries without applicable explicit permission. Honor existing standing authorization and explicit holds; a skill supplies neither new permission nor an exception.

## Session ownership

Use a fresh managed browser session for a capture run unless the user supplied an authenticated session that must be reused. With `agent_browser`, pass `sessionMode: "fresh"` on **every** call in a fresh session, including `record stop` and `close`; omitting it routes to the default browser. Only close sessions created by this run. If reusing a caller-owned session, stop the recording and leave the session open.

For each recording you start, attempt `record stop` exactly once before cleanup. Even if stop fails, close the run-owned browser and leave caller-owned sessions open. A failed stop rules out using the video as evidence; preserve screenshots and report the failure. Never start again while recording or use `record restart` as recovery. A recording dependency warning blocks capture.

Follow the `macuse` skill's focus and session rules. Preserve the user's browser and pre-existing tabs. Close only tabs or desktop app instances started by this run.

## Workflow

1. **Initialize**
   - Resolve the project root with `git rev-parse --show-toplevel` when available.
   - Use a new run directory at the selected evidence location. Record target, viewport (or window size), browser/tool/session, auth state, and scope.
   - Start the app only with its normal command and a cleanup-safe process handle.

2. **Orient**
   - Open the target, capture an initial screenshot, and inspect it with `read` or the host's image-capable equivalent.
   - Identify primary journeys, risky forms/actions, loading/error/empty states, settings/account areas, and responsive breakpoints.
   - Read `references/issue-taxonomy.md` only when severity calibration is unclear.

3. **Explore**
   - Exercise meaningful flows end to end before peripheral polish. Confirm the target build where visible. Start at the user's normal entry point and find the path through the UI. Note where you get stuck or need outside knowledge and whether you can recover without losing work.
   - Verify the result the user needs beyond the immediate success message. For example, reopen a saved setting to see whether it stuck, or open the finished export to check its contents.
   - Before clicking, check what looks clickable and predict where its label, icon, and placement will take you. Compare that prediction with what actually happens.
   - Check controls, forms, navigation, persistence, auth boundaries, keyboard/focus basics, responsive layout, and state transitions.
   - For slow actions, compare two delays from the same input: time to the first visible acknowledgement and time to a usable result. A spinner acknowledges a click; it does not mean the next step works.
   - If a background refresh fails, check whether it wipes out still-usable content.
   - Check console, page errors, and failed requests after suspicious actions.

4. **Capture findings immediately**
   - Retry a possible issue once when safe.
   - One inspected screenshot is enough for a static issue. Reuse existing screenshots and motion evidence only when the build, session state, viewport, and tested flow still match; do not rerun unaffected flows merely to refresh timestamps.
   - Use Visual Flight Recorder mode for transient behavior on web and `ttyd` terminal/TUI targets when recording is supported. Otherwise follow the screenshot fallback below.

5. **Report and clean up**
   - If writing a report file, use the user's requested path without relocating it under the screenshot/video run directory.
   - Reconcile finding counts, coverage, blockers, and untested areas.
   - Name the exact visual artifacts the agent opened.
   - Close any run-owned browser session after the stop attempt, close any run-opened `macuse` tab or desktop app instance, and stop app and terminal processes started by the run.

## Visual Flight Recorder mode

VFR mode applies to web and `ttyd`-wrapped terminal/TUI targets when the browser tool supports video recording and file/stdin capture. Use it when the user asks about jank, flicker, streaming, animation, loading, first paint, terminal/TUI redraw, or when a static screenshot cannot prove the behavior.

When continuous video is unavailable, inspect sequential screenshots or app-provided frames with `read` or the host's image-capable equivalent. Use OCR results for discrete state changes. Report motion-only jank or flicker as unverified (low motion confidence).

Before recording, read [references/vfr/workflow.md](references/vfr/workflow.md) and follow its mandatory lifecycle: pass `vfr.py doctor` preflight before `record start`, record one focused flow to an absolute path, attempt stop once, verify the video on disk if stop succeeded, and close any run-owned browser even on failure. For a verified recording, generate contact sheets and inspect every sheet plus `render-check.png` and `final.png` with `read` or the host's image-capable equivalent. Run `analyze-video.py` only for suspected transient defects or explicit requests.

Read [references/vfr/terminal-tui.md](references/vfr/terminal-tui.md) before terminal/TUI capture. The same verification and self-inspection contract applies.

After capture, follow [references/vfr/evidence-bundle.md](references/vfr/evidence-bundle.md) for review order, finding evidence, and confidence. Use [references/vfr/anomaly-detection.md](references/vfr/anomaly-detection.md) when tuning analyzer thresholds or building a stream watcher.

If ffmpeg is unavailable, do not start recording. Install or update it when current or standing environment policy permits, then rerun preflight and continue recording only after it passes. If installation is prohibited or unavailable, continue with inspected screenshots only and state that motion confidence is low; do not imply that steady-state evidence proves flicker or streaming quality.

## Report format

When writing a report file, put full detail (target, scope, environment, coverage, repro steps, expected vs actual, exact evidence paths, untested areas, and separate steady-state vs motion confidence, using `templates/dogfood-report-template.md` for larger passes and colons instead of em/en dashes) in the report file and keep the chat reply to a terse 3–6 bullet summary of findings, blockers/untested areas, and the report path. Never dump the full template into chat. In chat-only runs with no report file, still keep chat concise while including compact per-finding repro steps, expected vs actual behavior, exact evidence paths, untested areas, and steady-state vs motion confidence so every finding stays reproducible.

## Stop rules

Stop when the requested QA scope is covered, each finding is reproducible, visual claims are backed by artifacts the agent actually opened, and blockers/untested areas are explicit. Continue for remaining requested coverage or evidence needed to substantiate a finding.
