# Lifecycle: sessions, state, replacement, and shutdown

Use for persistence, session metadata, tree navigation, fork/resume, reload, SDK/RPC runtime replacement, dynamic registration and UI cleanup. For compaction checkpoints, cache warming or managed restart, see [Compaction and restart](lifecycle-compaction-restart.md).

## Boundaries to check

- project trust before trust-gated project inputs load (project config resources/packages/extensions and project `.agents/skills`; not startup context files)
- extension factory load vs bound runtime
- startup and each low-level `agent_end`
- local-idle `agent_settled` / `AgentSession.waitForIdle()` / `ExtensionCommandContext.waitForIdle()` after retries, compaction/summarization retry and queued continuations, not low-level `session.agent.waitForIdle()`
- dynamic tool/provider registration after startup, including native-provider replacement and removal
- `/reload` / `ctx.reload()`
- `/new` and `/resume`
- `/fork` and `/clone`
- `/tree` navigation
- `/compact` / auto-compaction
- process exit / `ctx.shutdown()`
- model or thinking-level changes
- SDK/RPC `AgentSessionRuntime` replacement, including `importFromJsonl()`
- acquired live-state replacement for explicitly source-targeted remote hosts; experimental coding-agent client/server surfaces are not published SDK prerequisites
- session replacement into another cwd with its trust decision; `change_dir` keeps project trust and resources fixed but can bring [scoped instructions](runtime-extensions.md#directory-instructions) into the active branch on the fork
- TUI component/overlay/widget disposal

## Factory and load order

- Use `DefaultResourceLoader`, `createAgentSession`, `SessionManager`, `ModelRuntime`/`ModelRegistry`, and `AgentSessionRuntime` for ordinary extensions and hosts. `CreateAgentSessionOptions.tools` is a **name array**; definitions belong in `customTools`. A supplied resource loader must be reloaded by its owner. SDK sessions do not automatically load CLI builtins; add their factories and call `session.bindExtensions()` when needed.
- Factory load uses registration APIs, registered default-only `getFlag()` reads, and `pi.exec()` only when essential startup work must finish before `session_start`; session-bound actions wait for binding.
- Provider registration during factory load is queued intentionally. Choose legacy `(id, config)` or a native complete pi-ai `Provider` deliberately; factory-time unregister only cancels pending same-name registrations and does not remove an existing or built-in provider. Post-bind unregister removes only a dynamic registration and restores overridden built-ins.
- CLI extension flags are registered during factory load, but parsed CLI values are read from `session_start`, commands, tools, or events unless default-only behavior is intended. On the fork, [distinguish restored values from new launch requests](runtime-extensions.md#extension-flags-and-restore) before changing shared settings.
- Before trust, user/global, CLI, and SDK inline extensions load; startup context files load later independently of trust. After trust, project/user/package resource precedence is understood when collisions matter.
- `project_trust` handlers, if present, return yes/no/undecided intentionally, persist with `remember` only when intended, and account for saved parent decisions plus `defaultProjectTrust`.
- CLI extensions winning first-registration collisions, SDK inline factories loading last, first-wins tools/flags/renderers, suffixed duplicate commands, and last-wins extension shortcut conflicts are acceptable for the design.
- Each provider name has one owner where practical. Repeated legacy configs compose defined top-level fields in load order, but every fragment validates independently and arrays such as `models` replace even when empty; native complete-provider registration replaces the extension provider base for that id.

## State model

- Reconstruct in-memory state from persisted data.
- Branch-aware state is stored in tool result `details` or branch-scanned custom entries; nested-model token/cost accounting stays in top-level `usage`, not `details`.
- Non-model state is stored with `pi.appendEntry()` when needed; `registerEntryRenderer()` is paired with it only for persisted display-only transcript UI.
- `session_start` rehydrates from `ctx.sessionManager.getBranch()` for anything that tree navigation can undo, and from `getEntries()` only for facts that hold for the whole session file.
- Custom type names, the size and versioning of stored records, where package files live, and the state snapshot the model needs after a compaction follow [State](house-conventions-tool-contract.md#state).
- `session_info_changed` updates any UI/state that depends on the current display name.
- `session_tree` rehydrates if branch navigation changes meaning. Use native tree navigation. Internally, `resolveTreeNavigationTarget()` moves the leaf to a selected user or custom message's parent and returns its text to the editor; other entries become the leaf. This helper is not an official root SDK export; Fitch Pi exports it from the package root. The selected user or custom message is included in the abandoned-branch summary preparation.
- `agent_end` finishes one low-level run. Use `agent_before_settle` for final actionable work and `agent_settled` for notification only. Use `AgentSession.waitForIdle()` or `ExtensionCommandContext.waitForIdle()` for local completion. Low-level `session.agent.waitForIdle()` can return before queued work finishes. Never await idle inside a handler the run is waiting for. Detached extension jobs have their own completion contract.
- Keep reload separate from turns deferred by `agent_settled`. On both hosts the handlers finish before those turns start, so the idle flag and `waitForIdle()` can report idle while work is pending. If your SDK code started the run with `session.prompt()`, await that outer call **outside the handler**, then reload. Official Pi doesn't hold deferred turns for the new runner's startup. Don't request reload and a follow-up from the same handler or replay the follow-up from `session_start`.
- On the fork, if a same-session reload overlaps delivery, accepted turns wait until reload finishes. A running settled handler can finish handing off its batch; an event listener or a cancelled dialog can't submit on its behalf. A switch or quit doesn't carry those turns into a different session.
- For sends issued from `agent_settled`, the fork's optional `pi.sendUserMessage()` `onResult` callback settles only after `agent_settled` handlers finish, so never wait for it inside `agent_settled` (see [Extension user-message dispatch](runtime-events-sdk.md#extension-user-message-dispatch)).

## Session directories

`SessionManager.getCustomSessionDir()` returns only the explicit override; `usesDefaultSessionDir()` tells whether the session follows the cwd's default directory. `getSessionDir()` returns the effective directory for new files. When opening a journal outside the default directory, pass a custom `sessionDir` only if new sessions, forks, and clones should stay there.

## Transcript and model context

- `SessionManager` owns finalized provider context. SDK owners append or navigate through it and then call `session.refreshContext()`, or create a session with a populated manager. Assigning `session.agent.state.messages` is not a supported context rewrite. Extensions get a read-only manager: use public message and append APIs or boundary drafts, not private casts.
- `message_end` is dispatched **before** the message is appended. Use its authoritative message value for message-local work; do not assume that the message is already in `getBranch()`. `turn_end` resolves persisted assistant and tool-result IDs, composes drafts across handlers, then commits **after** handlers finish. Preserve earlier proposals with `{ entries: [...event.entries, draft] }`.
- `custom` drafts persist non-model state. `custom_message` adds model content. `context_edit` changes or omits active-branch content without erasing raw history, usage or UI. `compaction` with `firstKeptEntryId: null` retains none of the preceding conversation while carrying current system and tool state. Do not request unconditional continuation: the preview must contain runnable context or queued input.
- `context` receives conversation without system messages; the host restores prompt and tools. `context_with_system` owns the full output: preserve the leading system declaration at index zero and later tool updates in their positions. Request-local transformations do not persist context edits. `before_agent_start.systemPromptOptions` is mutable and `systemPrompt` is readonly. Continuations do not rerun that hook, and forced prompts can replace system-only decoration.

`pi-posthorse` is **portable on official Pi** through public retain-none compaction and lifecycle boundaries. Do not declare a blanket fork-only exception or require checkpoint APIs for ordinary rollover. Validate prompt and tool retention, queued input, errors, threshold and overflow, resume, and legacy journal recovery.

**Transcript history.** Persisted branch history, mounted transcript components and the model's compacted projection are different surfaces. Rehydrate extension state from the branch, not renderer calls. On the fork, manual, threshold, overflow and Posthorse compactions leave earlier turns on the active branch available for scrolling, search and prompt jumps. Fullscreen can release offscreen rows before the second-newest summary when following live output and load them again on demand. Regular mode rebuilds the full active branch on resume or reload and appends live summaries without rewriting terminal scrollback.

In SDK and JSON clients on either host, render each `entry_appended` compaction once. Turn-boundary compactions can publish just that entry. For successful manual and automatic compactions, the fork publishes the saved entry before `session_compact` hooks, so use `compaction_end` only for status. Official Pi reports these summaries through a populated `compaction_end.result` instead: render that result on official Pi only. See `docs/json.md`.

Use `session.getMessageEntryId(message)`<!-- fork-only --> for the known ID of the exact message object. For live replies, queue a microtask from the SDK's `message_end` listener to perform the lookup after the save. A copy or unmapped message returns `undefined`; never infer its ID from the branch tip. On official Pi, consume persisted IDs from the session entries themselves, not from a live message lookup. Keep native compaction/context-edit projection and prompt/tool checkpoint rules; the visible transcript is not a substitute for that provider projection.

**Deferred media.** On the fork, metadata scans may use `getEntry(id, { images: "defer" })`, `getEntries({ images: "defer" })`, `getTree({ images: "defer" })`, `getBranch(fromId, { images: "defer" })`, or `getBranch({ images: "defer" })` (pass `undefined` for `fromId` when keeping a single call shape compatible with `getBranch(fromId?: string)`). Blob-backed image, audio, video and document payloads stay deferred across open (splicing unescaped ASCII base64 spans before `JSON.parse`), rewrite, fork, managed restart, and live append until materialized by full entry, branch, export, or active-window model-context readers.

On both hosts, cache `setHeader` and `setFooter` totals by `getSessionId()` and `getLeafId()`. Refresh outside `render()` when either changes. Use ordinary getters on official Pi. On Fitch Pi, use `getBranch({ images: "defer" })` for the active branch or `getEntries({ images: "defer" })` for all branches so metadata scans never load disk-backed media.

These deferred views are not render-ready, model input, exports or backups. Treat entries as immutable and use ordinary `getEntry(id)` or default getters for full content; synchronous hydration can refuse if required journal bytes changed or disappeared. Cached hydrated owners may be reused, so this is not a current-file attestation, collection guarantee or global/peak-memory cap.

Native model projection hydrates only the active context window (leaving archived pre-compaction media deferred); default full-history reads and `acquireWorkingSession({ entries: "inline" })` hydrate stored media without dereferencing local video or document paths. Persisted sessions default to `{ entries: "journal" }` to attest `sessionFile` via `WorkingSessionJournal`<!-- fork-only --> and restore archived media lazily. A branch export or `session.messages` is not an all-branches/queues/mode-buffer backup. Feature-test a fork-specific public seam such as `SessionManager.listSummaries`<!-- fork-only -->, not shared `getBranch` existence: official JS ignores a second options argument and can treat a single options object as an entry key.

**Fork media backups:** save the journal, its referenced blobs and the original local videos and documents. The fork writes canonical base64 video and documents to content-addressed blobs at **any size**. Only images and audio must exceed 32 KiB decoded to use blobs. Noncanonical base64 stays inline. Local videos and documents attached by `@file` or `read` remain references (canonical path, size, modification time and explicit options); keep those files unchanged at their original paths for replay. Cross-store copies require the blobs. JSON and JSONL exports include available blob data and preserve file references, not the contents of referenced files. HTML embeds available images, audio and inline video, but replaces document blocks with the filename and any page selection, stripping their bytes and source locations. It shows `[Video not embedded]` for reference-only clips. A missing blob becomes a text notice.

The fork journal also references earlier identical compaction system messages and omits redundant truncation content already present in displayed tool text; `SessionManager` restores compaction messages on load. Use native readers and exports rather than interpreting raw records as complete public entries. Official Pi retains its ordinary inline journal path. Sources: `docs/session-format.md`, `src/core/{journal-images,journal-entries,session-manager,session-export}.ts` and `src/core/export-html/{index.ts,template.js}`.

For a known image, audio, video or document blob reference, the fork exports `readJournalImageBlob()`<!-- fork-only --> and `ReadJournalImageBlobOptions`<!-- fork-only --> from the package root and bundled SDK. Pass the session file, blob reference and optional `{ agentDir, customSessionDir }` (the custom root bounds lookup). It synchronously returns verified base64 without opening or rewriting the journal or creating directories. Invalid references and missing blobs return `undefined`; symlinks, non-regular files, SHA-256 mismatches and other I/O errors throw. Feature-test the root namespace; on official Pi read inline image data from full entries instead.

**Complete official backup path:** use ordinary full getters/projection and native journal persistence, not a private hydration patch. Pause external input, join owned requests/background work and local idle, perform normal cleanup, and preserve the saved journal plus extension-private files. Reopen through shared `SessionManager.open` and `createAgentSession({ sessionManager, ... })` with the same profile/resources/restrictions and existing subscribe/rebind order. Capture and reconstruct additional host-owned queues/settings explicitly. This does not supply the fork's native all-buffer snapshot/restore, hold reservation or completed-exit attestation; report those exact requirements as blockers rather than equating model/branch export with complete process state.

On the fork, opening a current-version journal does not repair its missing final newline until an append; older journals migrate atomically and failed migration refuses open without replacing the original. Startup hooks may still append normal records. Official Pi's current reader can append that newline. Sources: `src/core/{session-manager,journal-images,working-session,agent-session,sdk}.ts`.

**Compact exports.** On the fork, `exportToHtml`, `exportFromFile`, `/export`, `/share` and `pi --export` re-compress legacy PNGs to lossless WebP. Compact HTML/data exports include non-null `context_edit` replacement images in cloned lossless optimization/deduplication and HTML reference hydration. HTML deduplicates inline images by SHA-256 in `<script id="session-images">` and gzips `<script id="session-data">` with `data-encoding="gzip"`. Session metadata survives `.json` export. Export and `/import` support `.json`, `.jsonl`, `.gz` and `.zst`.

Opt-in `maxSizeBytes`<!-- fork-only --> (`--max-size`) fitting can be lossy, handles feasible per-image budgets below 24 KiB and remeasures rendered/compressed output; impossible non-image or minimum-output budgets still fail without changing the source journal. Keep the untouched journal/native snapshot: neither a capped derivative nor a branch export is a complete original-payload/all-state backup. Plain `exportToJsonl` remains branch serialization, not the compact image-optimization path.

Fork exports reject the source journal (including hard-link aliases), symlink destinations (including dangling links), directories and special files. Name a distinct regular file directly. Native JSON/gzip/zstd imports require hard-link support in the session directory to publish a complete journal without replacing another file. Use native missing-cwd recovery to fork into the current directory. Native export and relative-import paths honor active session cwd through the loader's optional bus.

Official Pi emits uncompressed base64 `<script id="session-data">` with inline image base64 and has no native compressed import or cap optimization. Use normal JSONL interchange and the shared HTML/JSONL export methods. If a compressed/capped derivative is required, own its decode/validation, lossless archive-to-JSONL normalization, encoding, final-byte checks and refusal without overwriting originals; then use native import/fork and the complete official reopen path above. Follow the [active-cwd rules](runtime-events-sdk.md#sdk-runtime-replacement) for the fork getter and official absolute-path/shared-bus alternative. Do not import private export helpers. Sources: `src/core/{session-archive,session-export,session-manager,agent-session-runtime}.ts` and `src/core/export-html/{index.ts,template.js}`.

On both hosts, `!!` shell output stays in the transcript but is excluded from model projection and compaction token estimates. Keep `excludeFromContext` intact when handling such output. Sources: `src/core/messages.ts` and `src/core/compaction/compaction.ts`.

Official Pi's built-in transcript rebuilds from the compacted entry window. For full earlier history, read shared `SessionManager.getBranch()` into an extension-owned native history view/export while retaining official compaction/projection. The same behavior inside official Pi's built-in transcript has no matching new public hook: report that specific blocker rather than patching private state. See [Transcript history and hydration](tui-rendering-media.md#transcript-history-and-hydration) for custom-history composition and renderer timing.

## Shutdown ordering

On both hosts, use `session_shutdown` to clean up owned timers, watchers, processes, subscriptions, raw input listeners, overlays/widgets and handles.

**Idle-only exit:** in a runtime-backed fork TUI, `ctx.tryShutdownIfIdle()`<!-- fork-only --> commits quit synchronously or returns `false` without deferring it. Check `ctx.hasPendingMessages()` separately if queued input must block quit. When the method is absent (including on official Pi), leave idle-only quit to the user. Checking idle before `ctx.shutdown()` can race a session switch.

**Shutdown disposition** for work that outlives a worker: `ShutdownDisposition`<!-- fork-only --> is `release`, `handoff`, or `provisional`. `session_shutdown` sets `disposition` only for `quit`, and only when `ctx.managedHost` exists. See [Managed restart prompt state](lifecycle-compaction-restart.md#managed-restart-prompt-state) for handoff and quit overrides.

On the fork, a forced quit can interrupt startup, resource discovery or handoff. A shutdown handler can run before initialization finishes. Clean up only resources you acquired and release late arrivals. Keep cleanup independent of `withSession`: it can be skipped or still be running when the session exits.

Official runtime shutdown aborts and awaits the active turn before the handler. A certified working-session exit on the fork also waits without a limit. An ordinary fork quit aborts and waits up to 500 ms while handlers run: tool results and `agent_end` can arrive during or after the handler. Tolerate those events, stop owned work promptly, and do not assume every interrupted call got a saved result if it ignored cancellation. The bound is on turn settlement, not on the shutdown handlers or credential writes. Interactive exit also flushes stdout for up to 1 second (`flushStdout`) so queued terminal-mode resets complete before the shell resumes. Source: `src/core/agent-session-runtime.ts`, `src/utils/flush-stdout.ts`.

For a direct `createAgentSession()` session, use `await session.dispose()` on both hosts. Direct `session.dispose()` synchronously invalidates, aborts and removes listeners on both hosts, skipping the shutdown lifecycle of `runtime.dispose()`. Official Pi finishes disposal synchronously. The fork disconnects immediately and returns a promise when the session owns its model runtime. Await it for credential writes and cleanup of temporary videos and Gemini uploads. On the fork, `AgentSessionRuntime.dispose()` also disposes the current runtime created by `createAgentSessionServices()` and joins retired cleanups; official Pi only awaits credential writes on the current runtime and runtimes retired during replacement. If you supplied a shared `modelRuntime`, call `await modelRuntime.dispose()` after its last session.

**Fork exception:** once a file-backed session saves a `stop` or `toolUse` reply with a Gemini Interactions thread, Pi leaves the thread’s [uploads](provider-media-classifiers.md#google-files-uploads) for [Google to delete after 48 hours](https://ai.google.dev/gemini-api/docs/files). Neither an in-memory session nor a failed save retains an upload on its own.

Await `AgentSessionRuntime.dispose()` before process exit. An OAuth refresh may have spent the old token; exiting before the new one is saved can lose the login. Both hosts wait for credential writes on the current runtime and those retired during replacement.

In RPC mode, `ctx.shutdown()` from an idle session shuts down at once. During an active command, shutdown waits until its response is written. After shutdown starts, a stdin EOF or a single signal does not interrupt cleanup; a second signal exits immediately. Shutdown also waits for a started OAuth token refresh to be saved. Print mode exits through its own completion path. RPC source: `src/modes/rpc/rpc-mode.ts`.

On the fork, a malformed native working-session restore names the first invalid field, such as `entries[12].message.content[0].type`. Handle the refusal without rewriting the journal or substituting partial state. Official Pi uses its ordinary session persistence; keep the host's own validation and recovery when a native working-session capability is absent.

## Runtime mutation

- Dynamic `pi.registerTool()` is intentional and does not require `/reload`.
- Runtime `pi.setActiveTools()` changes are persisted or reconstructed when needed.
- Provider register/unregister timing is clear and validated if model availability matters. Dynamic refresh uses read-only `context.stored` and generation-checked `context.publish()`; no state mutates before successful publication. `createProvider({ fetchModels })` and config callbacks that only return models keep factory-owned publication. Same-id native registration discards prior legacy state and replaces native ownership; switching back deletes native ownership and starts from the new legacy fragment. Only later legacy re-registrations merge defined fields. Any removed/renamed conditional extension provider may survive `/reload` until explicitly unregistered or the runtime is rebuilt.
- `AgentSession.reload()` throws while a response is streaming or compaction is running. It rebuilds extensions before or after binding but emits `session_start` with reason `reload` only after a prior `bindExtensions()` call, including `bindExtensions({})`. Otherwise initial `session_start` waits for binding. Print and RPC `ctx.reload()` call it directly, so wait for idle first.
- `/reload` refreshes resources/reinitializes extensions, not ordinary dynamic state. Both hosts clear factory caches on reload. Validate the exact distribution used, with a fresh process when package/runtime identity matters.

## Replacement footguns

- Runtime replacement aborts and settles outgoing work, awaits `session_shutdown`, tears down host UI, and disposes before it creates the replacement. If creation fails, rebuild or treat the failure as fatal. A factory failure cannot restore the disposed session; never reuse it.
- On the fork, startup, replacement and reload are exclusive through rebind and `withSession`. A competing replacement returns `{ cancelled: true }` before hooks run. During a transition or exit the TUI ignores a competing reload; SDK, print and RPC reject it. Neither request is queued. On both hosts, serialize your own changes, check cancellation and start new work only on the incoming context.
- **Model runtime:** test both same-instance reuse and fresh instances. On both hosts, installing a different instance retires the previous one via `ModelRuntime.dispose()`; never return it again. Sharing one instance across replacements keeps it live. Test exit during a refresh begun before the switch. For browser login cancellation, select defaults, availability checks and switching Radius gateways, see [auth and model-runtime rules](provider-core-auth.md#auth-and-model-runtime-rules).
- **Outgoing dialogs:** when the fork TUI reloads, replaces the session, or quits, pending `confirm()` resolves to `false` and `select()`, `input()` and `editor()` resolve to `undefined`. A pending `custom()` rejects with an abort error. Clean up in `finally` or the component's `dispose()`; never write late results to the new editor. On official Pi, own cancellation and cleanup rather than relying on teardown to settle a dialog.
- **Queue-only continuation:** on the fork, `Agent.continue("queued")` drains steering before follow-ups even with no history and does nothing if both queues are empty. Official Pi accepts only `Agent.continue()` and can resume the transcript instead. For portable queue-only delivery, keep pending input in the caller and pass it to `Agent.prompt()` once idle; do not enqueue it twice.
- Return immediately after `await ctx.reload()`. Reload has no fresh-context callback.
- Compaction handlers use `reason` and `willRetry` to distinguish manual compaction, threshold auto-compaction, and overflow retry flows; custom compaction and branch-summary provider usage is returned and persisted. See [Compaction prompt and tool state](lifecycle-compaction-restart.md#compaction-prompt-and-tool-state).
- Same-directory session switches may reuse imported modules while still creating fresh extension instances and lifecycle events; per-session mutable state resets from `session_start`, not top-level module initialization.
- **Session reset test:** change session-local state in a saved session. In the same process and directory, run `/new` twice, checking defaults each time and changing the state again between the two. Use `/resume` to reopen the original and verify that only intentionally persisted state returns. After each switch, trigger one action and check that its effect occurs exactly once.
- Capture plain data before `newSession`, `fork` or `switchSession`. After commit, old `ctx` and session-bound `pi` actions and getters are stale, as are captured `SessionManager` objects. Use the `withSession` callback for session-bound follow-up, working only with the fresh context in `withSession(freshCtx)`.
- If committed session replacement or the interactive `/tree` command begins during an active response, Pi owns aborting and persisting active work; programmatic `navigateTree()` (extension `ctx.navigateTree`, RPC, print mode) instead rejects while a run is active, including response streaming or prompt preflight (input hooks or authentication), during compaction or while another navigation is in progress. Both hosts' loops give skipped siblings native `Operation aborted` error results, and a pre-aborted call returns before tool lookup or `beforeToolCall`. Those receipts do not mean the skipped tool ran. Never fabricate tool results on either host; retain the separate quit/abort-ignoring-tool limits above. Preserve legacy saved-session recovery when removing obsolete runtime paths.
- Session replacement into another cwd can trigger project trust again; do not assume trust-gated project resources are loaded until trust resolves, and use `ctx.isProjectTrusted()` when later behavior depends on effective trust.
- Use `runtime.setRebindSession(...)` as the single SDK/RPC binder for extensions and session plumbing. Rebind subscriptions through `runtime.setRebindSession` when `runtime.session` changes: unsubscribe the old ones and subscribe to the replacement. Do not also bind manually after success. Cancellation skips rebind.
- For synchronous host UI teardown, register `runtime.setBeforeSessionInvalidate(...)`. The `setBeforeSessionInvalidate` callback runs before old contexts go stale.
- Session import is treated like session replacement: teardown/rebind happens, cwd override/project trust may matter, and stale session objects are not reused.

## Mode behavior

- `AgentSessionRuntime.takeUnreportedDiagnostics()` returns each replacement or startup diagnostic once. Model-fallback warnings, invalid `models.json`, and `enabledModels`/`--models` warnings (`resolveModelScopeWithDiagnostics`) reach interactive, print, JSON, and RPC modes. `pi.events` handler failures route through normal extension-error reporting and discard late failures after replacement.
- JSON and RPC modes subscribe before binding extensions and run `session_start`/`resources_discover` once so entries appended by `session_start` are observed.
- TUI-only UI checks `ctx.mode === "tui"`.
- Dialog-capable flows check `ctx.hasUI`.
- RPC behavior is checked when extension UI should work through clients; hosts accumulate delta-only `message_update` events, each carrying the latest cumulative `usage`, until authoritative `message_end`, query `get_available_thinking_levels` again after model changes, run direct `bash` through extension `user_bash` policy, and consume `bash_execution_update` when streaming output. Fork `background_command` is checked separately because it bypasses `user_bash` while receiving the default session environment.
- Source-targeted remote clients inspect their exact protocol and distinguish durable discovery metadata from acquired live state. Ordinary published integrations use the supported SDK/RPC contract.
- Print/JSON behavior is explicit.
- Non-interactive automation policy is explicit and not accidentally blocked by UI-only assumptions.
- `--approve/-a`, `--no-approve/-na`, and `defaultProjectTrust` behavior is tested when trust-gated project settings/resources/packages/skills affect the result; context-file behavior is tested separately when relevant.

## Parallelism

- Sibling tool calls may run concurrently.
- `tool_call` does not rely on sibling tool results from the same assistant response.
- Queue the entire read-modify-write window. Use `withFileMutationQueue()` for one file, or the fork’s `withFileMutationQueues()` to reserve a set atomically. These are process-local, not transactions. Preserve missing-path/symlink safeguards. See [execution behavior](tool-design-checklist.md#execution-behavior) for the official path.
- `executionMode: "sequential"` serializes the entire sibling-call batch in source order when any sibling is sequential; use it only for a truly shared state machine. Detached extension jobs still need explicit ownership and cancellation.
- Independent resources use keyed queues where finer-grained concurrency matters.
