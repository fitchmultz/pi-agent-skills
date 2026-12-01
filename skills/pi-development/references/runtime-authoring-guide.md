# Runtime Authoring Guide

Use for the selected runtime surface after resolving the exact official/fork package and emitted types. Read the matching sections, not every unrelated subsystem. `references/current-version-hazards.md` in the main skill's reference map covers current migrations and distribution differences; implementation/types win over examples.

## Evidence to gather

Before changing runtime code, record:

- each supported target's distribution, version/revision, launcher, exact package root, Node executable, relevant implementation and emitted types, and safe CLI/runtime probes
- crossed changelog entries plus complete relevant docs/examples from that same active package root
- existing extension/package files inspected
- chosen abstraction and rejected alternatives
- validation command or manual flow that proves the feature works

For core runtime work, start with `dist/core/extensions/types.d.ts`, `loader.js`, `runner.js`, `resource-loader.d.ts/js`, and `agent-session-runtime.d.ts`; add the matching tool, session, package, RPC, provider-composer, model-runtime, usage-totals, or settings implementation for the changed surface.

## Extension power model

Pi keeps the core small and expects workflow-specific behavior to live in extensions, skills, prompt templates, and packages. Advanced extensions are first-class, including:

- built-in tool overrides and custom renderers
- remote/sandboxed tool backends
- persistent or interactive shells
- subagents and autonomous follow-up messages
- dynamic tools/providers/tool activation
- input/context/system-prompt/provider-payload rewriting
- custom compaction/tree/session flows
- overlays, games, custom editors, widgets, footers, and message renderers

Do not water down a requested power-user workflow merely because it is capable. Make scope, provenance, lifecycle, cancellation, and non-interactive behavior explicit.

## Abstraction rules

- Skill: instructions only; no runtime hook.
- Prompt template: slash prompt expansion only.
- Command: explicit user action, session/runtime/UI control, reload/session replacement.
- Tool: model-callable structured capability.
- Event hook: observe, block, or mutate lifecycle/tool/context/provider behavior.
- UI/TUI: richer user interaction, rendering, overlays, editor/footer/status/widgets.
- SDK/runtime: another app/process owns pi sessions.
- Package: share/install resources across machines/projects.

Prefer commands for explicit user control paths and tools for model-autonomous capability.

Prompt templates remain the right abstraction for slash prompt expansion. Current templates support positional defaults like `${1:-7}`, all-argument defaults `${@:-default}` / `${ARGUMENTS:-default}`, and `${@:N}` / `${@:N:L}` slicing; do not create extension code just to support optional prompt arguments.

Templates keep apostrophes inside words and unmatched quotes literal. Quotes open only at an argument's start; inside quotes, a backslash escapes the matching quote. Do not add a second parser.

## Project trust model

Project trust is an input-loading gate, not a sandbox and not a per-tool permission system. It controls whether pi loads trust-gated project-local settings/resources/packages/extensions and project `.agents/skills`. Current pi does not trust-gate `AGENTS.md` or `CLAUDE.md` context files; disable them with `--no-context-files` / `noContextFiles` if needed. Do not weaken powerful extension patterns by default just because project trust exists; instead make the extension's authority, provenance, mode behavior, and opt-in scope explicit.

Trust-requiring project inputs are:

- `settings.json`, `extensions`, `skills`, `prompts`, `themes`, `SYSTEM.md`, or `APPEND_SYSTEM.md` under the project config dir (`CONFIG_DIR_NAME`, default `.pi`)
- `.agents/skills` in the current working directory or an ancestor

A bare `.pi` directory is not enough. Trusting a project can load project config resources, missing project packages, project-local extensions, project package-managed extensions, and project `.agents/skills`. Declining trust skips those protected resources. Saved decisions live in `~/.pi/agent/trust.json`; the closest saved current-directory or parent-directory decision applies.

Non-interactive modes (`-p`, `--mode json`, `--mode rpc`) do not prompt. Without a saved decision they use global `defaultProjectTrust`: `"ask"` (default) and `"never"` ignore trust-gated resources, while `"always"` trusts them. `--approve/-a` and `--no-approve/-na` override project trust for one run. `pi config` and package commands use the same trust flow. `/trust` saves a future decision, including an immediate-parent trust option, but does not reload the current session.

The `project_trust` event runs before trust-gated project resources load. User/global extensions, CLI `-e` extensions, and SDK `extensionFactories` participate; trust-gated project extensions do not. A handler returns `{ trusted: "yes" | "no" | "undecided", remember?: boolean }`; the first yes/no decision wins. If all handlers return `undecided`, saved decisions apply, then `defaultProjectTrust` controls whether pi asks, trusts, or declines by default. The trust context is limited to `cwd`, `mode`, `hasUI`, and select/confirm/input/notify UI helpers. Guard prompts with `ctx.hasUI`; in non-UI modes use an explicit policy, preferably risk-on when that matches the developer workflow.

Later extension contexts expose `ctx.isProjectTrusted()`, which reflects the effective trust decision including temporary CLI overrides and defaultProjectTrust, not just saved `trust.json` state. Use it when project-local config or assets should respect pi trust. If an installed/global/CLI/inline extension intentionally treats its own project config as developer-trusted by default, document that risk-on policy and honor explicit opt-outs instead of silently weakening the capability.

## Load and registration lifecycle

Factory-safe operations are:

- `pi.on(...)`
- `pi.registerTool(...)`
- `pi.registerCommand(...)`
- `pi.registerShortcut(...)`
- `pi.registerFlag(...)`
- `pi.registerMessageRenderer(...)` and `pi.registerEntryRenderer(...)`
- `pi.registerProvider(...)` queued behavior, including legacy `(id, config)` and native complete-provider forms; factory-time `unregisterProvider(name)` only cancels pending same-name registrations and cannot remove an existing or built-in provider before core binding
- `pi.getFlag(...)` for registered defaults only; parsed CLI values are applied after resource loading
- `pi.exec(...)`; await it from an async factory only when the result must exist before `session_start`, and count it as startup work

Read `pi.getFlag()` from `session_start`, commands, tools, or events when runtime behavior depends on CLI-provided values.

Session-bound action methods are not initialized during factory load and should run from `session_start`, commands, tools, or events:

- `sendMessage`, `sendUserMessage`, `appendEntry`
- `setSessionName`, `setLabel`
- `getActiveTools`, `getAllTools`, `setActiveTools`, `getCommands`
- model/thinking setters/getters

`registerProvider()` is special: during initial load it queues registrations until the runner binds core services; after binding, register/unregister takes effect immediately. Use an async factory for startup work that must complete before `session_start`, resource discovery, or `pi --list-models`.

## Discovery, load order, and collisions

- Before project trust resolves, user/global extensions, CLI `-e` extensions, and SDK inline factories load; trust-gated project resources are omitted. Context files load later and independently of the trust decision.
- After trust resolves, base resource precedence is project settings entries, project auto-discovery, user settings entries, user auto-discovery, then package resources. Explicit CLI `-e` extensions are prepended and therefore win first-registration collisions; SDK inline factories are appended last.
- Directory discovery is one level deep: direct `.ts/.js`, subdir `index.ts/js`, or package `pi.extensions` entries.
- Cross-extension tool and flag collisions are first-wins. Repeated legacy same-name provider configs merge defined top-level fields in load order, including an empty `models` array, but each fragment validates independently. A native complete-provider registration discards same-id legacy state and replaces prior native ownership; switching back starts fresh from the incoming legacy fragment. Do not mix forms or ownership across extensions unless the order is intentional and tested.
- Same-extension re-registration with the same tool name replaces that extension’s prior definition.
- Commands with duplicate names are all preserved and exposed with numeric suffixes like `/review:1` and `/review:2`.
- Message and entry renderers are first-wins across extensions by `customType`; same-extension re-registration replaces its own renderer.
- Shortcut collisions with reserved app keys are skipped; non-reserved built-in conflicts warn and the extension shortcut can win. Cross-extension shortcut collisions warn and last-wins.

Use `sourceInfo` on tools/commands/resources for provenance rather than guessing from names or paths.

## Native extension module loading

Pi's Jiti/embedded mappings provide the host extension view; they do not unconditionally replace physically resolved native modules. On the fork's Node native-hook path, compiled ESM, dynamic imports and CommonJS helpers can fall back to the exact host-module map when normal resolution reports a missing module. Installed peers win, unrelated errors still fail, and arbitrary package subpaths are not supplied. The hook is not used on Bun or when unavailable. On official Pi, use a validated Jiti-loaded TypeScript/static-import path, or physically resolvable peers for compiled native modules. Qualify the actual shipped form on both hosts.

The fork persists Jiti's transpile cache in the user cache directory. That is not evidence that reload replaced every native imported module; both hosts can retain module state. Use a fresh process when loaded-code or runtime identity matters. Sources: `src/core/extensions/{loader,virtual-modules}.ts`.

## Runtime mutation is allowed

Do not overuse `/reload` as a generic hammer.

Supported dynamic behavior:

- `pi.registerTool()` after startup refreshes tools immediately.
- `pi.setActiveTools()` can switch active built-in/extension/custom tools at runtime. Pi records declaration deltas as system messages before the next provider request, not as fields on a tool result. Verified mid-conversation routes can anchor additions at that point; register all candidates first and keep the loader active. Preserve necessary prompt snippets/guidelines even when their changes invalidate the prefix; measure cache cost rather than trading away required instructions. Addition-only or unsupported routes use the normal removal/redefinition fallback. The fork's separate full-change Completions mode sends definitions inline and true removals as textual notices, not wire undeclarations or permission enforcement; keep native transcript handling and execution/exposure guards. See [Source-verified fork provider additions](provider-model-guide.md#source-verified-fork-provider-additions).
- `registerProvider()` and `unregisterProvider()` take effect immediately after initial binding. `createProvider({ fetchModels })` owns catalog restoration/persistence/publication; return fetched models unchanged. Handwritten native refresh code uses read-only `context.stored` and generation-checked `context.publish({ persist, update })`, never removed `context.store`, and config-form callbacks that only return models remain unchanged. Before binding, unregister only removes pending same-name registrations. After binding, it removes a previously dynamic registration and restores any overridden built-in models; it cannot remove an unregistered built-in provider. Re-registration follows the form-switch/legacy-merge rules above, but `/reload` does not automatically prune a conditional provider whose registration disappeared or changed ids.
- `pi.getCommands()` and `pi.getAllTools()` expose current slash/tool surfaces with provenance.
- Extension contexts expose the current session's resolved model scope through read-only `ctx.scopedModels`. Use it when an extension model UI or action must match `--models`/`enabledModels`; an empty array means there is no scope, not that no models are available.
- Commands/events can send steering/follow-up messages or inject custom messages when that is the workflow. When such a message starts a model response, how it names its sender, and how often it repeats are in [Messages that are not tool results](house-conventions-tool-contract.md#messages-that-are-not-tool-results).

Use `/reload` or `ctx.reload()` for resource refresh and extension reinitialization, not ordinary dynamic state. Both hosts clear factory caches on reload; still use a fresh process when validating package/runtime identity.

## Native tools and deferred tool discovery

Use native `namespace`, `defaultActive`, `exposure`, `prepareLoadout`, output schemas and tool-context `executeTool` when they preserve the required policy (plus optional `callers` on the fork). When `callers` is omitted, direct inactive tools are not callable while codemode/deferred tools are callable whenever registered; setting `callers: ["model"]` or `callers: ["tools"]` on the fork keeps `toolExposure` overrides from widening who may invoke the tool. Changing an unguarded tool's exposure to deferred can widen permissions. Nested tool failures resolve `isError: true`; inspect it and preserve usage exactly once. Content redaction must also preserve or replace structured content safely.

**Tool selection.** On the fork, a `-name` entry in `defaultTools` or a modifier-only `--tools`/SDK `tools` list suppresses registration-time activation of default-active extension and SDK tools, including late registrations. Settings modifiers apply before invocation modifiers, so `--tools +name` can add a tool removed by the setting. A plain `defaultTools` list still leaves other default-active extension tools enabled. Plain `--tools`, `--no-tools`, and `--no-builtin-tools` override the setting, including its negative entries. For example, use `"defaultTools": ["-background_command"]` to disable the fork's tool, or `"extensions": ["-builtin:background-command"]` to disable its extension and completion monitor.

This is selection, not a permission boundary: the tool remains registered, `pi.setActiveTools()` can enable it, and registered `codemode`/`deferred` tools remain callable through scripts and loadable through `tool_search`. To make a tool unreachable, use `hidden` exposure or exclude it. Resume and tree navigation restore recorded declarations. Negative entries suppress automatic activation of previously unmentioned extension tools, not a tool recorded as active; invocation modifiers also apply to the initial resumed loadout. Reload preserves active tools and enables newly configured defaults: removing a negative setting entry can enable its tool, but adding one does not turn off a tool already on.

**Official Pi:** do not rely on negative selection entries to suppress default-active extension/SDK registration. For exclusion, launch with `--exclude-tools tool_name` or pass SDK `excludeTools: ["tool_name"]`; exclusions cover MCP tools and prevent registration, including late registrations and reload. For a tool that should stay registered but initially inactive, register it with `defaultActive: false` and activate it explicitly when wanted. Sources on both hosts: `src/core/{agent-session,settings-manager,sdk}.ts`.

On both hosts, deactivating only a newly registered tool outside the restored loadout preserves pending restored tools, including MCP tools still connecting; removing a restored-loadout member or requesting an empty loadout clears them. On the fork, this also holds for native working-session restore.

`ReadOperations.createReadStream` is optional and streams a file in chunks. Grep always runs local ripgrep and takes context lines from it; it never calls `GrepOperations.readFile`, which remains only as an optional, deprecated field. Override `execute()` for remote search. Grep globs are relative to the supplied search path.

On both hosts, `find` path patterns are relative to its search directory: `src/*.ts` matches `src/a.ts`, not `pkg/src/a.ts`; use `**/src/*.ts` for any depth. Basename patterns such as `*.ts` match at any depth, and leading `./` is accepted. On the fork, `grep` and `find` also exclude `.git` directories and git worktree/submodule `.git` pointer files by default under `--hidden` (`rg --glob '!.git'` appended after caller globs, `fd --exclude .git`, and `**/.git`/`**/.git/**` in custom `FindOperations.glob` ignores), unless `path` explicitly targets `.git` or `glob`/`pattern` contains a literal `.git` segment; `.github`, `.gitignore`, `.gitconfig`, `.gitkeep`, and `foo.git` remain searchable. Official Pi does not add that automatic `.git` exclusion under `--hidden`, so pass an explicit exclusion glob or ignore rule when matching fork behavior matters. Sources: `src/core/tools/{find,grep,path-utils}.ts`.

Optional tools use native `exposure: "deferred"` on both hosts: they stay out of the prompt until `tool_search` loads them, and codemode calls them whenever they are registered. Both hosts register `tool_search` inactive. An extension that registers deferred tools activates a registered `tool_search` that declares `reachesTools` and warns once through `ctx.ui.notify` when neither `tool_search` nor codemode is active, as Pi's own MCP extension does (`ensureDiscoveryActive` in `src/extensions/mcp/index.ts`). Also repeat that check at `session_tree`, because tree navigation restores the branch's recorded tools first, and skip activation when the branch recorded removing `tool_search`; the MCP extension does neither. Instruction groups (`discover_tools`, `pi:instruction-groups`, `builtin:instruction-groups`) and `pi.refreshTools()` no longer exist on either host; do not register groups, call either, or build a custom resolver, settings inventory or activation journal. Read the exposure in effect from `pi.getAllTools()` or from the `selectedTools` and `hiddenTools` of `before_agent_start`, not from what the package registered. On the fork, `toolExposure` in `settings.json` replaces the registered exposure by exact name or `*` pattern; see the rules below. Which exposure a tool registers with is in [Exposure](house-conventions-tool-contract.md#exposure).

On the fork, an exact `toolExposure` name wins over patterns, and the first matching pattern wins. Project entries replace the same user keys and project patterns precede user patterns. The five values are `direct`, `model-only`, `codemode`, `deferred`, and `hidden`; a registered `hidden` tool stays hidden, `model-only` still blocks nested tool calls, and `toolExposure` never grants callers absent from `ToolDefinition.callers` (`["model"]`, `["tools"]`, `["model", "tools"]`, or `[]`, reported on `ToolInfo.callers`). A settings entry wins over an MCP server's entry. Pi does not activate an indirect tool for this setting: configure `"defaultTools": ["+tool_search"]` or keep codemode active. Pi warns once per start/reload when the setting leaves an inactive tool without an active route permitted by its `callers` policy. Resume keeps recorded declarations whose `callers` still allow the model, and reload keeps declared tools unless hidden, disallowed for model callers, or no longer eligible under MCP CLI selection. A built-in default explicitly named by `defaultTools` stays declared even when deferred unless its `callers` exclude the model; remove it from the selection too. A plain `--tools` selection and `--exclude-tools` still exclude tools; an unnamed MCP tool is never directly declared, and only eligible `codemode`/`deferred` tools can be discovered by search. On official Pi, the registering extension chooses `exposure` and `defaultActive`, MCP users can choose per-server `toolExposure` in `mcp.json`, and there is no `callers` field or general settings override: use `exposure: "model-only"` for model-only tools, `exposure: "codemode"`/`"deferred"` without activating for script-callable tools, or `excludeTools`/`hidden` to block all callers. To defer an extension tool on both hosts, register it deferred and provide the discovery path above.

For a fork SDK session's process-only exposure override, load first, then call `services.settingsManager.applyOverrides({ toolExposure: { tool_name: "deferred" } })` between `createAgentSessionServices()` and `createAgentSessionFromServices()`. With your own loader, apply after its `reload()`. Reload drops `applyOverrides()` changes, including with in-memory storage; seed an in-memory child with `SettingsManager.inMemory(initialSettings)` or reapply overrides after reload. A native working session restores its effective settings. The fork's SDK prose says in-memory overrides survive, but `src/core/settings-manager.ts` reconstructs them from storage on reload; the implementation wins. Do not write user settings to configure one child. On official Pi, construct that child's tool definitions with the desired exposure before creating its session.

On the fork, `skillExposure`<!-- fork-only --> in `settings.json` (`"direct"` or `"manual"` by exact skill name or `*` pattern; `SettingsManager.getSkillExposure()`<!-- fork-only -->, `docs/settings.md#skill-exposure`<!-- fork-only -->) follows the same global -> project -> `applyOverrides()` precedence to control which discovered skills appear in `<available_skills>` without mutating `ResourceLoader`. `"manual"` hides a skill from the prompt while keeping `/skill:<name>` expansion and autocomplete available; `"direct"` overrides frontmatter `disable-model-invocation: true`. The fork's `formatSkillsForPrompt()` also compacts two or more skills sharing a `<root>/<name>/SKILL.md` or `<root>/<name>.md` directory or flat root under a `[<root>/...]` header while keeping singletons and full descriptions inline. Official Pi has no `skillExposure` setting and renders each visible skill as an individual `<skill>` block governed only by frontmatter `disable-model-invocation`. Sources: `src/core/{settings-manager,skills,system-prompt}.ts`.

On the fork, `tool_search` loads good matches rather than every shared word: an explicitly named tool, every query word in its name/description/parameters or server name, or more than half with at least one in a tool/server name. Server descriptions/instructions rank but do not establish a good match. Otherwise it lists closest tools without loading; search an exact returned name next. A query recognized by the native parser as names-only loads no unrelated alternatives, including for active direct, hidden or deselected builtin names; results distinguish already active, unavailable and unregistered tools. Whole-query names/suffixes and recognized underscore/`+` name words use that path; bare multiword `read write` can remain descriptive and load other strong matches. `+word` requires the word in the tool or server name, also for codemode `searchTools()`; the native query parameter now advertises this syntax for similarly named servers. This hint is neither authorization nor a guarantee that the model uses it. Routing follows `ToolDefinition.callers`: model-only matches load directly on every model; tools-only matches return inline TypeScript `codemode` declarations when `codemode` is active (and report unavailable otherwise); when both routes are available, `getMidConvoToolSupport` is `"none"` (such as Gemini 4 and Bedrock), and `codemode` is active, `tool_search` keeps direct tool declarations frozen to preserve the prompt-cache prefix and returns inline `codemode` declarations instead of mutating active tools (falling back to normal activation when `codemode` is inactive). Tools loaded by `tool_search` stay declared on the branch until a compaction or context rollover prunes idle ones back to `deferred` (unused in the previous window and unreferenced in the retained tail, or all search-loaded tools on retain-none resets; see [Compaction prompt and tool state](lifecycle-checklist.md#compaction-prompt-and-tool-state)). On official Pi, search can load weaker matches, `+` has no required-name semantics, matched deferred tools always activate directly, and loaded tools remain declared across compactions; use a fully qualified unique name with `limit: 1` and inspect matches/active tools. For codemode lookup, both hosts accept an explicit `namespace` option: lookup does not activate declarations. Call known active tools directly and keep authorization in the tool. Source: `src/extensions/tool-search/tool.ts`, `src/extensions/codemode/execute.ts`, `src/core/{agent-session,session-manager,tool-callers}.ts`.

Inside fork codemode, unless a callable tool maps to the script identifier `tool_search`, `tools.tool_search({ query, limit?, namespace? })` is an alias for `searchTools(query, { limit, namespace })`: ranked name/description lookup only, with no model-declaration activation. The directly invoked `tool_search` (`callers: ["model"]`) still loads deferred matches. Scripts that try to invoke a known model-only or inactive direct tool receive a specific `nonCallable` reason instead of a generic missing-tool message, while those names stay out of `ALL_TOOLS` and `searchTools()`. Official Pi uses shared `searchTools()` and its explicit `namespace` option, not the alias or `nonCallable` diagnostics.

For an explicit custom MCP host on either distribution, use the `@earendil-works/pi-mcp` root's shared `createMcpToolName`, `mcpNamespace`, and `mcpServerSummary` (first line of trimmed configured description, falling back to trimmed initialize instructions), not a custom alias/namespace resolver. They are `@earendil-works/pi-mcp` exports, not coding-agent root exports, and change neither exposure nor authority. Ordinary extensions using `createMcpExtension()` need no extra companion import.

Put always-needed operating guidance for a tool in its `promptGuidelines`: Pi includes them only while the tool is declared. Use a short prompt section only when guidelines cannot hold the text, set it in `before_agent_start` only while `selectedTools` has the tool and `hiddenTools` does not, and keep detailed instructions in docs the agent reads on demand. Native tool search, provider search and an MCP gateway do not guarantee instructions were read before effects, including same-batch calls. Keep integration guards, approval, cancellation and job recovery in the tools themselves; validate discovery/execution, explicit restrictions, late registration, resume/tree/compaction/reload/model changes against the real selected host. Compare task outcomes and cumulative cost, not only initial tokens.

## Optional subagents overseer

`@fitchmultz/pi-subagents` owns `delegate`, `agent_runs` and `intercom`; these are not core Pi tools. Its opt-in overseer works through shared host APIs. Read the installed companion's [reference](https://github.com/fitchmultz/pi-subagents/blob/main/docs/reference.md) and discover the current schemas/mode before use; do not invent another overseer tool or make this mode mandatory for ordinary delegation.

- **Defaults and targets:** overseer off, child model `inherit`, judge `auto`; delegation defaults to fresh context. `/overseer`, `/overseer-model` and `/overseer-judge` control the companion's branch state. Preserve explicit child cwd/model/thinking and saved-continuation targets without global model/auth changes. The strict public schemas expose `agent_runs` actions `list`, `inspect`, `continue` and `stop`, not contracts, amendments or review actions.
- **Assignments and read-only children:** supply a complete plain-language task, constraints, non-goals and stop boundary; no file-glob contract is required. `readOnly: true` blocks five recognized file-editing tools, not shell/custom-tool effects. Read-only children skip diff-based shape, skeptic and final-diff checkpoints; tool-error checkpoints can still occur. Working-tree snapshots are observations, not process attribution or complete filesystem coverage; use separate worktrees for concurrent writers.
- **Checkpoint ordering:** inspect the actual escalation and diff: early shape, grounded skeptic, repeated finalized tool errors, or final changed-diff checkpoint. On an open pause, `agent_runs` continue with the run ID and no prompt approves/resumes; include a prompt to deliver corrections before the next child model request. Answered checkpoints advance the working-tree watermark. The final changed-diff pause happens before settlement; corrections there request another child turn. Neither a checkpoint response nor a completion receipt proves verification or independent review; a stop receipt does not prove process exit. `intercom` claim still sets or clears a non-waking working-status note.
- **Judges and failures:** skeptics use available chat models through shared `modelRegistry.streamSimple`, not typed-classifier adapters. Auto tries the companion's available preferred models (including Gemini 4 Hydrogen as a fallback); an explicit judge is not substituted. Child findings must be grounded in changed files and their diff excerpts: blocking findings pause, while non-blocking findings produce notes. Child judge unavailability is recorded and structural checkpoints continue. Parent judge unavailability skips that check, warns when UI is available and leaves the proposed call unblocked. Neither failure mode manufactures approval or a proven violation. Official Pi uses the same companion and available supported chat models; no fork-only Google Decisions or gateway classifier is required.
- **Owner authority:** overseen launches snapshot the chronological owner conversation; deliver later task-owner guidance explicitly. Parent checks cover delegation, prompted continuation and recognized high-impact bash commands. Owner chat and completed, non-cancelled/non-timeout `ask_question` answers supply authority; preceding assistant prompts and bounded recent parent updates supply context only. Newer owner decisions supersede earlier ones. Contradiction/dropped-constraint findings need grounded owner and action quotations; protection-bypass findings may omit the owner quotation but still require a real bypass flag in the action. This model-backed check is not an OS sandbox or a universal authorization guard.
- **Fork-context declarations:** when a `context: "fork"` child's model lacks full cache-preserving tool changes, the companion keeps inherited `delegate`/`agent_runs` declarations but still blocks child calls to them. Explicit `subagents.toolExposure` hidden entries still deny/remove tools. The companion detects the selected host's helper and has an official-host compatibility path; extensions need no fork-only import. Preserved declarations do not prove a provider cache hit.
- **Live disabling:** overseer off releases open pauses. Judge off cancels/skips judging and releases skeptic pauses while other checkpoints remain active. Disabling or releasing is not parent review or approval.

## Fork codemode and native-tool additions

These are fork-only. Keep the official paths below rather than assuming the globals or result shape exist on both hosts. Source: `packages/codemode/src/runtime/prelude-source.ts`, `src/extensions/codemode/{execute,tool}.ts`, `src/core/tools/{read,missing-path,bash}.ts`.

- `await show(...calls)` accepts calls or arrays of calls, prints each result under its call label in argument order and prints a rejection as `FAILED:` without losing successful siblings. It returns `Promise.allSettled()` results. When a tool executor supplies a shorter preview via `setDisplay()`, `show()` prints that preview while the settled promise still resolves to the full value. The calls start before `show()` receives them, so use it only for independent look-ups; await ordered work and mutations separately. `show` is a reserved script global. On official Pi, use `Promise.allSettled()` and explicitly print each fulfilled value or error with its label, or handle each rejection with `try`/`catch`.
- A nested `tools.read({ path, offset })` without `limit` resolves to all remaining text up to 1 MiB. A limited read, or more than 1 MiB remaining, resolves to the normal page and continuation notice; JSON selection follows the same rule. For a longer file, `await show(tools.read({ path }))` prints the direct-read page and continuation notice, while the fulfilled value, `text(value)`, and `return` preserve the value the script supplies (subject to the script output budget). An image resolves to `{ type: "image", data, mimeType, note }`. On official Pi, a nested read resolves to the direct-read text page; use a bounded `bash` read for whole-file parsing or assemble verified pages without their notices. Never pass a truncated page to `JSON.parse`.
- A direct or limited `read` notice names all remaining page offsets when at most five pages remain; longer files give the next offset and line count. An offset past EOF returns the real line count and the last `limit` lines, or the last 100 without a limit, subject to the normal page cap. On official Pi, follow its next-offset notice and catch a past-end rejection; use the known valid range instead of assuming an empty success.
- Missing local paths in `read`, `grep`, `ls` and `find` errors add the nearest existing parent and up to 12 closest entries. With custom operations, `ls` uses `exists`/`readdir`, `find` can name only the parent, and `read`/`grep` preserve the backend's error unchanged. On official Pi, or a custom backend without that hint, inspect a known existing parent through the same backend; do not silently inspect local disk for a remote path.
- `models.docs()` resolves the absolute codemode reference path. The fork's prompt `docs` section names the package folder once, and its codemode description has no release-specific path. Without `PI_PACKAGE_DIR`, that section may use an existing stable owner-selector package symlink across releases: it is a documentation locator, not proof of loaded runtime bytes. Retain exact launcher/package/revision evidence independently. On official Pi, resolve `docs/codemode.md` through the selected package root or public `getDocsPath()`. Do not import the fork's internal stable-path helper or add release paths to your own tool descriptions.
- `BashOperations.exec` types `onData` as `(data: Buffer) => void | Promise<void>`. Its promise settles when the chunk is stored; native local shells stop reading while at least 1 MiB waits on writes, then wait for spill completion. On the fork, `waitForChildProcess` defers its post-exit 100 ms idle check to libuv's check phase so bytes queued in inherited stdout/stderr pipes during a parent event-loop stall are polled before closing pipes. Custom producers may ignore the promise, or use it for backpressure. A callback such as `data => chunks.push(data)` needs a block body so it returns `void`. Official Pi types the callback as `void`; a block-bodied synchronous consumer works on both. Do not infer a backpressure guarantee for a custom producer on either host.
- A `bash` or `powershell` tool call without `timeout` stops after 300 seconds. The definitions from `createBashToolDefinition`/`createBashTool` and `createPowerShellToolDefinition`/`createPowerShellTool` pass `timeout: 300` to `BashOperations.exec`, so an override with custom operations gets the limit, and so does a nested call through `ctx.executeTool()` or a codemode script. Direct SDK `bash`/`powershell` calls return `isError: true` on timeout instead of throwing, preserving truncation details and `fullOutputPath`/`fullOutputError` in `details` without `structuredContent` (so codemode `tools.bash(...)` still rejects on timeout); codemode calls still reject on timeout (with head/tail error previews up to 500 chars so trailing timeout and exit-code diagnoses remain visible). Default-timeout wording recommends `background_command` for long builds, tests, and watches, or an explicit `timeout` when the result is needed in the current turn. An explicit `timeout` replaces the limit. `pi.exec()`, RPC `bash`, user `!` commands and `background_command` are not limited this way. On official Pi, such a call passes no timeout and runs until the command exits or the call is aborted, and timed-out calls throw. On both hosts, custom operations must enforce the `timeout` they receive and reject with an error whose message is `timeout:<seconds>`; a backend that ignores it has no limit. Pass an explicit `timeout` for a foreground command that can run longer than 300 seconds, and for each command that must be bounded on official Pi. Move builds, test suites and watchers to the fork's `background_command`, or to the official paths in [SDK background work](#sdk-background-work).

## SDK background work

On the fork, `await session.getBackgroundWork()` returns `{ id, description, cancel, survivesRestart? }[]` for work that will message this session. A non-cancelled `ctx.runInBackground()` run stays listed until the run started by its completion message ends. Cancelling a native run aborts and joins its work, removes it and suppresses its completion message. In contrast, cancelling a `background_command` job requests cancellation rather than final settlement; the job remains listed until its outcome notice is recorded. The background-command extension lists jobs until their notices are recorded, with `survivesRestart: true`; a model-read terminal status acknowledges one without a later notice. It lists nothing after shutdown/monitoring failure or while another process owns delivery.

Extensions report their own work with `pi.on("background_work", () => ({ work: [...] }))`. This is a read-only question, including during streaming and working-session saves. Report from start until the message is in the session; do not report work that will never message it. Set `survivesRestart: true` only when the work runs outside the Pi worker process and its completion will still reach this session after a managed restart; omitting it defaults to `false` so `restartWhenStale` postpones until the work ends. A throwing handler contributes nothing but does not discard other handlers' work. Background tool runs need no handler. Source: `src/core/{background-work,agent-session}.ts`, `src/core/extensions/runner.ts`, `src/extensions/background-command/index.ts`.

A fork SDK host that owns all external input can wait through completion:

```typescript
await session.prompt(text);
for (;;) {
  await session.waitForIdle();
  const work = await session.getBackgroundWork();
  if (session.isIdle && !session.isSettling && work.length === 0) break;
  await new Promise(resolve => setTimeout(resolve, 1000));
}
const finalText = session.getLastAssistantText();
```

The final-text helper is not proof that the latest turn succeeded. On both hosts, `/copy`, `getLastAssistantText()`, and RPC `get_last_assistant_text` skip textless failed, aborted, or tool-only messages and can return an earlier reply; a normal stopped reply without text still returns `undefined`. Inspect the latest authoritative assistant message and stop reason on both hosts.

Read `isIdle` and `isSettling`<!-- fork-only --> immediately after the query, without another `await`: settlement handlers can queue more work while `isIdle` is already true. Await every host-owned prompt before deciding to exit; unreported extension messages and new host input are outside this list. `waitForIdle()` alone never waits for detached work on either host. A host that implements the loop can pass `createBackgroundCommandExtension({ hostWaits: true })` to remove one-shot print guidance; the flag does no waiting itself.

On official Pi, either run the work in the foreground and return its result, or keep a host/extension-owned registry of pending work, wait for each completion message to be recorded and its triggered run to settle, then join local idle before exit. Use your own cancellation and process-lifetime contract; the fork's method and event are not official APIs. A native fork `background_command` survives Pi exit, but an official-host durable job needs its own persisted runner and delivery mechanism. After starting a native background job, do independent work or end the turn; do not sleep/poll its log. Its completion wakes the session; a single `status` call with its ID can inspect progress. Print/JSON can exit early unless the host implements waiting, so otherwise use foreground bash or report pending with ID/log path and resume later.

The fork's `background_command` status has a readable tail bounded to 16 KiB/100 lines, not a bound on its whole JSON result. Unsuccessful completion notices include at most 2 KiB/20 lines per job; success omits output. Tails align UTF-8 and supported ANSI at the byte cut and drop a torn leading line only when enough complete output follows; oversized lines can remain partial. This is not a universal terminal-sequence sanitizer, and raw logs are unchanged. Read the returned log path for full output: job-list offsets page jobs, not log bytes, and the tail has no continuation token. A successful status query can report a failed, cancelled, timed-out or unknown job without being a tool-operation error. Inspect the job outcome and do not replay an uncertain command because its output is unavailable. Sources: `src/extensions/background-command/{output-tail,tool,index}.ts`.

If `status` or `cancel` cannot find the supplied ID in the current session, run `status` without an ID to list that session's jobs. Invalid IDs and damaged or unreadable records still report their own errors. Source: `src/extensions/background-command/jobs.ts`.

## Lifecycle and state

Design for boundaries that apply:

- project trust before trust-gated project startup inputs
- startup and `/reload`
- `/new`, `/resume`, `/fork`, `/clone`, `/tree`
- compaction and branch summaries
- model/thinking changes
- interactive, RPC, JSON, and print modes
- SDK runtime replacement and `AgentSessionRuntime.importFromJsonl()`
- session replacement into another cwd, which can require a new trust decision; an optional `change_dir` execution override does not reload trust, AGENTS, skills, settings, or extensions

Best practices:

- Keep module state reconstructable.
- Store branch-aware state in tool result `details` when the state follows tool actions. Keep nested-model `Usage` in the result's top-level `usage`, not inside `details`, so session totals include it.
- Store non-model session state with `pi.appendEntry(customType, data)`. Pair it with `pi.registerEntryRenderer()` when persisted state needs interactive transcript UI without entering model context.
- Rehydrate from `ctx.sessionManager.getBranch()` in `session_start`; handle `session_tree` when branch navigation changes meaning and `session_info_changed` when the displayed session name drives UI/state.
- Use `agent_end` for per-low-level-run inspection. Use shared `agent_settled` or `AgentSession.waitForIdle()` for local-run notifications and host idle transitions after retries, compaction/summarization retries, and queued continuations. On the inspected hosts, actionable final-boundary work belongs in `agent_before_settle`; `agent_settled` is notification-only. Extension-owned detached jobs have a separate completion boundary; local settlement does not complete them. RPC local-run completion likewise uses settlement, not `agent_end`. Handle `summarization_retry_*` when exposing retry progress.
- Clean up timers, watchers, handles, subprocesses, raw terminal listeners, and UI loops in `session_shutdown` and component `dispose()`.
- After `ctx.reload()`, treat the command handler as terminal: `await ctx.reload(); return;`.
- Current Pi rejects persisted non-root `ctx.fork()` paths when the session file has not been written yet, which is the usual path before the first assistant response. Treat that clear unsaved-session error as expected validation and do not run replacement cleanup or success behavior after it. A root-level `position: "before"` fork can still create a parented session without opening the old file.
- When committed session replacement or the interactive `/tree` command starts during an active response, Pi aborts and persists active work before switching; programmatic `navigateTree()` (extension `ctx.navigateTree`, RPC, print mode) instead rejects while a run is active. Both hosts' loops emit native `Operation aborted` error results for skipped siblings, checking a pre-aborted signal before tool lookup or `beforeToolCall`; cancellation receipts are not proof of tool execution. Do not fabricate results on either host, and continue only through the fresh replacement context.
- `session_before_compact` and `session_compact` expose `reason` and `willRetry`; branch custom summaries, UI, and retry cleanup on those fields instead of guessing from prompt text. Return provider `usage` from custom compaction and branch-summary work so it is persisted and billed in full-session stats. On the fork, a custom compaction or `turn_end` compaction draft can opt in to a provider summary block; Pi adds its request usage itself. Read [Provider summary compactions](lifecycle-checklist.md#provider-summary-compactions) before choosing a retained boundary or changing context hooks; keep the complete ordinary custom-compaction path on official Pi.
- Current pi may reuse imported modules for same-directory session switches while preserving fresh extension instances and lifecycle events; top-level module state can outlive a session switch, so reset per-session state in the factory/session hooks.
- In `withSession`, use only the fresh replacement context. Do not use captured old `ctx`, session-bound `pi` methods, or `SessionManager` objects.

## SDK HTTP transport and settings

On the fork, each SDK session request reads current `httpIdleTimeoutMs` and retry settings, preserving explicit request options. A supplied request `fetch` wins; otherwise native transport policy uses the global `httpProxy` setting as fallback to effective environment proxies, with lowercase HTTP/HTTPS variables taking precedence. Policy-signature caching can share fetches/dispatchers across sessions; this is isolation by effective policy, not one independently owned dispatcher per session. Defaults, a matching CLI dispatcher or a detected external transport replacement can need no wrapper. Override detection is relative to captured originals, not a guarantee about arbitrary pre-import replacements.

`session.reload()` reloads settings, so subsequent fork requests resolve the updated policy. It does not itself rewrite process proxy environment variables; inherited environment proxies can still outrank saved settings. Preserve caller cancellation/options and distinguish dispatcher header/body idle timers from an adapter's `timeoutMs` or separate WebSocket-connect timeout. Disabling dispatcher idle timers does not promise an infinite adapter deadline. Do not mutate process globals to configure one embedded session, import the private coding-agent dispatcher builder, or invent `createAgentSession({ fetch })`: neither host has that top-level option. See [Session HTTP transport](provider-model-guide.md#source-verified-fork-provider-additions) for tagged native fetch versus real custom-fetch routing.

**Complete official path:** the normal CLI applies `httpIdleTimeoutMs` to process transport at launch; configure settings and launch/relaunch normally. An embedded SDK needing independently scoped policy owns an idle-monitoring or dispatcher-backed fetch at shared `ProviderRequestOptions.fetch`, composing cancellation and preserving callbacks/options. For session traffic, inject it in both `stream` and `streamSimple` of an owned native provider, delegating to the bundled API rather than replacing its protocol. Use shared `createProvider({ models, auth, api })`, `ModelRuntime.registerNativeProvider()` and `createAgentSession({ modelRuntime, settingsManager, ... })`, or extension `pi.registerProvider(provider)`; lazy concrete API factories come from `/compat`, subject to the [native-loader rules](#native-extension-module-loading). Read current policy for future requests after reload, and safely retire only owned transports after their users finish. A response callback or time since visible text is not a complete raw-body idle monitor, and a wrapper cannot extend a stricter underlying dispatcher timeout it does not control. Clean monitors/requests on completion, abort and disposal. Sources: `src/core/{http-dispatcher,sdk,agent-session,model-runtime}.ts`, `src/main.ts`, `packages/ai/src/{types,models,compat}.ts`.

## SDK runtime replacement

When embedding pi with `AgentSessionRuntime`:

- `runtime.session` changes after `newSession`, `switchSession`, `fork`, clone, or `importFromJsonl()`.
- Subscriptions are session-bound; unsubscribe and resubscribe after replacement, subscribing to a fresh session before `bindExtensions()` so entries appended by `session_start` are observed.
- Use `runtime.setRebindSession(async (session) => ...)` as the single rebind path for extensions and host event plumbing after successful replacement; do not also call the binder manually. Cancelled replacements do not rebind. Both hosts' JSON and RPC startup follow the same subscribe-before-bind, one-binder order so entries appended by `session_start` are observed.
- Use `runtime.setBeforeSessionInvalidate(() => ...)` for synchronous host UI teardown after `session_shutdown` handlers finish but before old extension contexts become stale.
- Replacement tears down and disposes the old session before creating the new runtime. If creation fails, the old session is not recoverable; the host must rebuild or exit rather than continue with stale state.
- If extensions are enabled, ensure replacement sessions call the same extension-binding path as the initial session. On both hosts, `reload()` restarts extensions and emits `session_start` after any prior `bindExtensions()` call, including `bindExtensions({})`. Never compensate by emitting lifecycle events twice.
- If the host uses `DefaultResourceLoader` directly, pass `reload({ resolveProjectTrust })` when trust-gated project inputs should be considered.
- `SettingsManager.create(cwd, agentDir, { projectTrusted })` is positional, requires `cwd`, and controls whether project settings participate; there is no object-form `create({ cwd, ... })` overload. Global `defaultProjectTrust` controls unresolved fallback behavior.
- Use `SessionManager.list(cwd)` for one project's default session directory and `SessionManager.listAll()` for the normal all-project tree; a string passed to `listAll()` is a custom session directory, not a cwd.
- Current `loadProjectContextFiles({ cwd, agentDir })` loads `AGENTS.override.md` or the normal `AGENTS.md`/`CLAUDE.md` hierarchy independently of project trust. A same-directory override replaces that directory's normal context while preserving other directories. Use `noContextFiles` or a custom loader override to suppress context files.
- For SDK hosts/tests, `DefaultResourceLoader` supports `extensionFactories`, `extensionsOverride`, `skillsOverride`, `promptsOverride`, `themesOverride`, `agentsFilesOverride`, `systemPromptOverride`, and `appendSystemPromptOverride`. Prefer these over temp files/custom loaders for deliberate replacement, and document that overrides bypass normal discovery semantics. When inline factory provenance matters, pass `{ name, factory } satisfies InlineExtension`; bare factories remain valid.
- `tools` selects from the registered tools; it loads no extension. An SDK session does not load the CLI's built-in extensions, so it drops `codemode`, `tool_search` or an MCP tool name unless `extensionFactories` has `createCodemodeExtension()`, `createToolSearchExtension()` or `createMcpExtension()`. The fork's `background_command` needs `createBackgroundCommandExtension()`. On the fork, `createAgentSession()` returns one warning in the `diagnostics` array of its result for each such name, including a `+name` entry but not a `*` pattern, a `-name` entry or an excluded tool, and prints it with `console.warn`. `createAgentSessionFromServices()` adds the warning to `services.diagnostics` and prints nothing. The session is still created without the tool. The result of official Pi's `createAgentSession()` has no `diagnostics`, and nothing warns. On both hosts, add the factory, call `session.bindExtensions()`, and confirm the name in `session.getAllTools()` before you rely on the tool. Source: `src/core/{sdk,agent-session-services}.ts`.
- On both hosts, call `runtime.takeUnreportedDiagnostics()` at startup and in the single rebind path. It returns each current `(type, message)` once for that runtime owner's lifetime. Invalid `models.json` enters `createAgentSessionServices().diagnostics` as a warning after model configuration loads. Report it along with model-fallback and `enabledModels`/`--models` scope diagnostics through host UI or stderr, never raw JSON/RPC stdout. There is no new wire field. Once its runner exists, `pi.events` handler failures use normal extension-error routing and discard late failures from invalidated runners; the initial factory-time sink is a no-op. Sources: `src/core/{agent-session-runtime,agent-session-services}.ts`.
- For an SDK TUI on both hosts, `DefaultResourceLoader` supports `packageCommandOutput: "capture"` and `onPackageProgress`; an owned `DefaultPackageManager` uses `commandOutput: "capture"`. Both default to inherited output; only interactive CLI chooses capture automatically. Capture disables Git terminal prompts and defaults SSH to BatchMode, but retains an explicit SSH command override; failures retain an output tail with credential-setup guidance. Non-interactive CLI and `pi install`/`pi update` keep live output.
- `PromptOptions.preflightResult(false)` means prompt preflight rejected before acceptance; failures after acceptance surface through normal events/messages.
- `SettingsManager` setters enqueue async writes; call `flush()` for a durability boundary and `drainErrors()` to report I/O errors.
- `ModelRuntime.create()` restores cached catalogs but performs network refresh only with `allowModelNetwork: true`. `refresh(options?: ModelsRefreshOptions)` reloads `models.json`, rebuilds providers/catalogs, and returns `ModelsRefreshResult`; inspect `aborted` and provider `errors`. Pi interactive/RPC startup triggers a separate background refresh; `/model` uses `refresh()` so edited `models.json` is picked up; print mode, `--list-models`, and ordinary SDK hosts stay cache-only unless they call `refresh()`.
- `setRuntimeApiKey`/`removeRuntimeApiKey` accept `AuthOperationOptions` for cancellation and establish local cached consistency only. Call `refresh({ providers: [providerId], signal })` separately when remote catalog freshness is part of the operation.

## Events and mutation

- Pi exports `AgentSessionEvent`, `AgentSessionEventListener`, and concrete agent/message/tool-execution lifecycle event types from the package root. Import them instead of copying event unions from prose docs.
- `input` runs after extension commands are checked and before skill/template expansion. Transforms chain; `handled` short-circuits.
- `before_agent_start` can inspect `systemPromptOptions` and chain system-prompt changes. On the fork, `systemPromptOptions.host` exposes the static `HostEnvironmentInfo` metadata rendered into the built-in `<host>` section directly after `<cwd>`, and `systemPromptOptions.modelId` exposes the active model ID (synced in place by `AgentSession` across `ctx.getSystemPromptOptions()`, `before_agent_start`, and next-turn prompt diffs; an explicit handler edit to `event.systemPromptOptions.modelId` wins) used to render the cache-stable GPT-6.2 `<model_guidance>` section and omit the generic conciseness rule.
- `context` receives conversation messages without system messages; Pi restores prompt/tool declarations afterward. `context_with_system` owns its full output: preserve the leading system declaration at index zero and later tool updates in their positions. On the fork, ordinary compaction can put a tool-only system message immediately after the first; preserve both in order, rather than folding their tools yourself. With a provider summary block, the head, summarized tool changes and kept messages precede the summary: leave that whole prefix unchanged. A changed `context` list or forced prompt uses the block's text instead and loses kept-thinking preservation. Official Pi's native compaction checkpoint holds the complete tool state in the first message. See [Compaction prompt and tool state](lifecycle-checklist.md#compaction-prompt-and-tool-state) and [Provider summary compactions](lifecycle-checklist.md#provider-summary-compactions). `SessionManager` owns future provider context: append through it and refresh, rather than assigning low-level agent message arrays.
- `before_provider_headers` mutates assembled outbound `ProviderHeaders` in place: a string adds/overrides and `null` removes. `ModelRegistry.getApiKeyAndHeaders()` preserves those `string | null` values; forwarding code passes null markers through unchanged. Return values are ignored, and provider-internal retries reuse the resulting headers without rerunning the hook. Do not log auth headers or remove required auth/transport headers accidentally.
- `before_provider_request` mutates provider payloads after serialization; these changes are not reflected by `ctx.getSystemPrompt()`. It sees the full request, not necessarily the bytes sent by transports with continuation, such as Codex WebSocket or Anthropic message threads.
- `after_provider_response` observes HTTP status and available headers, including 4xx and 5xx responses and responses to retries. A request can fire it more than once; a successful response fires before its stream is consumed. Coverage depends on the adapter. Official Pi reports empty headers for failed Google requests, while the fork captures the HTTP headers. Use this hook for response diagnostics, not for errors inside an SSE stream or for WebSocket events. See `docs/extensions.md#after_provider_response`.
- Both hosts expose read-only raw provider chunks through `provider_stream_event` and the underlying `onProviderStreamEvent` callback when the adapter emits them. The fork separately offers a session-bound SDK prompt-progress subscription, not a new extension or JSON/RPC event. Use the shared raw path plus supported sampling options on official Pi; [Prompt progress](provider-model-guide.md#source-verified-fork-provider-additions) covers capability detection, requesting prefill data, subscription replacement and cleanup.
- `tool_call` can block and may mutate `event.input`; no revalidation runs after mutation. Blocked handlers may also return `{ block: true, terminate: true }`: termination applies to the blocked call, and the automatic follow-up model turn is skipped only when every finalized batch result terminates.
- `tool_result` can patch `content`, `details`, `isError`, or top-level `usage`; handlers chain in load order. Preserve existing usage when patching. For a package's own tool, the house rule is to return `isError` from `execute`; see [Errors](house-conventions-tool-contract.md#errors).
- Use public `tool_result` and request-local context hooks for their actual boundaries; do not retain the dropped fork live-result event.
- `message_end` replacements must keep the same role; dispatch precedes append, so don't expect the message in the branch yet. `turn_end` drafts commit after all handlers: preserve accumulated `event.entries`, use persisted entry IDs, and continue only with runnable preview/queued input. Use `context_edit` for durable omission/replacement and retain-none compaction for rollover, not private agent-state rewrites.
- Config-form provider OAuth `refreshToken(credentials, signal: AbortSignal)` always receives a concrete signal and propagates it to every blocking refresh step.

Use hidden prompt/input/provider mutation deliberately. It is valid power-user functionality, but make the behavior inspectable and bounded. The rules that keep such a hook from breaking the provider cache (same bytes for the same history, fixed positions, new text last, sections not `systemPrompt`) are in [Hooks and the prompt cache](house-conventions-tool-contract.md#hooks-and-the-prompt-cache).

## Transcript notices

Where you own a `SettingsManager`, read effective preferences with `getNotices()` and persist one global preference with `setNotice(key, shown)`. In `settings.json`, `notices.cacheMisses` covers significant prompt-cache misses, `notices.cacheWarming` covers warming costs (including missed replays on the fork), `notices.compactionCosts` covers compaction and branch-summary costs, and `notices.reasoningDrops` covers dropped provider reasoning. Each defaults to `false`. See `docs/settings.md#model-and-thinking` and `schemas/settings.schema.json`.

## CLI profiles and terminal resume

On both hosts, `--agent-dir <dir>` overrides `PI_CODING_AGENT_DIR`, including for `install` and other subcommands. The CLI applies it before session startup and exposes the effective directory to subprocesses. Read `getAgentDir()` when you need the value, not at module load. See `docs/cli.md` and `src/cli/agent-dir-arg.ts`.

Compatible terminals set `OSC7577_TOKEN`. Interactive Pi consumes it before starting child processes and reports a resume command for a persisted session. The command includes nondefault agent and session directories and repeats the original restriction and resource flags in order. The terminal must trust that command and runs it without the original process environment. Do not replace the command with an unrestricted `pi --session` invocation. The exit hint omits those repeated flags. See `docs/terminal-setup.md#program-resume`.

Terminal resume reopens the journal on both hosts. On the fork, the launcher also carries the effective `--agent-dir` (including `@profile`) through a managed worker replacement, preserving the terminal's resume record. A normal quit clears it. See [Managed restart prompt state](lifecycle-checklist.md#managed-restart-prompt-state) and `src/cli/launcher.ts`.

## Package and dependency rules

Read `docs/packages.md` before changing package layout or release guidance.

- Prefer conventional top-level `extensions/`, `skills/`, `prompts/`, `themes/` or explicit `pi` manifest paths.
- Runtime third-party dependencies belong in `dependencies`, even if they are heavy sandbox/client SDKs required by the feature.
- Do not rely on devDependencies at runtime.
- Imported pi core packages belong in optional `peerDependencies` with `"*"`: `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`. Exact Pi baseline pins belong only in `devDependencies` when the repo uses them for validation.
- Import `Type`/`Static`/`TSchema` from `typebox` through the optional `*` peer. Check shared code against each host's copy (see [Targets and floors](current-version-hazards.md#targets-and-floors)). Treat schemas as immutable after composition: rebuild instead of mutating shared nested schemas, and do not change process-global TypeBox settings. Extensions that import `@earendil-works/pi-schema` declare it in `dependencies`; Pi supplies only the packages listed in `docs/packages.md`.
- A package that loads at least one extension can show its changelog on the next fresh launch after an update. Pi reads root `CHANGELOG.md`, or `pi.changelogPath` (`""` disables it), and compares headings such as `## [1.2.0]` or `## 1.2.0 - 2026-01-01` with the `package.json` version. A git package shows entries only when that version increases, so bump it with each user-visible release.
- `pi.exec()` accepts `maxBuffer` and reports `truncated`; size it for the command instead of collecting unbounded output. Check cancellation, `killed`, `truncated` and `code`, not just returned output. On both hosts, a signal exit reports 128 plus the signal number (143 for SIGTERM, 137 for SIGKILL); `killed` means Pi initiated termination, so an external signal can leave it false.
- Other pi packages used as bundled resources must be in both `dependencies` and `bundledDependencies`, with manifest paths into `node_modules/...`.
- `npmCommand` may route installs through wrappers/package managers such as `mise`, `asdf`, `bun`, or `pnpm`; do not assume bare `npm`.
- Project package settings and missing project package installs participate only after project trust. Package commands accept `--approve` / `--no-approve` for one-command trust behavior, and global `defaultProjectTrust` controls unresolved fallback behavior.
- `pi config` starts in global scope; `pi config -l` starts in project overrides and Tab switches scopes. `pi config --help` is safe and non-interactive.
- Managed git package checkouts may be reset/cleaned during update. Do not store mutable user data inside them.
- Use `pi install -l --approve` for project-local install checks that should not mutate global settings when the check must read/write project package settings.
- Use `pi update --extension <source> --approve` for one-package update verification that should include project package settings.

## Removed experimental harness and remote sessions

`@earendil-works/pi-agent-core` exports `Agent`, `agentLoop`/`agentLoopContinue`, `streamProxy`, the host hook `setDefaultStreamFn`, and agent types, not `AgentHarness`, `Session`/`Storage`/repos, `node`/`harness`/`pico3`, or `uuidv7`. Ordinary extension/SDK work stays on coding-agent's `SessionManager`/`AgentSession`/runtime. Use supported local SDK/stdio RPC for ordinary remote-process integration, not retired experimental `RemoteSession`/`PiClient` exports.

## Optional Durable integration

Only for explicitly requested Harness work, select the exact `@earendil-works/pi-durable` (`1.7.0`) companion's exports, registry, storage, and recovery contract. Do not relabel coding-agent JSONL. These are separate companion APIs, not coding-agent tool return types, prompt options, or restored agent-core exports.

The fork includes Durable in its coding-agent dependency closure; official Pi does not. If an extension uses Durable on official Pi, declare the companion as its own dependency. The contracts below are shared by the published companion and the fork's copy.

- `@earendil-works/pi-durable` writes `pi.tool` version 4 and `pi.generation` version 3, replaces the earlier run-end task helper with `HookTask`<!-- fork-only --> and `hookTask`<!-- fork-only --> (covering `afterTools`<!-- fork-only --> and `onYield`<!-- fork-only --> hooks), supports parked tools returning `ToolPark`<!-- fork-only --> (with durable signals and gates), and replaces prefix-string namespaces with `Extension.namespace` (`ToolNamespace`). Branch on `kind` for `ToolPark` results, `Wrap`<!-- fork-only --> values, `onYield` and `beforeCompact`<!-- fork-only --> hook results, `SignalState`<!-- fork-only --> values, and `CommitResult`<!-- fork-only --> values. In a transaction, call `admit(tx, draft)` on `Conversation`<!-- fork-only --> or `ConversationHandle`<!-- fork-only -->. Outside a transaction, use `submit(draft, context)`.
- Queued input can opt into `onAbort: "keep"` to survive conversation abort/cascades; this neither starts a run nor overrides failed-run withdrawal policy, and an individual submission's abort still withdraws it. It is not a coding-agent prompt option.
- `@earendil-works/pi-durable/images/fit` exports `fitImage`<!-- fork-only -->, `fitImages`<!-- fork-only -->, and `createFitImagesExtension`<!-- fork-only -->; `imageLimits`<!-- fork-only --> comes from `@earendil-works/pi-durable/tools`, not that subpath or a coding-agent root. Explicitly install the extension's top-level after-tool hook and prefit host attachments before submission. It does not fit program-facing nested-call results. Preserve returned notes/omission diagnostics, model limits, and Durable result channels rather than recasting them as coding-agent content. Neither image support nor aggregate admission follows from resizing.
- Durable totals preserve optional image output token counts within total output, as do coding-agent totals. Do not sum the split into output again. See `packages/durable/src/harness/usage.ts` and [Image generation and usage](provider-model-guide.md#image-generation-and-usage).

### Chord remote contracts

For work that explicitly uses `@earendil-works/chord`, both source targets use protocol 2. Upgrade a Chord app's clients and hosts together: a protocol 1 peer cannot complete the handshake. Remote contracts declare one shape with `grantable(...)` members and permission flags. Admission chooses the grants; consumers check member presence or the reference's `granted` set. A contract migrating from variants needs a new history base. See [Chord admission](https://github.com/earendil-works/pi/blob/v1.7.0/packages/chord/docs/admission/design.md) and `packages/chord/src/{contracts/schema,data/errors}.ts`. On official Pi, declare Chord as your own dependency if you use it.

## RPC mode gotchas

- JSON/RPC wire `message_update` is delta-only and omits both cumulative `message` and `assistantMessageEvent.partial`; it also carries the latest cumulative top-level `usage`, which may stay zero until completion. Accumulate by `contentIndex` after `message_start`, buffer tool-call argument deltas, and replace local state with authoritative `message_end.message`. Internal extension/SDK events remain in-process cumulative events.
- RPC uses LF-delimited JSONL. Parse streaming UTF-8 with `StringDecoder` or an equivalent incremental decoder; split only on `\n`, accept an optional trailing `\r`, and process a final unterminated record at EOF. Do not use Node `readline`, which also splits on Unicode separators valid inside JSON strings.
- RPC `get_entries` and `get_tree` expose session entries/tree snapshots; prefer them over scraping session JSONL when a live RPC client needs state.
- RPC `get_commands` returns canonical provenance in `sourceInfo`; do not parse legacy top-level `location` or `path` fields from prose docs.
- RPC `bash` output enters LLM context on the next prompt, not immediately. Treat `fullOutputPath` as optional. A truncated result with `fullOutputError` has a retained tail but no readable full-output file. Raw `RpcCommand` supports `excludeFromContext: true`; bundled `RpcClient.bash(command)` exposes no option, so use the raw protocol or a custom client for private host-side output. Direct RPC bash runs extension `user_bash` handlers before execution, then streams `bash_execution_update` events (`id?`, `delta`) correlated with the request.
- Built-in and factory bash tools set `PI_SESSION_ID`, optional `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` from the current session/model at command start. `createBashToolDefinition`/`createBashTool` expose them unless `exposeSessionEnvironment: false`; user-entered `!`/`!!` commands never receive them, and CLI/RPC child processes also set `AI_AGENT=pi` and `PI_CODING_AGENT=true` (SDK embedding does not). Fork `background_command` bypasses `user_bash` but receives these session variables unless `exposeSessionEnvironment: false`.
- `RpcClient.waitForIdle()`/`collectEvents()` subscribe to future `agent_settled`. Subscribe before prompting and inspect started/queued/handled disposition: handled starts no run, queued is not completion. `promptAndWait()` installs first but ignores handled disposition and can timeout for commands. Clean up listeners on handled/preflight-failure/cancellation; do not require dropped fork wait_for_idle/attach_tui APIs.
- Raw `get_available_thinking_levels` returns `{ data: { levels } }`; bundled `RpcClient.getAvailableThinkingLevels()` returns the unwrapped array. Query again after model changes instead of caching a global set.
- In RPC, `ctx.hasUI === true` for dialog/fire-and-forget extension UI, but terminal-only methods such as `custom()`, working row controls, footer/header/editor replacement, themes, and tools-expanded controls degrade or no-op. Guard terminal UI with `ctx.mode === "tui"`.

## Startup tax measurement

Measure startup tax with a wall-clock A/B that loads only the extension under test. `--list-models` triggers extension factory load and provider registration, then exits without a model turn, so it needs no auth. For full interactive startup timing, source inspection confirms `PI_STARTUP_BENCHMARK=1 PI_TIMING=1 pi --offline -ne [-e ./extension.ts]` initializes the TUI, prints timing groups, and exits.

```bash
# Baseline: discovery off, no extension. Search term matches nothing to keep output tiny.
for i in 1 2 3; do /usr/bin/time -p pi --list-models zzznomatch --offline -ne >/dev/null; done
# With the extension isolated (-ne disables discovery, -e adds only this one):
for i in 1 2 3; do /usr/bin/time -p pi --list-models zzznomatch --offline -ne -e ./extension.ts >/dev/null; done
```

- Use the exact physical Node/launcher and `env -i` with isolated HOME/agentDir to avoid inherited PI_* state and private-HOME shim failures. `--offline` removes update/network variance; `-ne` isolates the single `-e` extension from other discovered extensions.
- Take the **min** `real` of several runs per side and report each range; do not call a delta meaningful unless it exceeds the observed run-to-run spread.
- Use a no-op extension as a loader-floor control when the threshold matters. A non-trivial factory delta means startup work should move behind a command/tool/lazy cache, or into an async factory only when the result must be ready before `session_start`/`--list-models`.
- For steady-state tax (not just startup), separately watch long-lived timers/watchers/subprocesses, memory/cache growth, network calls, and always-on prompt/tool bloat.

## Validation menu

Pick validation that proves the changed contract. Run applicable host-sensitive checks with explicitly selected official and fork launchers/package roots in isolated profiles, following the main skill's target selection. The `pi` examples below stand for the selected launcher, not whichever installation wins PATH. Type-checking against one installed dependency tree is not a substitute for loading through both hosts:

- type-check (`tsc --noEmit` or repo script) as a required gate for any TypeScript change; tests for extension code
- `pi -e ./extension.ts` quick runtime load
- auto-discovered location plus the actual host's reload/restart path; verify the selected host's source-cache behavior
- command invocation in TUI for commands/UI
- print/JSON/RPC mode for non-interactive contracts, including current-model thinking-level discovery for RPC hosts
- session flows: `/new`, `/resume`, `/fork`, `/clone`, `/tree`, `/compact` when lifecycle matters; verify top-level usage survives tool, compaction, and branch-summary persistence when nested model calls are in scope
- dynamic tool/provider mutation without `/reload` when that is the feature; test static/cached startup, background refresh, and conditional-registration removal for the provider form in scope
- `pi install -l --approve <source>`, `pi list --approve`, `pi list --no-approve`, resource inspection/config, package flow for packages
- project-trust flow in a temp project with `.pi/` or `.agents/skills` when trust-gated project inputs matter; separately verify `AGENTS.override.md`/`AGENTS.md`/`CLAUDE.md` context loading or `--no-context-files` when context behavior matters
- visual inspection/screenshot for user-facing TUI changes

## Done

Runtime work is done only when the abstraction is correct, the active implementation and emitted types support it, lifecycle and mode behavior are intentional, TUI UX is excellent where applicable, and validation evidence matches the success claim.
