# Runtime: extensions, trust, loading, and packages

Resolve the exact official/fork package first. Implementation and emitted types beat examples. See `references/current-version-hazards.md` for migrations and host differences.

## Evidence to gather

Before changing runtime code, record:

- each supported target's distribution, version/revision, launcher, exact package root, Node executable, relevant implementation and emitted types, and safe CLI/runtime probes
- crossed changelog entries plus complete relevant docs/examples from that same active package root
- existing extension/package files inspected
- chosen abstraction and rejected alternatives
- validation command or manual flow that proves the feature works

For core runtime work, start with `dist/core/extensions/types.d.ts`, `loader.js`, `runner.js`, `resource-loader.d.ts/js`, and `agent-session-runtime.d.ts`; add the matching tool, session, package, RPC, provider-composer, model-runtime, usage-totals, or settings implementation for the changed surface.

## Extension power model

Keep core small. Extensions, skills, prompt templates and packages own workflow-specific behavior. First-class extension work includes built-in tool overrides and custom renderers, remote/sandbox backends, persistent or interactive shells, subagents, autonomous follow-ups, dynamic tools/providers/activation, input/context/system-prompt/provider-payload rewrites, custom compaction/tree/session flows, overlays, games, editors, widgets, footers and message renderers. Preserve requested power; specify scope, provenance, lifecycle, cancellation and non-interactive behavior.

## Abstraction rules

- Skill: instructions only; no runtime hook.
- Prompt template: slash prompt expansion only.
- Command: explicit user action, session/runtime/UI control, reload/session replacement.
- Tool: model-callable structured capability for autonomous use.
- Event hook: observe, block, or mutate lifecycle/tool/context/provider behavior.
- UI/TUI: richer user interaction, rendering, overlays, editor/footer/status/widgets.
- SDK/runtime: another app/process owns pi sessions.
- Package: share/install resources across machines/projects.

Templates support positional defaults like `${1:-7}`, all-argument defaults `${@:-default}` / `${ARGUMENTS:-default}` and `${@:N}` / `${@:N:L}` slicing without extension code. Templates keep apostrophes inside words and unmatched quotes literal. Quotes open only at an argument's start; inside quotes, a backslash escapes the matching quote. Do not add a second parser. See `src/core/prompt-templates.ts`.

## Project trust model

Project trust is an input-loading gate, not a sandbox or a per-tool permission system. Both hosts load startup context independently of trust. Only the fork also discovers [directory instructions](#directory-instructions) during work, and only in a trusted session. Treat file contents as untrusted input.

Trust-requiring project inputs are:

- `settings.json`, `mcp.json`, `extensions`, `skills`, `prompts`, `themes`, `SYSTEM.md`, or `APPEND_SYSTEM.md` under the project config dir (`CONFIG_DIR_NAME`, default `.pi`)
- `.agents/skills` in the current working directory or an ancestor

A bare `.pi` is insufficient. Trust allows project resources, missing package installs, local and package-managed extensions and project `.agents/skills`; declining skips them. Closest current/ancestor decision in `~/.pi/agent/trust.json` applies. Saved decisions beat auto-trust: “Do not trust” leaves `ctx.isProjectTrusted()` false even without protected resources.

`-p`, `--mode json` and `--mode rpc` never prompt. Absent a saved decision, global `defaultProjectTrust` `"ask"` (default) or `"never"` skips protected resources; `"always"` trusts. `--approve/-a` and `--no-approve/-na` override for one run. `pi config` and package commands share this flow. `/trust` saves future decisions (including immediate-parent trust) without reloading.

Before protected inputs load, `project_trust` reaches user/global, CLI `-e` and SDK `extensionFactories`, not protected project extensions. Return `{ trusted: "yes" | "no" | "undecided", remember?: boolean }`. First yes/no wins; all `undecided` falls through to saved decisions then `defaultProjectTrust`. Context offers only `cwd`, `mode`, `hasUI` and select/confirm/input/notify helpers. Guard prompts with `ctx.hasUI`; use explicit non-UI policy, preferably risk-on when appropriate.

Use later `ctx.isProjectTrusted()` for project-local config/assets: effective trust includes overrides and defaults, not just `trust.json`. Installed/global/CLI/inline extensions trusting their own project config by default should document that policy and honor opt-outs without silently weakening capability.

### Directory instructions

**Startup on both hosts.** `loadProjectContextFiles({ cwd, agentDir })` checks the agent directory, then filesystem root down to the session directory. The first readable file per directory wins: `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`. An override replaces only its own directory's instructions. A nested linked worktree's copy shadows the same filename in the main checkout. `--no-context-files` (`-nc`) or SDK `noContextFiles: true` disables discovery, including on-demand discovery on the fork.

**Fork global refresh.** Before `before_agent_start` and every request (including continuations/retries), `DefaultResourceLoader` refreshes only global agent instructions with startup precedence regardless of trust. Working-session restores keep saved local files and refresh global next run. Mid-run `<project_context>` patches preserve the prefix and update `ctx.getEffectiveSystemPromptOptions()` and `ctx.getContextFilesForDirectory()`. Custom `ResourceLoader`, overridden `getAgentsFiles()` or `agentsFilesOverride` disable refresh. `before_agent_start` overrides (`contextFiles`, `sections["project_context"]`, forced `systemPrompt`) last one run. On official Pi reload the loader or start fresh for edits.

**During work on the fork.** `change_dir` and `/cwd` select a directory. Successful local built-in `read`, `ls`, `find` and `grep` calls check their target, not paths in their output. Shell text and failed reads supply no targets. Local writes have a separate [preflight](tool-design-checklist.md#local-edit-targets). No Git root is required.

- **Scope.** Default loader requires effective trust and honors nearest saved decisions (denial excludes subtree). Instructions cover descendants; deeper wins. Incidental external reads require a saved grant except in another starting-repo worktree. There Pi reads up to the grant or, without one, verifies Git reverse links to linked checkouts’ `.git` files and stops at the target checkout root. The next edit can proceed with unchanged visible instructions. `defaultProjectTrust: "always"` also qualifies external directory selection, reads beneath that selection and local edit targets, not unrelated incidental reads. No other project settings, skills or extensions load.
- **Delivery.** Pi supplies missing instructions as model-visible, non-displayed `pi.scoped-instructions` custom messages, without rewriting the system prompt or tool return value. It collects nested targets even if codemode discards the results, flushes after `turn_end` handlers, and delivers detached calls' instructions with completion, not on cancellation.
- **Lifetime.** Pi compares the latest visible version per directory on this branch (including startup and complete direct reads, not partial reads or session-wide history). Revisits catch edits, reversions and removals. Before requests Pi rechecks non-startup execution directories; after compaction it also rechecks active linked-worktree scopes even if dropped from the tail. Other scopes return on revisit. Never replay across branches.
- **Visible instructions.** On the fork, optional `ctx.getContextFilesForDirectory(directory)`<!-- fork-only --> takes an absolute directory and returns `{ path, content }` files already visible on the active branch, without loading new rules. Prompt files keep their order, followed by applicable parent-to-child instructions with updates and removals applied. On official Pi, `ctx.getSystemPromptOptions().contextFiles` gives prompt files only.
- **SDK.** `DefaultResourceLoader` disables live global refresh and on-demand additions when `agentsFilesOverride` owns the list, even if it returns an empty list. Custom loaders without the fork's optional `ResourceLoader.loadScopedContextFiles`<!-- fork-only --> stay startup-only. A custom implementation takes a directory-to-intent map (`read` or `work`), returns `{ files, missing }` synchronously and owns trust and filtering. Never walk the filesystem to recover context the host suppressed.

**Official Pi** has startup discovery only. Start the CLI or create a fresh SDK session in the target directory with normal trust resolution and the intended loader options. Keep those options when replacing a session. Moving the execution directory alone cannot refresh instructions. There is no native first-edit pause. Sources: `src/core/resource-loader.ts` on both hosts; fork `src/core/{scoped-instructions,agent-session,trust-manager}.ts`, `docs/configuration.md#directory-instructions-during-a-session`<!-- fork-only -->, and `docs/extensions.md#before_agent_start`.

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

### Extension flags and restore

Both CLIs collect untyped extension arguments: separate bare switches from prompts (`pi --plan -- "Review this"`) to avoid consuming them. Fork booleans accept `=false`, `=off`, `=no`, `=0` and `=` as false (trimmed, case-insensitive); strings stay literal. SDK `extensionFlagValues` and post-restore `/new` preserve `false`. Official Pi enables any supplied boolean, even `=false` or a false map entry; omit default-off switches or validate a string flag for portable on/off.

On the fork, only the first `session_start` after working-session restore or managed restart carries `event.restoredFromWorkingSession`<!-- fork-only --> set to true. CLI `reason` is still `startup`; SDK event fields survive. Ordinary journal resume, `/new` and `/reload` do not set this marker. Check the reason and marker before applying a launch-only action: a saved flag is not a fresh request to overwrite shared settings.

After consuming a one-shot launch override on the fork, call `pi.resetFlag(name)`<!-- fork-only -->. It restores the registered default or unsets the value. Calling during factory load or for a flag your extension did not register throws. Reset survives reload, CLI session replacement and subsequent working-session saves; it changes neither settings nor previous snapshots. A fresh SDK host supplies its own arguments. Narrow fork members structurally. On official Pi, use an explicit command for a one-shot action or have the host consume and remove the launch argument before constructing later sessions. Sources: `src/{cli/args,main,core/agent-session-services,core/agent-session,core/extensions/loader}.ts`.

### Bound actions

Session-bound action methods are not initialized during factory load and should run from `session_start`, commands, tools, or events:

- `sendMessage`, `sendUserMessage`, `appendEntry`
- `setSessionName`, `setLabel`
- `getActiveTools`, `getAllTools`, `setActiveTools`, `getCommands`
- model/thinking setters/getters

`registerProvider()` is special: during initial load it queues registrations until the runner binds core services; after binding, register/unregister takes effect immediately. Use an async factory for startup work that must complete before `session_start`, resource discovery, or `pi --list-models`.

## Discovery, load order, and collisions

Both SDK roots export `discoverAndLoadExtensions(configuredPaths, cwd, agentDir?, eventBus?)`, not the internal `loadExtensions`. The helper also scans project and global extension directories before the configured paths. Use `DefaultResourceLoader` for normal startup and trust handling.

- Pre-trust loads user/global extensions, CLI `-e` and SDK inline factories only; startup context loads later regardless of trust.
- After trust resolves, base resource precedence is project settings entries, project auto-discovery, user settings entries, user auto-discovery, then package resources. Explicit CLI `-e` extensions are prepended and therefore win first-registration collisions; SDK inline factories are appended last.
- Directory discovery is one level deep: direct `.ts/.js`, subdir `index.ts/js`, or package `pi.extensions` entries. Both hosts deduplicate discovered extension files and startup context files by real path, folding case on Windows. Separate sibling directories can still have distinct instruction scopes on the fork.
- First extension wins tool and flag collisions. Legacy same-name provider configs validate independently, merging defined top-level fields in order (even empty `models`). Native complete providers discard same-id legacy state and replace native ownership; returning to legacy starts fresh. Test any intentional form or ownership mixing.
- Same-extension re-registration with the same tool name replaces that extension’s prior definition.
- Commands with duplicate names are all preserved and exposed with numeric suffixes like `/review:1` and `/review:2`.
- Message and entry renderers are first-wins across extensions by `customType`; same-extension re-registration replaces its own renderer.
- Shortcut collisions with reserved app keys are skipped; non-reserved built-in conflicts warn and the extension shortcut can win. Cross-extension shortcut collisions warn and last-wins.

Use `sourceInfo` on tools, commands, and resources for provenance rather than obsolete `source` or location fields, names or paths. On the fork, optional `sourceInfo.packageSource`<!-- fork-only --> identifies the package separately from the reported source (for example `cli` for `-e`). Local files and directories can carry `npm:<name>` from their package manifest. On official Pi, use shared `sourceInfo` fields and the host's configured package selection when it needs a package identity.

## Native extension module loading

The fork tries native import first on bundled/built Node, completing each import and factory serially in discovery order. ESM requires a default function, not an object wrapping `default`. CommonJS accepts `module.exports = factory` or a function at `module.exports.default`. Jiti handles JSX, TypeScript under `node_modules` and supported native syntax/link/resolution failures (e.g. TS enums, unlinkable named CommonJS exports), not extension-thrown `SyntaxError`. In local `.ts`/`.mts`, missing relative `.js`/`.mjs` may resolve to canonical `.ts`/`.mts` siblings.

On the fork's bundled Node native-hook path, exact host-map specifiers normally resolve to lazy `dist/bundle/virtual/*.js` shims, including `@earendil-works/pi-ai/providers/openai` and its legacy alias. A resolving file inside a different canonical package root named `@earendil-works/pi-coding-agent` instead uses that install's normal exports, including a missing `/sdk` error. `PI_PACKAGE_DIR` does not change the running module graph. Source virtual-fallback and unbundled alias modes resolve normally first and fall back for missing modules; the unbundled host redirects its own bundled SDK path to its unbundled root. Do not assume these hooks on Bun or arbitrary subpaths.

Official Pi uses Jiti, with no host mapping for `@earendil-works/pi-ai/providers/openai` even though the npm package exports it. For portable extensions, use a default factory and Jiti-validated static imports from the mapped `@earendil-works/pi-ai` (`createProvider` / `createModels`), `@earendil-works/pi-ai/providers/all` (`builtinProviders` / `builtinModels`), or use `ctx.modelRegistry`. Check physical peer resolution when shipping compiled native modules. Qualify the shipped extension on both hosts.

The fork's initial CLI imports exclude the Google SDK. The main Node bundle parses embedded model catalog JSON without reading a separate catalog file at startup. Keep provider-specific extension imports off the startup path when only metadata is needed; measure the first editor frame separately from first use of the provider. These are implementation details, not new catalog APIs. Sources: `scripts/{build-coding-agent-bundle,check-entry-graphs}.mjs`.

On bundled Fitch Pi, Node's `pi-virtual:` ESM and CommonJS hooks and Jiti share one lazy getter per host specifier. The first access loads the shim and caches its exports; Jiti fallback uses the same exports. Unused shims stay unloaded. This is not a public resolver API.

For a standalone Node host or subagent runner, probe the selected package's exports before importing. On the fork, prefer `@earendil-works/pi-coding-agent/headless`<!-- fork-only --> for non-interactive workers that only need session APIs such as `createAgentSession` or `createAgentSessionRuntime`. It skips interactive UI and syntax grammars at startup; tool previews stay plain text until HTML export or the full SDK loads highlighting. Use `@earendil-works/pi-coding-agent/sdk`<!-- fork-only --> for the full root API and declarations. It registers common grammars when the TUI attaches or the highlighter first runs. The two bundles share classes and export `resolveGitPackagePath` for current-install workers. On official Pi, neither subpath exists; use `@earendil-works/pi-coding-agent`.

Portable extensions keep root imports. The fork's extension loader maps ordinary root and `/sdk` extension imports to the running host graph, subject to the selected-package-parent native-resolution exception above. Importing the unbundled root and a bundle directly does not guarantee class identity. Do not deep-import a bundle, use the RPC entry as an SDK substitute, infer CommonJS execution from resolution, or claim startup/memory gains without your own A/B. See `docs/sdk.md#bundled-entrypoint`<!-- fork-only -->.

On the fork's native Node path, `/reload` and repeated uncached SDK discovery re-evaluate extension entries and reload eligible relative and `file:` imports outside `node_modules` and local CommonJS dependencies. Sibling extensions share refreshed helpers within one import generation (on current Fitch Pi, cached loads split into a fresh generation when an entry is selected under a different source owner). Dependencies imported by bare package name retain their identity, including symlinked workspace packages. Same-directory cached loads can reuse factories. Official Pi's Jiti path can retain natively imported `.mjs` and `node_modules` modules across `/reload`. Use a fresh process (or managed `/restart` on the fork) when runtime or dependency identity matters. Sources: `src/core/extensions/{loader,virtual-modules}.ts`.

## Runtime mutation is allowed

- `pi.registerTool()` after startup refreshes tools immediately.
- `pi.setActiveTools()` switches built-in, extension and custom tools. Pi records declaration deltas as system messages before the next request, not in tool results. Verified mid-conversation routes can anchor additions there; register candidates first and keep the loader active. Preserve required prompt snippets/guidelines even at measured cache cost. Addition-only and unsupported routes use normal removal/redefinition fallback. Fork full-change Completions sends inline definitions and textual removal notices, not wire undeclarations or permissions. Keep native transcript and execution/exposure guards. See [provider additions](provider-fork-streaming.md#source-verified-fork-provider-additions).
- Bound `registerProvider()` and `unregisterProvider()` act immediately. Unregister removes dynamic registrations and restores overridden built-in models, never unregistered built-ins. Re-registration follows form/merge rules above; `/reload` need not prune missing or renamed conditional registrations. `createProvider({ fetchModels })` owns catalog restore/persistence/publication; return fetched models unchanged. Native refresh uses read-only `context.stored` and generation-checked `context.publish({ persist, update })`, not removed `context.store`. Config callbacks returning only models are unchanged.
- `pi.getCommands()` and `pi.getAllTools()` expose current slash/tool surfaces with provenance.
- Extension contexts expose the current session's resolved model scope through read-only `ctx.scopedModels`. Use it when an extension model UI or action must match `--models`/`enabledModels`; an empty array means there is no scope, not that no models are available.
- Commands/events can send steering/follow-up messages or inject custom messages when that is the workflow. When such a message starts a model response, how it names its sender, and how often it repeats are in [Messages that are not tool results](house-conventions-tool-contract.md#messages-that-are-not-tool-results).

Use `/reload` or `ctx.reload()` for resource refresh and extension reinitialization, not ordinary dynamic state. Both hosts clear factory caches on reload; still use a fresh process when validating package/runtime identity.

## Execution working directory

Fork `ctx.cwd` and `session.cwd` own project trust, resources, settings and storage. Capture optional `ctx.executionCwd`<!-- fork-only --> or SDK `session.executionCwd` at operation start for relative files/shells following `change_dir` and `/cwd`. Fail if deleted; never fall back to project cwd. Selection is branch-local, not process-wide. `/cwd` reports it; `/cwd -` resets.

- **CLI and SDK:** The CLI enables `builtin:change-working-dir` by default. Use `-change_dir` in `defaultTools` to suppress automatic tool activation, or `-builtin:change-working-dir` in `extensions` to disable the whole extension. SDK hosts supply `createChangeWorkingDirExtension()`<!-- fork-only --> in `DefaultResourceLoader`'s `extensionFactories`, then bind the session; naming `change_dir` in SDK `tools` selects it but does not load the factory. The built-in can resolve the saved directory even before the SDK binds extensions.
- **Migration and collisions:** A selected built-in or its inline SDK factory skips recognized standalone `pi-change-working-dir` packages. The built-in answers the standalone package's `pi-change-working-dir:resolve-execution-cwd` and `pi-change-working-dir:set-execution-cwd` event-bus requests. A different extension that registers only `/cwd` owns the command without replacing the built-in `change_dir` tool. Unrelated custom tool overrides retain their own arguments and directory policy.
- **Tool calls:** Put top-level `change_dir` before dependent calls; its sequential execution applies to the whole batch, and a failure skips later top-level calls. In codemode, await it before dependent calls and handle the error in the script if recovery is possible.
- **Model context:** On the fork, directory and restore-warning updates include only changed fields. Read `ctx.executionCwd` rather than inferring the current path from the last update.
- **Official path:** Use the standalone package and its documented event-bus contract when the workflow needs a movable directory. Otherwise resolve an explicit absolute target or use `ctx.cwd` for project-relative work. Feature-detect the fork property when using official SDK types; do not change the process directory to emulate it.

Sources: `src/extensions/change-working-dir/{index,tool-wrapper,native-paths}.ts`, `src/core/{resource-loader,session-cwd,agent-session,sdk}.ts`.

## Package and dependency rules

Read `docs/packages.md` before changing layout or releases. Follow the host-provided `peerDependencies` (`"*"`) and `dependencies` rule in [SKILL.md](../SKILL.md#pi-development).

- Prefer top-level `extensions/`, `skills/`, `prompts/`, `themes/` or explicit `pi` manifest paths. Put third-party runtime requirements, even heavy sandbox/client SDKs, in `dependencies`, never rely on devDependencies. Other pi packages used as bundled resources must be in both `dependencies` and `bundledDependencies`, with manifest paths into `node_modules/...`.
- Import `Type`/`Static`/`TSchema` from `typebox` through the optional `*` peer. Check shared code against each host's copy (see [Targets and floors](current-version-hazards.md#targets-and-floors)). Treat schemas as immutable after composition: rebuild instead of mutating shared nested schemas, and do not change process-global TypeBox settings. Extensions that import `@earendil-works/pi-schema` declare it in `dependencies`; Pi supplies only the packages listed in `docs/packages.md`.
- `npmCommand` may route installs through wrappers/package managers such as `mise`, `asdf`, `bun`, or `pnpm`; do not assume bare `npm`. Project package settings and missing project package installs participate only after project trust. Package commands accept `--approve` / `--no-approve` for one-command trust behavior, and global `defaultProjectTrust` controls unresolved fallback behavior.
- On both hosts, a project package entry with `autoload: false` that only filters a globally installed package uses that install. `pi update` neither manages a second project copy nor checks that unused copy for updates.
- `pi config` starts in global scope; `pi config -l` starts in project overrides and Tab switches scopes. `pi config --help` is safe and non-interactive. Use `pi install -l --approve` to test project installs without changing global settings.
- Both CLIs accept local package directories for `pi install` and `pi remove`, including `~/…`, `./…`, `../…`, and absolute paths. Pi records a path relative to the settings scope and loads resources from the checkout using its `package.json` or conventional directories. `pi update --extension <path>` can match that entry but does not pull or reinstall it; update the checkout yourself and reload or restart as needed. Sources: `src/package-manager-cli.ts`, `src/core/package-manager.ts`, `src/utils/paths.ts`.

**Loading and updates.**

- Startup skips a configured package that fails to install, warns via extension diagnostics and retries next start or `/reload`. Explicit install/update failures exit nonzero. For an SDK TUI on both hosts, `DefaultResourceLoader` supports `packageCommandOutput: "capture"` and `onPackageProgress`; an owned `DefaultPackageManager` uses `commandOutput: "capture"`. Both default to inherited output; only interactive CLI chooses capture automatically. Capture disables Git terminal prompts and defaults SSH to BatchMode, but retains an explicit SSH command override; failures retain an output tail with credential-setup guidance. Non-interactive CLI and `pi install`/`pi update` keep live output.
- A package loading an extension can show entries newer than the last seen `package.json` version on the next fresh launch. Pi reads `pi.changelogPath` (`""` disables) or root `CHANGELOG.md`, recognizing `## [1.2.0]` or `## 1.2.0 - 2026-01-01`. `collapseChangelog` condenses them. Git entries require a version increase; bump each user-visible release.
- Pi sends no install or update telemetry. At interactive startup both hosts check user and project settings for package updates in the background. `--offline` skips this check. It excludes local paths and pinned sources. Captured Git commands use SSH batch mode unless `GIT_SSH_COMMAND` is already set.
- Both compare installed unpinned Git commits with the branch tracked on `origin`, falling back to its default for detached HEAD, missing or other-remote upstream, or deleted branch. Fork normally reads HEAD and upstream in one local Git process, official separately. Both query afresh without checkout changes. Notices mean different, not necessarily ahead; failed queries may stay silent. Verify installed commits after updates.
- Temporary `pi -e npm:<pkg>` and `-e git:<repo>@<branch>` sources refresh on startup and `/reload`. For `pi -e` Git caches, offline mode or a commit hash matching HEAD skips refresh. If refresh fails, Pi still looks for resources at the cache path. Check the revision and dependencies there: an in-place update (including official Pi) can move HEAD before dependency installation fails. Sources: `src/core/package-manager.ts` and `src/modes/interactive/interactive-mode.ts`.
- `pi update --extensions` lists npm version or Git commit changes; `PackageManager.update()` emits a `result` progress event per changed package. Use `pi update --extension <source> --approve` for one-package update verification that should include project package settings. On the fork, `pi update <source> [source...]` (and `DefaultPackageManager.update(sources)`) batches multiple sources, collects per-source errors in an AggregateError, reconciles pinned Git refs, skips pinned npm and local entries with result messages, and reports per-scope stale npm updates without claiming unchanged; official Pi accepts a single source per invocation.
- Fork Git installs on macOS, Linux and Android build at a stable path and switch the installed symlink only after success; build every required file before launch. Physical checkout migration requires GNU `mv --exchange`. Official Pi, Windows and unmigrated checkouts can update in place, resetting/cleaning managed trees. Store mutable data elsewhere. The fork prunes redundant abandoned `.pi-git-*` staging clones older than one hour but preserves local edits and unpublished commits. During that cleanup and physical checkout migration, it treats root `dist/` as disposable build output if the project's tracked `.gitignore` ignores the directory itself.
- Resolve imports and matching workers relative to `import.meta.url` (possibly a pinned Git build). Never save retired paths across sessions: even no-op fork Git updates can prune old builds, retaining the selection, newest alternative for rollback, active pins and edits. For **current-install** workers, feature-detect `resolveGitPackagePath(filePath)`<!-- fork-only --> on the loaded coding-agent module (root, `/sdk`, `/headless`). Pass an absolute worker path just before spawn. It preserves package-relative paths under the live selector, returns unmanaged paths or missing-selector input unchanged and skips existence checks. Official Pi: use module-relative paths directly; reload after in-place updates for matched workers.
- On the fork, `PackageManager.listUnlistedPackages()`<!-- fork-only --> (root exports `UnlistedPackage`<!-- fork-only --> and `ConfiguredPackage`) finds managed git checkouts and top-level managed npm packages absent from settings, respecting project trust. `pi list` shows them; `pi update --extensions` and `pi update --all` end with a one-line pointer without deleting them. `PackageManager.removeAndPersist()` / `pi remove <source>` succeed (exit `0`) for such directories. See `docs/packages.md#install-and-manage-packages`. Detect `typeof packageManager.listUnlistedPackages === "function"` structurally. Official Pi lacks `listUnlistedPackages()`, lists only configured packages and deletes an unlisted directory via `removeAndPersist()` but returns `false` (CLI nonzero, `No matching package found`). Inspect managed roots directly or use `PackageManager.remove()`.

**Platforms and self-update.**

- The fork supports and tests Apple Silicon macOS, Linux (x64/arm64) and Android/Termux, not Windows or Intel macOS (official Pi supports both). `pi update --fork` supports Apple Silicon macOS and Linux/Termux `arm64`/`x64`, rejecting Windows and Intel macOS before subprocesses. Selector-lock retries are bounded; installer smoke checks run in parallel off Android. It skips builds for an active latest `main` commit matching Node version, platform and architecture; `--force` rebuilds.
- **Termux additions:** both hosts support Termux (`docs/termux.md`). On arm64 the fork installer uses the pinned Android `tsc` directly, with no Go toolchain. Only on x64, if Android blocks the Linux compiler’s fanotify probe, it reuses `~/.cache/pi-fork/termux-compiler/<key>/tsc` or builds the pinned source for Android with Go and Clang on a cache miss. The fork also provides short control-socket paths and an OSC 52 clipboard fallback without Termux:API.

**Command results.** `pi.exec(command, args, { maxBuffer })` caps stdout plus stderr and returns `truncated`. The default cap is the smaller of 256 MiB and the runtime string limit. A command that ignores SIGTERM after a timeout or abort gets SIGKILL 5 seconds later. A command terminated by a signal reports `128 + signal` (for example `143` for SIGTERM and `137` for SIGKILL); `killed` still means Pi initiated termination. External signals can leave it false. Size `maxBuffer` for the command and check cancellation, `killed`, `truncated` and `code`.

## Startup tax measurement

**Fork opt-in diagnostics:** `PI_EXTENSION_PERFORMANCE=1`<!-- fork-only --> (`docs/environment-variables.md`) warns about slow handlers and footer renders. The wrapper preserves component members such as `capturesViewportInput`.

Measure startup tax with a wall-clock A/B that loads only the extension under test. `--list-models` triggers extension factory load and provider registration, then exits without a model turn, so it needs no auth. For full interactive startup timing, source inspection confirms `PI_STARTUP_BENCHMARK=1 PI_TIMING=1 pi --offline -ne [-e ./extension.ts]` initializes the TUI, prints timing groups, and exits.

```bash
# Baseline: discovery off, no extension. Search term matches nothing to keep output tiny.
for i in 1 2 3; do /usr/bin/time -p pi --list-models zzznomatch --offline -ne >/dev/null; done
# With the extension isolated (-ne disables discovery, -e adds only this one):
for i in 1 2 3; do /usr/bin/time -p pi --list-models zzznomatch --offline -ne -e ./extension.ts >/dev/null; done
```

- Use the exact physical Node/launcher and `env -i` with isolated HOME/agentDir to avoid inherited `PI_*` state and private-HOME mise/asdf shim failures. `--offline` removes update/network variance; `-ne` isolates the single `-e` extension from other discovered extensions.
- Take the **min** `real` of several runs per side and report each range; do not call a delta meaningful unless it exceeds the observed run-to-run spread.
- Use a no-op extension as a loader-floor control when the threshold matters. A non-trivial factory delta means startup work should move behind a command/tool/lazy cache, or into an async factory only when the result must be ready before `session_start`/`--list-models`.
- For steady-state tax (not just startup), separately watch long-lived timers/watchers/subprocesses, memory/cache growth, network calls, and always-on prompt/tool bloat.

## Validation menu

Test each applicable contract through explicitly selected official and fork launchers/package roots in isolated profiles per the main skill. Here `pi` means the selected launcher, not PATH. Checking one dependency tree cannot replace loading through both hosts:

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
