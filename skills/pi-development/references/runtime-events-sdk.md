# Runtime: SDK, events, prompts, and steering

## SDK background work

Fork: `AgentSession.getBackgroundWork()`<!-- fork-only --> (`await session.getBackgroundWork()`) returns `{ id, description, cancel, survivesRestart? }[]` for work that will message this session. Non-cancelled `ctx.runInBackground()` stays listed from dispatch through message acceptance. After delivering pending directory instructions, Pi rechecks disposal/abort before recording completion. Manual compaction interrupts foreground work but keeps these runs, deferring delivery until exit; `session.abort()` cancels them. Completion-triggered turns are foreground; another completion can commit and steer before they answer. Empty work doesn't prove idle.

Native run cancellation aborts, joins, removes and suppresses completion. Detached `background_command` cancellation only requests it. Jobs list with `survivesRestart: true` until acknowledged, except after shutdown/monitor failure or during another process's delivery ownership. See [CLI job status, monitoring, cancellation and retention](runtime-cli-rpc-durable.md#cli-profiles-and-terminal-resume).

Do not wait for a second notice after a recorded completion or a direct terminal job result. A successful foreground `codemode` script also acknowledges a finished job when it shows the complete, unchanged raw `status` or `cancel` reply for that ID. Parsing it silently, summarizing it, or truncating or replacing the result block leaves automatic delivery in place. The acknowledgment survives resume. See `docs/background-command.md`.

The fork's `background_command` resolves relative `cwd` against the active [execution working directory](runtime-extensions.md#execution-working-directory). If a recognized standalone directory owner is loaded but does not answer its event-bus request, Pi refuses to start the job rather than falling back to the project directory. On official Pi, use the foreground or owned-runner path below and pass the intended directory explicitly.

Extensions answer the read-only `background_work`<!-- fork-only --> event via `pi.on("background_work", () => ({ work: [...] }))`, even during streaming and working-session saves. Report from start through message acceptance only for work that will message this session. Optional `survivesRestart`<!-- fork-only --> on `BackgroundWork`<!-- fork-only --> items defaults to `false` (postpones `restartWhenStale`); set true only for external work with guaranteed delivery after managed restart. Throwing handlers contribute nothing without dropping others. Background tool runs need no handler. See `src/core/{background-work,agent-session}.ts`, `src/core/extensions/runner.ts`, `src/extensions/background-command/index.ts`.

A fork SDK host that owns all external input can wait through completion:

```typescript
await session.prompt(text);
for (;;) {
  await session.waitForIdle();
  const work = await session.getBackgroundWork();
  if (session.isIdle && !session.isSettling && work.length === 0) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
const finalText = session.getLastAssistantText();
```

On both hosts, `/copy`, `getLastAssistantText()` and RPC `get_last_assistant_text` can look past textless failed, aborted or tool-only messages. A normal stop without any text blocks ends the search with no answer. The fork also skips invisible blocks and looks past replies with only invisible text. To test assistant output on the fork, prefer `hasVisibleText(text)`<!-- fork-only --> from `@earendil-works/pi-tui` over `.trim()`: a non-whitespace grapheme must occupy terminal cells after removing control sequences. Official Pi uses trimmed text for the SDK lookup. Inspect the latest assistant message and stop reason to determine whether the turn succeeded.

Check `isIdle` and `isSettling`<!-- fork-only --> immediately after querying, no intervening `await`. Settlement can enqueue work while idle. `ctx.hasPendingMessages()` isn't idle: official counts only session prompt queue; fork `AgentSession.hasPendingMessages` also counts submitted steering, extension-queued agent steer/follow-ups, deferred custom messages and unstarted deferred settlement actions. Running actions can trigger settlement but don't count themselves. Await host prompts before exit; unreported extension messages and new host input aren't listed. Neither host's `waitForIdle()` alone waits for detached work.

Fork text print tracks this invocation's latest assistant `message_end` even after context-only messages or failed overflow recovery. One-shot print/JSON can exit early, cancelling unfinished background Codemode scripts without results or writes. Use foreground unless host waits. Waiting hosts can set `hostWaits: true`<!-- fork-only --> on `createCodemodeExtension()` and `createBackgroundCommandExtension()` (`createBackgroundCommandExtension({ hostWaits: true })`<!-- fork-only -->) to suppress respective guidance; flag doesn't wait. On current Fitch Pi, an SDK host that exclusively owns a session and starts its jobs only through that extension (for example, a dedicated child worker) can also pass `sessionOwnership: "exclusive"`<!-- fork-only --> to `createBackgroundCommandExtension()`: the monitor still discovers existing jobs on bind and watches unfinished or unacknowledged work, without keeping an idle storage watch for other owners. Leave `sessionOwnership` unset (default `"shared"`) for main or shared sessions where another process can start jobs; older fork builds ignore it and keep the shared watch.

Fork `background_command` survives exit and can wake idle sessions. Do independent work or end turn; don't sleep or poll logs. Inspect progress once via `status` with ID. Without print/JSON waiting, use foreground bash or report pending ID/log path and resume later.

Official Pi lacks method and event. Return foreground results or own a host/extension registry with cancellation and lifetime policy. Wait for each completion message to record, triggered runs to settle and local idle before exit. Durable jobs need a persisted runner and delivery mechanism.

## Lifecycle and state

Cover trust before protected project inputs, startup/`/reload`, `/new`, `/resume`, `/fork`, `/clone`, `/tree`, compaction and branch summaries, model/thinking changes, interactive/RPC/JSON/print, SDK replacement and `AgentSessionRuntime.importFromJsonl()`. New session cwd can require new trust. `change_dir` doesn't reload project resources or change trust but may add fork [directory instructions](runtime-extensions.md#directory-instructions).

- Reconstruct module state in factories/session hooks: same-directory switches can reuse imports but keep fresh instances and lifecycle events.
- Store branch tool state in result `details`; keep nested-model `Usage` in top-level `usage` for totals. Persist non-model state with `pi.appendEntry(customType, data)` and interactive-only transcript UI with `pi.registerEntryRenderer()`.
- Rehydrate from `ctx.sessionManager.getBranch()` in `session_start`; handle `session_tree` when branch navigation changes meaning and `session_info_changed` when the displayed session name drives UI/state.
- Inspect low-level runs via `agent_end`. After retries, compaction/summarization retries and queued continuations, `agent_before_settle` handles final actions; `agent_settled` is notification-only. Use it or `AgentSession.waitForIdle()` for local idle (RPC also uses settlement, not `agent_end`). Detached jobs settle separately. Handle `summarization_retry_*` for progress.
- Clean timers, watchers, handles, subprocesses, raw listeners and UI loops in `session_shutdown` and component `dispose()`. See [shutdown disposition](lifecycle-sessions-replacement.md#shutdown-ordering) for managed work. End command handlers after `ctx.reload()`: `await ctx.reload(); return;`.
- Before first assistant response a persisted session file often doesn't exist. Non-root `ctx.fork()` then rejects; skip replacement cleanup and success behavior. Root `position: "before"` can still create a parented session without opening the old file.
- Committed replacement and interactive `/tree` abort and persist active work before switching. Programmatic `navigateTree()` (extension `ctx.navigateTree`, RPC, print) rejects mid-run. [Aborted siblings](runtime-tools-codemode.md#native-tools-and-deferred-tool-discovery) have native `Operation aborted` error results, not execution proof; don't fabricate results. In `withSession` use only fresh replacement context, never captured `ctx`, bound `pi` methods or old `SessionManager`.
- `session_before_compact` and `session_compact` expose `reason` and `willRetry` for summaries, UI and cleanup. Return provider `usage` for custom compaction and branch summaries so full stats persist costs. Fork custom compaction or `turn_end` drafts can opt into provider summary blocks; Pi adds request usage. Read [Provider summary compactions](lifecycle-compaction-restart.md#provider-summary-compactions) before changing retained boundaries/context hooks; keep ordinary custom compaction on official Pi.

**Estimate input before append.** Fitch Pi builds that provide this preview expose it on `agent_start` and `session_compact`. Read it inside the awaited handler, using a structural type with `AgentMessage` from `@earendil-works/pi-agent-core`:

```ts
const { pendingMessages } = event as typeof event & {
  readonly pendingMessages?: readonly AgentMessage[];
};
```

The preview includes the still-unjournaled starting or selected batch and eligible steering, not unselected follow-ups. For a cost estimate, price the [projected context](lifecycle-compaction-restart.md#context-meters) and the preview with the resolved model when available. A defined preview, even if empty, replaces any earlier pending estimate, such as one from `turn_end`. Once messages enter the journal, count them there only. The preview isn't the final payload or proof of dispatch. Use only recorded `usage` for billed totals. Official Pi and compactions outside next-request preparation have no preview on these events; use committed context and normal message events without guessing from queue lengths.

**Threshold-compaction request admission (fork only).** On builds with this hook, register in `session_compact` before the first `await`. It is available for committed foreground threshold cuts, not manual compaction or overflow recovery. Narrow structurally without fork-only named imports:

```ts
// The callback argument matches the fork's CompactedRequestAdmission type.
type ThresholdCompactEvent = SessionCompactEvent & {
  readonly beforeRequest?: (
    handler: (request: {
      readonly pendingMessages: readonly AgentMessage[];
      readonly remainingTokens: number | undefined;
    }) => void,
  ) => void;
};
```

Pi calls each observer once at the next request's final admission in the same run. Earlier steering is already journaled; the snapshot lists eligible unjournaled steering in queue order. The budget estimates room in the resolved physical window after committed context, that steering, and the compaction reserve. It is `undefined` only when the window is unknown. No observer runs if the run ends before admission or the pending media is already known not to fit.

Pi does not await observers. Send string content synchronously with `pi.sendMessage` and `{ deliverAs: "steer" }` to join the same request if the [steering slot](#live-steering) allows. The hook neither starts a request nor selects waiting follow-ups. `pi-subagents` defers reports on an unknown budget until `turn_end` or settlement. Without the hook it uses the earlier fork preview when available. On official Pi, it uses the `turn_end` snapshot for in-run cuts and the starting message's `message_end` for new runs. Manual cuts and overflow retries stay deferred.

**SDK request wrappers.** Forward the request and signal to the session agent's installed `prepareRequest` callback and await its returned context and model. After preflight compaction, Fitch Pi journals staged steering before refreshing SDK middleware and virtual routing. Staged user input can reroute with its attachments, and a different physical window can trigger one more cut. At final admission the prepared middleware result and route are pinned: later eligible steering joins the prepared request without rerunning either. Pi saves only the final router state. Official Pi keeps its chosen route through compaction.

**Custom messages after abort (fork only).** On supported builds, Fitch Pi takes a snapshot before the first `agent_settled` handler runs. It includes custom messages in steering and follow-ups (including restored selections), plus messages held for manual compaction or the next turn. Read the optional field structurally:

```ts
const { pendingCustomMessages } = event as typeof event & {
  readonly pendingCustomMessages?: readonly { readonly customType: string; readonly details?: unknown }[];
};
```

An empty array means Pi holds none at that boundary; an absent field means normal settlement or no support. Narrow `details` before matching your own notice IDs and check journal receipts separately. The snapshot is neither a delivery receipt nor a Stop reason, and isn't exposed to SDK session subscribers or RPC clients.

When Escape stops the TUI run, editor recovery only reclaims human input. `pi-subagents` leaves retained reports with Pi. It defers reports it already sent that were withdrawn before journaling, using `pi.sendMessage` with `{ deliverAs: "nextTurn", triggerTurn: false }`. Those reports don't start a turn on Stop, inspection, or same-session reload. They can join the next independently started run. RPC `abort` doesn't clear the queues; `clear_queue` is separate.

On official Pi and older fork builds, `pi-subagents` can only infer withdrawal for already admitted reports at a fully empty, stopped `turn_end` boundary. Those hosts don't expose retained identities at settlement, so the extension can't reliably distinguish a report withdrawn after `turn_end` from one Pi still holds.

## SDK HTTP transport and settings

When an idle editor first contains a prompt (not a slash command or shell input), the fork TUI calls `AgentSession.prewarmForInput()`<!-- fork-only -->. It can resolve credentials and open a direct HTTPS connection without sending a prompt. This is best effort: submission still validates current credentials. On official Pi, submit normally without prewarming.

Fork SDK session requests reread `httpIdleTimeoutMs` and retries, respecting explicit options. Request `fetch` wins except `bedrock-converse-stream`, which rejects `options.fetch` (AWS SDK HTTP handler; Pi omits session wrapper). Otherwise environment proxies precede global `httpProxy`, lowercase HTTP/HTTPS first. Fetches/dispatchers can share policy signatures across sessions. Defaults, matching CLI dispatcher or detected external transport replacement may skip wrapping. Detection compares captured originals, not arbitrary pre-import changes.

`session.reload()` updates policy, not process proxy variables, which may still win. Preserve options/cancellation. Dispatcher header/body idle timers differ from adapter `timeoutMs` and WebSocket connect timeout; disabling idle timers doesn’t remove adapter deadlines. Don’t mutate globals, import private dispatcher builders or invent `createAgentSession({ fetch })` (neither host). See [tagged native versus custom routing](provider-fork-streaming.md#source-verified-fork-provider-additions).

**Official Pi.** CLI applies `httpIdleTimeoutMs` to process transport at launch; configure and relaunch. Embedded SDK: own idle-monitoring or dispatcher-backed `ProviderRequestOptions.fetch` preserving cancellation, callbacks and options. Inject in native provider `stream` and `streamSimple`, delegating to bundled API. Use `createProvider({ models, auth, api })`, `ModelRuntime.registerNativeProvider()` and `createAgentSession({ modelRuntime, settingsManager, ... })` or `pi.registerProvider(provider)`; lazy concrete API factories come from `/compat` under [native loader rules](runtime-extensions.md#native-extension-module-loading). Refresh policy for future requests after reload. Retire only owned transports after use. Response callbacks and visible-text gaps can’t monitor raw-body idle; wrappers can’t extend stricter unowned dispatcher limits. Clean monitors/requests at completion, abort and disposal. Sources: `src/core/{http-dispatcher,sdk,agent-session,model-runtime}.ts`, `src/main.ts`, `packages/ai/src/{types,models,compat}.ts`.

Fork idle warming can survive an equivalent boundary reprojection if the request settings still match. Google implicit-cache APIs skip periodic replay warming. Fork Gemini 4 Developer API can disable writes while retaining reads. See [idle warming](lifecycle-compaction-restart.md#idle-cache-warming-and-boundary-projections).

## SDK runtime replacement

Check emitted interfaces over stale prose. No `continueSession` option. `SettingsManager.create(cwd, agentDir?, options?)` is positional. Resources use `sourceInfo`, not obsolete `source` or location fields.

When embedding pi with `AgentSessionRuntime`:

- `runtime.session` changes after `newSession`, `switchSession`, `fork`, clone, or `importFromJsonl()`.
- Reuse one `ModelRuntime` or create fresh each time. Replacement calls `ModelRuntime.dispose()`, stopping catalog refresh and auth resolution. Never reuse retired instances. Await [shutdown](lifecycle-sessions-replacement.md#shutdown-ordering) for current/retired credential writes and fork media cleanup.
- Subscriptions are session-bound. Unsubscribe and resubscribe before `bindExtensions()` to observe `session_start` appends.
- Use `runtime.setRebindSession(async (session) => ...)` as sole extension/event binder on successful replacement. No manual double binding or rebind on cancellation. JSON/RPC startup also subscribes before single bind.
- `runtime.setBeforeSessionInvalidate(() => ...)` tears down UI synchronously after `session_shutdown` handlers and before contexts expire.
- Replacement disposes old session before creating new runtime. On failure rebuild or exit; no recovery through stale state.
- Bind enabled extensions as at startup. `reload()` rebuilds, emitting `session_start` with `reload` only after prior `bindExtensions()` (even `bindExtensions({})`). Otherwise await first bind event; never synthesize lifecycle events.
- If the host uses `DefaultResourceLoader` directly, pass `reload({ resolveProjectTrust })` when trust-gated project inputs should be considered.
- `SettingsManager.create(cwd, agentDir, { projectTrusted })` requires `cwd` and controls project settings participation. No `create({ cwd, ... })` overload. Global `defaultProjectTrust` decides unresolved fallback.
- `SessionManager.list(cwd)` selects one project’s default directory; `SessionManager.listAll()` all normal projects. A string to `listAll()` selects custom session directory, not cwd.

For [resume summaries and import/export paths](runtime-cli-rpc-durable.md#cli-profiles-and-terminal-resume), distinguish partial rows from hydrated sessions, and active cwd from project cwd. Keep [startup and on-demand context discovery](runtime-extensions.md#directory-instructions) with the host loader.

- For SDK hosts/tests prefer `DefaultResourceLoader`’s `extensionFactories`, `extensionsOverride`, `skillsOverride`, `promptsOverride`, `themesOverride`, `agentsFilesOverride`, `systemPromptOverride` and `appendSystemPromptOverride` over temporary files/custom loaders. Document bypassed discovery. Name inline provenance with `{ name, factory } satisfies InlineExtension`; bare factories remain valid.
- `createAgentSession({ tools })` selects from the registered tools; it loads no extension. An SDK session does not load the CLI's built-in extensions, so it drops `codemode`, `tool_search` or an MCP tool name unless `extensionFactories` has `createCodemodeExtension()`, `createToolSearchExtension()` or `createMcpExtension()`. The fork's `background_command` needs `createBackgroundCommandExtension()`. On the fork, `createAgentSession()` returns one warning in the `diagnostics` array of its result for each such name, including a `+name` entry but not a `*` pattern, a `-name` entry or an excluded tool, and prints it with `console.warn`. `createAgentSessionFromServices()` adds the warning to `services.diagnostics` and prints nothing. The session is still created without the tool. The result of official Pi's `createAgentSession()` has no `diagnostics`, and nothing warns. On both hosts, add the factory, call `session.bindExtensions()`, and confirm the name in `session.getAllTools()` before you rely on the tool. Source: `src/core/{sdk,agent-session-services}.ts`.
- To respect CLI built-in replacement in an SDK host on both hosts, pass replaceable CLI built-ins (`createCodemodeExtension()`, `createToolSearchExtension()`, `createMcpExtension()`) as named `InlineExtension` entries with `builtin: true` and `replaceable: true`. A non-replaceable extension registering a colliding tool, command, or flag (such as `codemode`, `tool_search`, or `/mcp`) then replaces the built-in instead of conflicting or opening duplicate MCP connections, and `-builtin:<name>` and `--no-extensions` apply (`builtin: true` loads after project trust). Leave `replaceable` unset when the host relies on the native extension itself (for example, `background-command` for detached-job recovery). Replaceable factories still run during loading to inspect registrations, so keep them registration-only. Source: `src/core/{extensions/types,resource-loader}.ts`, `src/extensions/index.ts`.
- Call `runtime.takeUnreportedDiagnostics()` at startup and rebind: each current `(type, message)` once per runtime owner. Invalid `models.json` warns in `createAgentSessionServices().diagnostics` after model configuration loads. Report alongside model-fallback and `enabledModels`/`--models` scope diagnostics via UI/stderr, never raw JSON/RPC stdout; no new wire field. `pi.events` failures go to normal extension errors once runner exists; initial factory sink is inert, invalidated runners drop late failures. See `src/core/{agent-session-runtime,agent-session-services}.ts`.
- For SDK TUI package output capture/progress, see [package rules](runtime-extensions.md#package-and-dependency-rules).
- `PromptOptions.preflightResult` reports `"started"`, `"queued"` or `"handled"`, not completion. A rejected prompt does not call it. Handle the prompt promise’s rejection separately.
- `SettingsManager` setters enqueue writes. On both hosts, await `flush()` and report `drainErrors()`; a resolved flush does not guarantee a successful save. On current Fitch Pi, global and project edits can save independently when they target different files. Feature-test `SettingsManager.flushWrites()`<!-- fork-only --> to await both scopes and get unresolved write failures even if diagnostics were drained. Report failed saves before reload can replace unsaved edits with successfully read disk values. On current Fitch Pi, unresolved writes can reject a session replacement before it retires the current session; failures from outgoing shutdown handlers can instead surface in replacement diagnostics. Sources: `src/core/{settings-manager,agent-session-runtime}.ts`.
- `ModelRuntime.create()` restores cached catalogs but performs network refresh only with `allowModelNetwork: true`. `refresh(options?: ModelsRefreshOptions)` reloads `models.json`, rebuilds providers/catalogs, and returns `ModelsRefreshResult`; inspect `aborted` and provider `errors`. Pi interactive/RPC startup triggers a separate background refresh; `/model` uses `refresh()` so edited `models.json` is picked up; print mode, `--list-models`, and ordinary SDK hosts stay cache-only unless they call `refresh()`.
- `setRuntimeApiKey`/`removeRuntimeApiKey` accept `AuthOperationOptions` for cancellation and establish local cached consistency only. Call `refresh({ providers: [providerId], signal })` separately when remote catalog freshness is part of the operation.

## System-prompt construction

**Inspect a run.** Fork `session.getEffectiveSystemPromptOptions()`<!-- fork-only --> and optional `ctx.getEffectiveSystemPromptOptions?.()` on all extension contexts return copies. Narrow structurally against official types. During `before_agent_start` see the chain so far. Reading flushes pending tool selections, exposing updated selection/visibility later in-batch without losing run overrides. Recheck continuations for `selectedTools`, `hiddenTools`, Persistent guidance and `forceSystemPrompt`. Between runs see base inputs, never later message/provider rewrites.

**Edit a run.** On both hosts, mutate `event.systemPromptOptions` in `before_agent_start`, not a snapshot. Only command contexts (including replacements) expose `ctx.getSystemPromptOptions()` for the **base** inputs. Official Pi has no effective-options getter outside the event; use the rendered prompt for later inspection.

Fork coding-agent root exports `buildSystemPrompt`, `buildSystemPromptSections`, `buildSystemPromptState` and type `SystemPromptSections`. Pass native options including `cwd`. Official Pi declares but doesn’t root-export these: access optional builders through loaded module object, not named portable or private imports. Sections include unwrapped `preamble` and tagged entries. State returns opaque `forceSystemPrompt` content without sections, else empty content plus sections. Text renders state; sections alone ignore forced replacement. No session mutation or extension actions.

**Official path:** edit `before_agent_start` `event.systemPromptOptions.sections`; read `event.systemPrompt` or `ctx.getSystemPrompt()`. SDK hosts pass `DefaultResourceLoader` with system/append inputs or overrides to `createAgentSession` preserving settings, trust and resources, then read `session.systemPrompt`. Shared pi-ai `getSystemMessageText` renders owned `SystemMessage` content/sections. No public no-session native default builder; report that requirement instead of deep importing. See `src/{index,core/system-prompt,core/resource-loader,core/agent-session}.ts` and `packages/ai/src/utils/text.ts`.

**Default sections.**

- Both hosts render optional `BuildSystemPromptOptions.model` (`SystemPromptModel`: `id`, `name`, `provider`; `Model<Api>` qualifies) in `<model>`. After switching read `event.systemPromptOptions.model` at next `before_agent_start`. Unless fully replaced, `event.systemPrompt` and `ctx.getSystemPrompt()` include the section. Edit sections, not cached prompts naming stale models. Identity edits don’t select a model.
- Fork `systemPromptOptions.host` exposes static `<host>` directly after `<cwd>`: OS/release, CPU architecture, shell basename and Node version via `resolveHostEnvironmentInfo()`<!-- fork-only --> (injectable via `BuildSystemPromptOptions.host` with `HostEnvironmentInfo`<!-- fork-only -->; neither root-exported). Official Pi emits `<cwd>` without `<host>`; avoid that dependency or add a custom section. The fork’s native working-session snapshot accepts the optional model identity under `prompt.model`; it is prompt state, not the saved model selection. Sources: `src/core/{system-prompt,agent-session,working-session}.ts`, `src/core/extensions/runner.ts`.
- The fork includes `<model_guidance>` in every default prompt, even without a model identity, and omits the generic “Be concise in your responses” rule. To override it in `before_agent_start`, set `event.systemPromptOptions.sections["model_guidance"]` to your own text. The fork leaves `customPrompt` untouched. Official Pi doesn't add this section by default. Both support model-conditional extension sections through `before_agent_start`.

## Live steering

On the fork, busy input steers by default. Coding-agent sessions and standalone `Agent` default to `steeringMode: "all"`: pending steers are selected together in admission order at the next eligible boundary. `followUpMode` still defaults to `"one-at-a-time"`; explicit follow-ups, including Alt+Enter in the TUI, wait for the active run to finish. [Eligible OpenAI and Cloudflare GPT-6 Responses WebSockets](provider-fork-streaming.md#responses-websockets-and-live-steering) can redirect generation after the current output item. Neither steering nor follow-up cancels tools.

**Steering during compaction:** With `steeringMode: "all"`, current Fitch Pi includes steering accepted during awaited compaction and turn preparation before request admission in the next request after the cut, after any input already selected. In `"one-at-a-time"` mode, a selected follow-up claims the same single input slot at startup as between turns, so later steering waits once queued input has that slot. Follow-ups keep their usual delivery boundary.

**Extension opt-in:** active listeners for `message_end`, `context`, `context_with_system` or `before_provider_request` keep steering queued unless **every** subscribing factory opts in. Set `ExtensionFactory.supportsLiveSteering`<!-- fork-only --> on the function Pi actually loads: `export default Object.assign(factory, { supportsLiveSteering: true as const })`. Only opt in if the update can inherit the current context and settings. Use `input` to transform user prompts before submission. Media checks still run. Context and payload hooks do not run again for the update; a `message_end` rewrite cannot change what the provider already received. See `docs/extensions.md#live-steering`<!-- fork-only -->.

- **Commit:** the previous assistant’s `message_end`, each committed user message’s `message_start` and `message_end`, then the next assistant’s `message_start` can all occur within one turn. Observe each message, including an empty interrupted reply. `turn_end` carries the final assistant and its tool results. Keep message order and replay metadata intact.
- **Editing and abort:** `session.getSubmittedSteeringPrompts()`<!-- fork-only --> lists sent, uncommitted input separately from [editable queues](tui-input-mouse.md#editor-shortcuts-autocomplete-and-raw-input). Neither queue clearing nor RPC `clear_queue` retracts sent or already-selected request input, and fork `session.clearQueue()` reports only cleared editable prompts. Stop skips the next request and returns selected, unjournaled steering or follow-ups to the front of their queues; rejected or uncommitted live input also returns ahead of newer input. Use the `session.abort()` callback to recover only submissions actually restored after settlement. Filter it to human origins for editor recovery.
- **Standalone Agent:** `Agent.steer()` offers user batches according to `steeringMode` (one at a time or all). With `transformContext` or `onPayload`, a standalone fork agent defaults to queueing unless its **instance** callback `agent.canSteer`<!-- fork-only --> returns true. This checks hook compatibility, not transport support. `agent.prepareSteering`<!-- fork-only --> can prepare a copy for delivery or return `undefined` to keep the batch queued. `agent.submittedSteering`<!-- fork-only --> holds original sent messages; `agent.getQueuedMessages()`<!-- fork-only --> returns editable ones. `agent.hasQueuedMessages()` includes both; `session.pendingMessageCount` counts queued prompts, not sent ones. `agent.onSteeringChange`<!-- fork-only --> reports sent or restored original messages, not commit. Use `message_end` to observe commit.
- **Custom loops:** `AgentLoopConfig.getSteering`<!-- fork-only --> binds a request to a live queue and a `commit(input)` callback that maps the exact submitted batch back to local messages. Keep `getSteeringMessages()` for ordinary queued delivery. Prefer the Agent’s built-in queue.
- **Official Pi:** steering and follow-ups both default to `"one-at-a-time"`. Choose `steer()` or `followUp()` explicitly, and set `steeringMode: "all"` if you want batches. Don't assume input queued during compaction joins an already-selected batch. Official Pi ignores the factory property. Keep editable drafts in the caller and use normal message events; there is no live submission state.

## Events and mutation

Only the fork accepts a third argument to `pi.on` for these subscriptions:

- `pi.on("message_update", handler, { assistantMessageEventTypes })` matches `event.assistantMessageEvent.type` against `assistantMessageEventTypes`<!-- fork-only -->, for example `["toolcall_start", "toolcall_end"]`.
- `pi.on("provider_stream_event", handler, { providers: ["anthropic"] })` matches `event.provider` against exact provider IDs. For either stream filter, omitting the list or passing `[]` receives all events. Pi skips creating an extension context when no subscription matches.
- `pi.on("context_with_system", handler, { readOnly: true })` gives the handler a deeply readonly `ReadonlyContextWithSystemEvent`<!-- fork-only -->. Never mutate `event.messages` or anything reachable from it, even after returning. To change the request, return `{ messages }` with a new array, copying only the entries and nested objects you change. Pi skips the deep copy only when every `context_with_system` handler opts in and there are no `context` listeners.

On official Pi, use `pi.on(event, handler)` for all three. Filter inside each stream handler and return `{ messages }` from `context_with_system` for request-local changes.

- Pi exports `AgentSessionEvent`, `AgentSessionEventListener`, and concrete agent/message/tool-execution lifecycle event types from the package root. Import them instead of copying event unions from prose docs.
- `input` runs after extension commands are checked and before skill/template expansion. Transforms chain; `handled` short-circuits.
- `context` excludes system messages; Pi restores prompt/tool declarations. `context_with_system` owns all output: keep leading declaration at index zero and later tool updates in place. Fork ordinary compaction can add a second, tool-only system message; never fold them. With a provider summary, preserve the head, prefix tool changes, retained messages and any window boundary before `compactionSummary`: changing `context` list or forcing prompts falls back to text, losing kept thinking. Official compaction checkpoints store all tool state in first message. See [tool state](lifecycle-compaction-restart.md#compaction-prompt-and-tool-state) and [provider summaries](lifecycle-compaction-restart.md#provider-summary-compactions). Append and refresh through `SessionManager` for future provider context, never assign agent arrays.
- Keep full replacement text in `SystemMessage.sections` for replay/compaction. Official renders full changed sections. Fork inline updates to generated `tools`/`rules` can show only inserted bullets for insertion-only changes. Pass original system messages unchanged through `context_with_system`: both exact previous section and recorded offsets (zero-based UTF-16 units in new text) are required, else full section. See `docs/session-format.md`.
- `before_provider_headers` mutates assembled `ProviderHeaders` in place: string adds/replaces, `null` removes. `ModelRegistry.getApiKeyAndHeaders()` preserves `string | null`; forward nulls intact. Returns ignored; internal retries reuse headers without rerunning hook. Don’t log auth or drop required auth/transport headers.
- `before_provider_request` mutates provider payloads after serialization; these changes are not reflected by `ctx.getSystemPrompt()`. Responses WebSockets and Anthropic threads can reduce the full payload after this hook. On the fork, Google Interactions can already present previous_interaction_id and just the delta. If a rewrite invalidates chaining, Pi can run the hook again on full history.
- `after_provider_response` observes HTTP status and available headers (including 4xx/5xx and retries), possibly repeatedly, before consuming successful streams. Coverage varies by adapter. Google failures: official empty headers, fork captured HTTP headers. Not for SSE stream errors or WebSocket events. See `docs/extensions.md#after_provider_response`.
- Read-only `provider_stream_event` and underlying `onProviderStreamEvent` expose adapter-emitted raw chunks. Fork SDK [prompt progress](provider-fork-streaming.md#source-verified-fork-provider-additions) is session-bound, not extension or JSON/RPC; check capability, prefill request, resubscription and cleanup. Official uses shared raw path and supported sampling options.
- `tool_call` can block and may mutate `event.input`; no revalidation runs after mutation. Blocked handlers may also return `{ block: true, terminate: true }`: termination applies to the blocked call, and the automatic follow-up model turn is skipped only when every finalized batch result terminates.
- `tool_result` can patch `content`, `structuredContent`, `details`, `isError`, or top-level `usage`; handlers chain in load order. Replacing `content` without replacing `structuredContent` drops the previous structured value. Preserve existing usage when patching. For a package's own tool, the house rule is to return `isError` from `execute`; see [Errors](house-conventions-tool-contract.md#errors).
- Use public `tool_result` and request-local context hooks for their actual boundaries; do not retain the dropped fork live-result event.
- `message_end` replacements must keep the same role; dispatch precedes append, so don't expect the message in the branch yet. `turn_end` drafts commit after all handlers: preserve accumulated `event.entries`, use persisted entry IDs, and continue only with runnable preview/queued input. Use `context_edit` for durable omission/replacement and retain-none compaction for rollover, not private agent-state rewrites.
- On the fork, give a custom follow-up a unique `followUpKey`<!-- fork-only --> within its `customType`. If a direct tool result shows the complete notice, keep its persisted ID from `toolResultEntryIds`. At the next `turn_end`, feature-detect and call `event.acknowledgeFollowUp`<!-- fork-only --> with the type, key and entry ID. Record an inspection receipt only on `true`: Pi removed one matching queued notice after the preceding batch's non-error, single-text result reached a successful stream request unchanged. This checks the transformed transcript, not provider payload rewrites. The extension must verify coverage. On official Pi, keep normal queued delivery; a journal entry alone does not prove submission.
- Low-level fork hosts can inspect `submittedToolResults`<!-- fork-only --> in `finishTurn` and withdraw one queued message by identity with `Agent.removeFollowUp()`<!-- fork-only -->. A `transformContext` that clones messages can associate the originals with their exact copies through the optional third argument. On official Pi, leave the queue intact.
- Config-form provider OAuth `refreshToken(credentials, signal: AbortSignal)` always receives a concrete signal and propagates it to every blocking refresh step.

Use hidden prompt/input/provider mutation deliberately. It is valid power-user functionality, but make the behavior inspectable and bounded. The rules that keep such a hook from breaking the provider cache (same bytes for the same history, fixed positions, new text last, sections not `systemPrompt`) are in [Hooks and the prompt cache](house-conventions-tool-contract.md#hooks-and-the-prompt-cache).

### Extension user-message dispatch

With `expandPromptTemplates: true`, `sendUserMessage` runs registered extension commands and expands skills and templates. It never dispatches TUI built-ins: `/model` can become a chat message. For commands, use [TUI slash command dispatch](tui-input-mouse.md#run-a-slash-command). Context-only `sendMessage({ triggerTurn: false })` isn't steering.

On the fork, `AgentSession.prompt()` and `pi.sendUserMessage()` steer if busy and no delivery mode is supplied. Set `rejectWhenBusy`<!-- fork-only --> to `true` for idle-only prompt submission. For portable code, pass `streamingBehavior` to `prompt()` or `deliverAs` to `sendUserMessage()` when queueing during a run; official Pi requires the mode then.

On both hosts, `pi.sendUserMessage()` returns `void` and dispatches asynchronously without waiting for a model response. On the fork only, `options.onResult` receives `PromptDisposition` or `"rejected"` once when native dispatch is settled, independently of model completion (widen options structurally when compiling against official types; async `AgentSession.sendUserMessage()` and `ReplacedSessionContext.sendUserMessage()` do not take `onResult`):

- `"started"` means Pi started a run; `"queued"` means Pi accepted the input into a steering, follow-up, or compaction queue. Neither guarantees completion.
- `"handled"` means an `input` handler or (with `expandPromptTemplates: true`) an extension command took over, so model input is unconfirmed.
- `"rejected"` means Pi did not submit the input; Pi still reports `send_user_message` extension errors, and errors thrown inside `onResult` are isolated as `send_user_message` errors.
- Sends from `agent_settled` are deferred until `agent_settled` handlers finish, so never wait for `onResult` inside `agent_settled`.

**Official Pi** ignores `onResult` and still accepts or rejects the message without calling back. When no callback arrives, treat delivery as unknown and do not resend automatically. Observe normal lifecycle events (`before_agent_start`, `message_start`, `agent_settled`), or in SDK code observe `PromptOptions.preflightResult` on `AgentSession.prompt()` (the returned promise resolves even for `"handled"` input). Sources: `src/core/{agent-session,extensions/{loader,types}}.ts`, `docs/extensions.md#pisendusermessagecontent-options`.

### Sender identity

On the fork, use pi-ai's `MessageOrigin`<!-- fork-only --> (`{ kind, name? }`) at ingress: pass `origin` in prompt options, on a `pi.sendMessage()` custom message, or in `pi.sendUserMessage()` options. Attribute relayed input to the actual sender, not its user/custom role or queue. Extension sends default to the extension's identity; direct editor input is human, RPC defaults to client, and unattributed CLI startup/print input is unknown.

Pi keeps sender metadata separate from the saved body and transcript, and projects compact labels only for the model. Direct human input stays unprefixed except when it resembles a complete sender wrapper. Preserve the original sender when editing or replaying input; text that looks like a sender label cannot supply authority. On official Pi, use a fixed attribution line in extension-authored custom messages; there is no native sender field.

### Nested tool outcomes

On both hosts, inspect `ToolResultMessage.nestedCalls` on the parent, not separate transcript entries. Each `NestedToolCallRecord` in `calls` has status `ok`, `error` or `unfinished` (still running when the parent finished). `complete: false` can also mean omitted arguments or dropped calls. The optional `error` preview is capped at 500 characters. Do not parse it for outcomes or log result bodies. A script can catch a nested error or fail after a successful call. The fork’s collapsed `codemode` card shows the script failure before nested calls. Optional `details.errorPreview`<!-- fork-only --> holds the first line (up to 500 characters) independently of printed or truncated output.

On the fork, pass `onStart`<!-- fork-only --> in the options to `ctx.executeTool()` to capture the nested call ID synchronously at dispatch, even if you later stop waiting. Correlate by that ID after a Codemode timeout, not by completion order. Long error previews keep both ends, not the full output. On official Pi, observe `tool_execution_start` with `parentToolCallId` and `toolCallId` for live correlation; do not expect a dispatch callback.

The fork adds two optional fields to these records, including those in `details.nestedCalls` on a background run's completion message:

- For `bash` only, `exitCode` is the integer `structuredContent.exit_code` remaining after the final `tool_result` hook, on success or error. Keep zero. A replacement wins; a removed or non-integer code is unknown. Never reconstruct it from pre-hook output.
- For any `error`, `cancelled` records whether the nested call's signal was aborted at completion. A timeout alone or a later abort does not count. `ok` and `unfinished` omit it. Treat a missing flag as unknown, not false.

Official Pi records neither field. For live diagnostics, observe `tool_execution_end` events with `parentToolCallId`. Read `isError` and, for `bash`, check the final `result.structuredContent` for an integer `exit_code`. The event does not give you the signal. If you own the `ctx.executeTool()` call, check the signal you passed when the call settles and keep only the needed outcome facts in the parent's `details`. Otherwise leave cancellation unknown. Sources: `docs/message-types.md#toolresultmessage`, `packages/ai/src/types.ts` and `src/core/{nested-tool-calls,agent-session}.ts`.

## Transcript notices

Record out-of-band model usage with `pi.appendUsage({ kind, provider, model, usage, note })` on `ExtensionAPI` (`note` is optional). The journal entry contributes to session costs and stats without adding a model-context or transcript message. Use it for separate work such as a child session, and do not duplicate usage already carried by a message or tool result. See `docs/extensions.md#piappendusagerecord`.

Where you own a `SettingsManager`, read effective preferences with `getNotices()` and persist one global preference with `setNotice(key, shown)`. In `settings.json`, `notices.cacheMisses` covers significant prompt-cache misses, `notices.cacheWarming` covers warming costs (including historical `cacheWarmMissed` entries saved in fork journals), `notices.compactionCosts` covers compaction and branch-summary costs, and `notices.reasoningDrops` covers dropped provider reasoning. Each defaults to `false`. For cache misses, compare the provider and served model (`responseModel` when present, otherwise `model`); an alias alone need not mean a switch. See `docs/settings.md#model-and-thinking` and `schemas/settings.schema.json`.
