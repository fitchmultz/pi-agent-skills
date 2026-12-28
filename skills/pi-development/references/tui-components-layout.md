# TUI: components, overlays, status UI, and mode behavior

Choose a UI surface here, then see [renderers, images and transcript history](tui-rendering-media.md) or [editor, shortcuts and mouse input](tui-input-mouse.md) for implementation details. For Mitch's packages and the fork, [house-conventions-ux.md](house-conventions-ux.md) owns how cards, messages, notices, status segments, commands, hints, words, colors, and symbols look and read; this guide keeps the API mechanics.

## TUI capability ladder

Pick the smallest good UI surface:

| Need                                      | Best API                                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Simple choice/confirm/text                | `ctx.ui.select/confirm/input/editor`                                                                                                                              |
| Cancellable async task                    | `BorderedLoader`                                                                                                                                                  |
| Pick list/settings                        | `SelectList`, `SettingsList`, `DynamicBorder`                                                                                                                     |
| Ambient state                             | `setStatus`, `setWidget`, `setFooter`, `setHeader`, `setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setToolsExpanded` |
| Transient modal/side panel                | `ctx.ui.custom(..., { overlay: true })`                                                                                                                           |
| Passive HUD/timer                         | non-capturing overlay or component widget                                                                                                                         |
| Full flow/game/multi-panel UI             | custom `Component` with `handleInput`, caching, `dispose`                                                                                                         |
| Editor replacement                        | `setEditorComponent()` with `CustomEditor`                                                                                                                        |
| Slash command UX                          | `registerCommand` + `getArgumentCompletions`                                                                                                                      |
| Tool-row or model-visible session display | `renderCall`/`renderResult` for TUI rows; `registerMessageRenderer` plus custom-message `content` for model-visible session messages                              |
| Persisted display-only session entry      | `appendEntry` + `registerEntryRenderer`                                                                                                                           |

## TUI component rules

Standalone hosts that only need tool output components such as `Box`, `Spacer`, and `Text` can probe for the fork's `@earendil-works/pi-tui/primitives`<!-- fork-only --> to skip the editor, screens, and Markdown parser. On official Pi and in portable extensions, import from `@earendil-works/pi-tui`.

Pi defaults to fullscreen. Use the supplied host TUI, not a second terminal or private render loop. Test default fullscreen and regular mode, narrow/wide/CJK, resize, focus, keyboard/mouse, cancellation, `done` and disposal. Use `tui.queryTerminalColors()` (`TerminalColors`, `TerminalColorScheme`, `parseTerminalColorSchemeReport`) for palette queries; the old standalone color-scheme/background helpers are removed.

- `ctx.ui.custom()` takes a factory and returns a `Promise<T>`. Resolve it with `done(value)`. Hiding a handle without calling `done` leaves the promise pending.
- For overlays, use `options.onHandle` to receive `OverlayHandle`. Non-overlay custom UI has no public handle.
- Every rendered line must fit the supplied width. Use `visibleWidth`, `truncateToWidth`, and `wrapTextWithAnsi`. On both hosts, `visibleWidth` has a fast path for styled ASCII and framed lines, and skips grapheme segmentation for standalone characters such as plain Greek, Cyrillic and CJK. Keep native measurement for combining marks, joiners, and emoji; JavaScript string length is not terminal width.
- Reapply ANSI styles per line; pi-tui resets styles at line end.
- Use the `theme` and `keybindings` supplied to callbacks.
- After input-driven or async state changes, invalidate affected cached content. If only one component changed, the fork's optional `tui.requestComponentRender(component)`<!-- fork-only --> lets fullscreen reuse unaffected sibling output. On official Pi, when the method is absent, or for broader changes, call `tui.requestRender()`. Scrolling can reuse a frame without calling `render()`, and regular mode reuses unchanged rows above the viewport. Keep rendering free of lifecycle effects.
- On Fitch Pi, set the optional `Loader.renderTarget`<!-- fork-only --> to the mounted component that embeds the loader so fullscreen can reuse unchanged siblings. Reset it to `undefined` when embedding ends. Loaders mounted as children need no setup. On official Pi, omit the field; `Loader` calls `tui.requestRender()` itself.
- Fitch Pi aligns default spinner updates across sessions after the first 80 ms. Each spinner still advances independently every 80 ms on average, so a stall freezes only that session's spinner. Custom indicators keep their own `intervalMs` on both hosts.
- Treat every child's or `super.render()` result as read-only; copy before modifying it (for example `[...super.render(width)]`). On both hosts, `Component.render()` returns `readonly string[]`. `Container.render()` reuses the same cached array for unchanged children/lines, with an array-identity fast path. Return a new array when output changes, not an in-place edit to a previously returned array. Cache by width and content/state version, and clear/rebuild theme-colored output in `invalidate()` on theme changes. `Text.setText()` keeps its wrapped lines when text is unchanged.
- On the fork, `@earendil-works/pi-tui` exports the symbol `RENDERED_CHILD_LINES`. A custom `Component` can implement `[RENDERED_CHILD_LINES]()` without extending `Container`. To keep scroll anchors across resizes, forward the wrapped container’s last `ChildLines` only if its row boundaries still match your output; otherwise return `undefined`. Official Pi keeps the symbol private and recognizes only containers. Use a `Container` there; omit the hook.
- Both hosts reuse `Spacer.render()`’s `readonly string[]` for the same height. Nested plain `Container` output is flattened so the outer `Container` joins it once. A custom `render()` still runs.
- `Box` does not sample its background callback each frame. When captured state changes, call `invalidate()` or reapply `setBgFn()` (even the same function), then request a render.
- Pi-tui `Markdown` reuses rendered blocks and highlighted code until `invalidate()`; call it on theme changes. Both hosts also reuse parsed inline tokens for eligible unchanged blocks when the text grows. Keep one component and feed it the growing text; the native parser still checks block boundaries and skips reuse when reference definitions or open inline state can change the result.
- Both hosts schedule content frames at twice the median cost of the last five content frames, clamped to 16–100 ms. Scroll, selection and other view changes use the 16 ms minimum. Request renders through Pi; do not pace work by counting frames or fixed 20 ms test sleeps. In fork tests, await `tui.whenRenderIdle()`<!-- fork-only --> to wait for a pending render directly (or `await terminal.waitForRender(tui)` in Pi's `VirtualTerminal` harness, which awaits `whenRenderIdle()`<!-- fork-only --> and then flushes pending xterm writes); on official Pi, observe the rendered output or call `tui.renderNow()` in synchronous harness tests. Sources: `packages/tui/src/tui.ts` and `packages/tui/src/components/{box,spacer}.ts`.
- `TUI.setSuspendSignalHandler()` registers the handler invoked on external `SIGTSTP` while the TUI owns the terminal (`start()` to `stop()`), restoring terminal modes on suspend and redrawing on `fg`; `stop()` removes the listener so child processes suspend normally. Interactive shutdown, `pi config`, and startup pickers on both hosts wait up to 1 second via `flushStdout` for queued writes (including mouse-tracking and Kitty-keyboard resets) before exiting or continuing. Source: `src/utils/flush-stdout.ts`.
- Both hosts render unscoped syntax-highlighted text with the theme foreground and hide Kitty/iTerm2 images behind overlapping overlays, restoring them on full redraws.
- `ctx.ui.pasteToEditor()` and `ctx.ui.setEditorText()` request a redraw on both hosts, including after an `await` outside terminal input handling.
- Components with timers, streams, subprocesses, or animations need idempotent `dispose()` and async disposed guards. When the fork disposes a tool row, it stops the elapsed timer and calls `dispose()` if present on the current call and result components. On official Pi, own cleanup explicitly: stop live work on completion or error and release outstanding resources on `session_shutdown`.
- Components that need Kitty key-release events, such as games or smooth movement, opt in with `wantsKeyRelease = true`.
- Components with text cursors should implement `Focusable` and emit `CURSOR_MARKER`; containers with child `Input`/`Editor` must propagate focus.
- For terminals that need a visible cursor for IME candidate positioning, use `showHardwareCursor` in `settings.json` or `tui.setShowHardwareCursor(true)` for the live TUI. On both hosts, `PI_HARDWARE_CURSOR=1` is the settings fallback when `showHardwareCursor` is unset; explicit `false` wins.
- Use the public cursor helpers from `@earendil-works/pi-tui`. Place `CURSOR_MARKER` immediately before a cursor cell wrapped with `renderFakeCursor(text)`, emitting the position marker only when focused. With hardware cursor off, the TUI resolves fake-cursor markers to reverse video. With it on, the focused marked fake cursor loses its reverse video while its text remains; unfocused fake cursors stay visible. Preserve markers through highlighting, clipping and composition (public `compositeTuiLine`, `stripTerminalSequences`), and test native output with hardware cursor both on and off, including narrow/CJK/emoji cells and focus changes. Prefer native `Input`/`CustomEditor` so the host owns cursor behavior; the helper alone does not repair missing focus propagation or `CURSOR_MARKER` semantics.
- Use `PI_TUI_WRITE_LOG=/tmp/tui-ansi.log` for raw ANSI stream debugging.
- `PI_TUI_ESC_TIMEOUT` tunes lone-Escape detection on high-latency SSH links where split `Alt+Enter` misparses. `--use-theme <name[/name]>` overrides the per-run theme without saved settings for renderer validation. Built-in fullscreen transcript search (`Ctrl+Shift+F`), unbound half-page scroll actions, and unbound single-line scroll actions exist; keep custom shortcuts clear of them.

On the fork, fullscreen can skip the synchronized frame write when rows, image commands and effective cursor position/visibility are unchanged; cursor-only changes still write and reset/overlay transitions can invalidate remembered cursor state. Frame/layout/render work may still run: this is not focus throttling, zero terminal traffic or permission for side effects in `render()`. Streamed assistant updates coalesce until rendering or an emptiness query consumes the latest message; final/nonstreaming updates apply immediately. Repeated equal extension statuses avoid a native redraw request, but public `ctx.ui.setStatus` still returns void.

Keep retained components, immutable render lines, normal invalidation/render requests and disposal on both hosts. Shared `setFooter`/footer-data subscriptions remain the official path; official Pi does not use the fork's common and linked worktree reftable directory watches. An owned bounded Git query can supplement authoritative operations, but neither footer subscription proves durable event delivery. These optimizations and [managed restart without a transcript dump](lifecycle-compaction-restart.md#managed-restart-prompt-state) add no extension scheduling or watcher APIs. See [Stale extension code and activation](lifecycle-compaction-restart.md#stale-extension-code-and-activation). Sources: `packages/tui/src/{tui,tui-alt-screen}.ts`, `src/core/footer-data-provider.ts` and `src/modes/interactive/components/assistant-message.ts`.

On the fork, a custom `Terminal` should leave `supportsInsertDeleteLines`<!-- fork-only --> unset unless the entire output path preserves scrolling margins (DECSTBM) and insert/delete lines (IL/DL). `ProcessTerminal` opts in. A bridge that strips these commands can leave stale rows because Pi sends only the repairs after a shift. Test both scroll directions through the actual transport.

For a stable full-width primary text viewport, fork fullscreen can shift matching rows and repaint differences in one synchronized write. It keeps ordinary row updates when the transport does not opt in, the viewport changes shape, either frame contains image command lines or the shift would not save enough bytes. Fewer bytes into tmux need not mean fewer bytes out. On official Pi use the standard `Terminal.write()` path without the flag. Components on either host should render complete rows and let Pi compute the diff. Sources: `packages/tui/src/{terminal,tui-alt-screen}.ts`.

**Rendering and custom UI**

- Renderers receive `keyText()` and `keyHint()` on `ToolRenderContext`, `MessageRenderOptions` and `EntryRenderOptions` (`KeybindingHints`). Use the injected functions: they read the user's keybindings, while an imported helper can resolve the extension's own `pi-coding-agent` copy and render hints without keys. Persisted-entry `messageId` and ISO `timestamp` arrive only on `MarkdownTransformContext` and are undefined while the message is live.
- `pi.registerMarkdownTransformer(transformer, { messageTypes })` selects the Markdown surfaces a transformer runs on. Without options it runs on user, assistant and thinking Markdown. `messageTypes` replaces that set and can add `custom`, `summary`, and `changelog`. Each extension has one registration; a later one replaces it. Source: `src/core/extensions/{types,loader,runner}.ts`. See [tool and message rendering](tui-rendering-media.md#tool-and-message-rendering) for transformation and copy behavior.
- Pi-tui provides `replaceControlCharacters()` for untrusted labels, `Component.capturesViewportInput` for focused viewport keys and `getSelectPageIndex()` for list paging. Extend `CustomEditor` and forward unhandled keys to `super.handleInput`. See [editor and input routing](tui-input-mouse.md#editor-shortcuts-autocomplete-and-raw-input).

### Terminal focus and animation

Fullscreen rendering and native `Loader` animations continue at their normal rate when terminal focus is lost; neither host throttles background frames nor pauses its loader. Focus loss cancels active mouse gestures and hover state while keeping completed text selections. Neither official Pi nor the fork exposes a `TUI` terminal-focus query or listener API.

A `Loader` starts at construction and when its indicator changes. Call `stop()` from its owner's `dispose()` to release its timer; use `start()` to resume it. Keep the native loader or a bounded owned timer with normal render requests and disposal, not a raw focus parser, second render loop, or focus shim.

## Overlay rules

Overlay options support anchors, percentages, min/max sizes, margins, offsets, responsive `visible(termWidth, termHeight)`, and `nonCapturing: true`.

`OverlayHandle` supports:

- `hide()`
- `setHidden(boolean)` / `isHidden()`
- `focus()` / `unfocus()` / `unfocus({ target })` / `isFocused()`

Behavior:

- TUI tracks topmost visible capturing overlays by focus order.
- Hidden or responsive-invisible overlays lose focus; focus falls back to the next visible capturing overlay or prior focus.
- Overlay components are disposed on close. Never reuse old instances; create a fresh one. `/reload` and session replacement also remove and dispose every extension-owned overlay, including hidden ones. Source: `src/modes/interactive/interactive-mode.ts`.
- `ctx.ui.custom(..., { overlay: true })` closes through its `done(...)` callback. Raw `tui.hideOverlay()` hides the current topmost overlay; for stacked overlays that may close out of order, manage individual handles with `onHandle` or use raw `tui.showOverlay()` inside a parent custom component.

- On both hosts, `ctx.ui.select()`, `ctx.ui.confirm()`, and `ctx.ui.input()` take a `blockedKind` option: `"question"`, `"permission"`, or `"auth"`. The terminal's OSC 7501 status message uses the first line of the title. Select and input default to `"question"`; confirm defaults to `"permission"`. See `docs/extensions.md#program-status-kind`.
- Inline `ctx.ui.custom(factory, { blocked: { kind, message } })`, with `kind` `"question"`, `"permission"` or `"auth"`, reports Pi as waiting for user input (OSC 7501 program status) while visible. Overlays report blocked status from when they are shown until `done()`, even while hidden with `setHidden()`. Closing one overlay keeps other open questions blocked.

## Widgets, footer, header, status, and working UI

- String-array widgets are capped to 10 lines plus a truncation notice. Use component-factory widgets for richer/larger HUDs.
- `setWidget(key, undefined)` clears a widget. Setting a key removes any existing widget with the same key from both above/below placements.
- `setFooter(factory)` replaces the built-in footer and receives `footerData` for git branch and extension statuses.
- `setHeader(factory)` can no-op during early init if the header is not ready; prefer `session_start` or later.
- `setWorkingMessage()` changes the loader text and no argument restores the default; `setWorkingVisible(false)` hides the built-in working row.
- `setWorkingIndicator({ frames: [] })` hides the spinner; custom frames are verbatim, so add colors yourself.
- `setHiddenThinkingLabel()` changes the collapsed hidden-thinking label and no argument restores the default.
- Use `getToolsExpanded()` / `setToolsExpanded()` sparingly to support a workflow, then restore prior state when appropriate.

## Mode behavior

| API                                                                       |                         TUI |                                                                  RPC |    print/json/no UI |
| ------------------------------------------------------------------------- | --------------------------: | -------------------------------------------------------------------: | ------------------: |
| `select/confirm/input/editor`                                             |                         yes |                                        yes via extension UI protocol |      no-op fallback |
| `notify`, `setStatus`, `setTitle`, `setEditorText`                        |                         yes |                                              fire-and-forget request |               no-op |
| `setWidget` string array                                                  |                         yes |                                              fire-and-forget request |               no-op |
| `setWidget` component factory                                             |                         yes |                                                              ignored |               no-op |
| `custom()` / overlays                                                     |                         yes |                                     unsupported, returns `undefined` | returns `undefined` |
| `pasteToEditor` / `getEditorText`                                         | native paste / current text |       paste replaces editor via `setEditorText`; getter returns `""` |        no-op / `""` |
| footer/header/editor replacement/autocomplete/raw input/tools-expanded UI |                         yes |                                           unsupported/no-op/fallback |      no-op/fallback |
| theme access/mutation                                                     |                        full | current process theme; theme listing/lookup empty and mutation fails |      fallback/no-op |

Use `ctx.hasUI` for dialog-capable flows that can work through RPC. Use `ctx.mode === "tui"` for terminal-only custom components, overlays, editor replacement, autocomplete, raw terminal input, component widgets, editor-state reads/paste semantics, and theme mutation.

If an action’s only authorization path is an interactive confirmation, define what happens without UI. For automation extensions, explicit non-interactive config/CLI/env policy is a valid design; do not add blanket blocking that defeats the requested workflow. The house rules for notices, permission questions, and reports without a UI are in [Without a UI](house-conventions-ux.md#without-a-ui).

For `@earendil-works/pi-agent-core` exports and why ordinary extensions use the coding-agent SDK, `SessionManager`, runtime, or stdio RPC instead of `@earendil-works/pi-durable`, see [Removed experimental harness and remote sessions](runtime-cli-rpc-durable.md#removed-experimental-harness-and-remote-sessions).
