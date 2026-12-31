# Version and distribution hazards

Read this before you copy an affected API. It records which contracts official Pi and the `fitchmultz/pi` fork share, which exist on one of them only, and where documentation disagrees with code. The selected host's implementation and emitted types win over this file.

## Targets and floors

The stamp is `metadata.last-verified-pi` and `metadata.fork-source` in the `SKILL.md` frontmatter. These are verified support floors, not the latest hosts tested in CI. The stamped fork must meet the official minimum. A fork-only requirement need not raise that minimum. The repository's tests fail when an official version or a fork commit in the skill differs from the stamp.

| Distribution                      | Floor                                                                                                                       | Target                                                                                                                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Official Pi (`earendil-works/pi`) | Release [`1.12.0`](https://github.com/earendil-works/pi/tree/v1.12.0)                                                       | Match `@earendil-works/pi-coding-agent@latest` on npm to its upstream tag. Use its public SDK (`dist/index.js`), declarations, and schemas.                                                            |
| `fitchmultz/pi` fork              | The `metadata.fork-source` commit in [`SKILL.md`](../SKILL.md). Its `FORK.md` names the upstream commit that it has merged. | The latest `main` commit: `gh api repos/fitchmultz/pi/commits/main --jq .sha`. Check it against that revision's `FORK.md`, SDK exports, and bundled CLI. Record the installed fork release separately. |

- The exact SDK version in this repository's `devDependencies` is the local test pin. A runtime floor is a minimum, not a pin. Build and validate against the latest official release, the latest fork `main`, and the latest release of every dependency and companion tool. When a target is newer than its floor, the host wins over this skill: read its docs and the newer releases in `CHANGELOG.md` before copying an API. On the fork, that file mirrors upstream, including `[Unreleased]`. Read fork changes under `## [Unreleased]` in each affected package’s `FORK_CHANGELOG.md`.
- When the installed host is older than its floor, do not build for it. Have the user update it first: `pi update` on official Pi, `pi update --fork` on the fork, then `pi update --extensions` for this skill.
- Every extension supports both distributions. A matching version string does not make them the same artifact.
- Do not write code, shims, or fallbacks for anything older than a floor.
- Official Pi `1.12.0` is Upstream `145f6b3a1f9239e82e587ad60a17290227ae1b55`. The fork has merged that release. See [fork-only capabilities](#fork-only-capabilities) and the stamped fork’s `FORK.md` for retained differences.

Versions at the last verification. Treat them as floors too, and resolve the current release of each before you use it:

| Component                                                                                                                                                                           | Version                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@earendil-works/pi-coding-agent`, `pi-agent-core`, `pi-ai`, `pi-tui`, `pi-telemetry`, `pi-codemode`, `pi-mcp`, `pi-schema`, and the companions `pi-durable`, `pi-env`, and `chord` | `1.12.0` on npm. Read `packages/coding-agent/package.json` on each target rather than inferring parity from a version. Only the fork's coding-agent depends on `@earendil-works/chord` and `@earendil-works/pi-durable`.                                                                                                |
| `@earendil-works/pi-roam`                                                                                                                                                           | `1.12.0`; both distributions declare `engines.node >=26.15.1`. This higher Node minimum applies to the app and its plugin tooling.                                                                                                                                                                                      |
| TypeBox bundled with Pi                                                                                                                                                             | `dependencies.typebox` in the selected `pi-coding-agent` package pins the exact version. Resolve `typebox` from that package on each host. Use APIs present in both copies for shared code.                                                                                                                             |
| Node and npm                                                                                                                                                                        | Official Pi declares `engines.node >=22.19.0`; the fork declares `engines.node ^22.23.5 \|\| ^24.22.3 \|\| >=26.13.1` (update Node before `pi update --fork`). Extension work uses Node `^24.22.3 \|\| >=26.13.1`; the current Node 24 release is `24.24.0`, and npm is `12.2.3`. Node `24.24.0` bundles npm `11.21.3`. |
| `@fitchmultz/pi-subagents`                                                                                                                                                          | `0.52.188` on npm; `0.52.189` on Git `main`; owns `delegate`, `agent_runs`, and `intercom` using shared host APIs with structural fork-seam detection.                                                                                                                                                                  |
| `@fitchmultz/pi-change-working-dir`                                                                                                                                                 | `0.6.2` on npm; `0.6.3` on the archived Git repository's `main`. Use the standalone package on official Pi. Fitch Pi's CLI supplies the actively maintained built-in extension.                                                                                                                                         |
| `oxlint`, `tsrs`, `oxfmt`                                                                                                                                                           | `1.100.0`, `7.1.0`, `0.85.0`. Lint type-check covers requested files, not the entire program, so keep independent `tsc` gates.                                                                                                                                                                                          |
| TypeScript (`tsc`)                                                                                                                                                                  | `7.1.2`                                                                                                                                                                                                                                                                                                                 |

This repository exempts only `@earendil-works/*` from npm's 2-day release-age policy so it can qualify new Pi hosts immediately. Their third-party dependencies still follow the policy.

Pi's own dependencies can be nested under `pi-coding-agent/node_modules`. Resolve them from the selected SDK, not from the consumer's root. Keep live resources, settings, and the running runtime untouched while you qualify a target in isolation.

## Target compatibility matrix

Choose the runtime first. Then check that runtime on both distributions.

| Target                                                                                                    | Official Pi                                                                                       | Fitch Pi                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base [coding agent](runtime-extensions.md)                                                                | SDK extensions, `package.json#pi.skills`, XML catalog, `/skill:<name>`                            | Same loader and commands, plus grouped catalog, `skillExposure`, and `toolExposure`                                                                                                      |
| [Durable library](runtime-cli-rpc-durable.md#optional-durable-integration) (`@earendil-works/pi-durable`) | App installs extensions and supplies storage, execution, and skill discovery. Codemode module v3. | Same host responsibilities. Module v6 and additional storage and environment behavior.                                                                                                   |
| [Roam](runtime-roam-plugins.md) (`@earendil-works/pi-roam`)                                               | Chord plugins, Durable workers, machine-local skills, and `@<name>` mentions                      | Same base plugin and skill contracts, plus plugin-contributed skills with companion files and composer surfacing, authorized worker location moves, fork app fixes, and fork companions. |

[Standalone `fitchmultz/pi-durable`](runtime-cli-rpc-durable.md#standalone-fitchmultzpi-durable) (`pi-durable-cloudflare`) is a separate Cloudflare Worker app with Durable Objects, Containers, and a Connected Mac tool host. It consumes the official library; it is not the fork's library build.

## Fork-only capabilities

Read the fork's revision-matched `FORK.md`, [package changelogs](#targets-and-floors) for `packages/ai` and `packages/coding-agent`, and owning source together. Some fork additions, such as `samplingParams`/`samplingParamsByThinkingLevel`, `reasoningSummary: null`, and the current Kitty-placeholder/async-encoding/cache work, are documented in changelogs or source rather than `FORK.md`. The list below covers extension-facing differences. Some use identifiers that both hosts define. Fork-only package subpaths include `@earendil-works/pi-ai/utils/gemini`<!-- fork-only --> and `@earendil-works/pi-ai/api/google-interactions-thread`<!-- fork-only -->; see [Streaming](provider-fork-streaming.md).

On an installed fork, `/changelog` shows upstream releases followed by “Fork changes” from the coding agent’s `FORK_CHANGELOG.md`. The first new session after a fork commit update shows those notes once, condensed when `collapseChangelog` is enabled. Relative links in fork notes resolve at the installed commit. Official Pi shows upstream releases. Both hosts handle [extension package changelogs](runtime-extensions.md#package-and-dependency-rules) separately.

The fork-native session-summary/index and deferred historical-image contracts extend beyond `FORK.md`'s current inventory (fork #630 / eab79c23 and #632 / 3616bc17); retained inventory prose about full prefix scans and an idle background polling interval is stale. Read those implementations and docs together rather than inventing an Upstream origin or repeating the stale timing claims.

**Fork capabilities by surface**

| Surface                                                   | Fork differences                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [Extensions](runtime-extensions.md)                       | Directory instructions, working directory, package updates                                              |
| [Tools and codemode](runtime-tools-codemode.md)           | JSON reads, exposure, model declarations, lookups, media                                                |
| [Events and SDK](runtime-events-sdk.md)                   | Background work, prompt updates, live steering                                                          |
| [CLI, RPC and Durable](runtime-cli-rpc-durable.md)        | Detached jobs, remote sessions, script replay, Durable context meters                                   |
| [Roam plugins](runtime-roam-plugins.md)                   | Plugin-contributed bundled skills, companion materialization, composer surfacing, location moves        |
| [Provider setup](provider-core-auth.md)                   | Credential isolation, model resolution, catalogs, routed context accounting                             |
| [Media and classifiers](provider-media-classifiers.md)    | Decisions, image generation, model selection                                                            |
| [Streaming](provider-fork-streaming.md)                   | WebSockets, Interactions, persistent reasoning                                                          |
| [Provider adapters](provider-fork-adapters.md)            | Request options, retries, catalog changes                                                               |
| [TUI components](tui-components-layout.md)                | Rendering primitives, invalidation, disposal                                                            |
| [Transcript](tui-rendering-media.md)                      | Deferred images, history, selection                                                                     |
| [Input](tui-input-mouse.md)                               | [Slash command dispatch](tui-input-mouse.md#run-a-slash-command), external editor, hints, mouse actions |
| [Sessions](lifecycle-sessions-replacement.md)             | Session index, replacement, shutdown                                                                    |
| [Compaction and restart](lifecycle-compaction-restart.md) | Summaries, routed-model context estimates, cache identity, managed restart                              |
| [Tool design](tool-design-checklist.md)                   | Validation errors, file mutation queues                                                                 |

Detect a fork seam structurally at the call site, as `pi-subagents` does:

- `Reflect.get(ctx, "managedHost")`
- `typeof sdk.resolveModelReference === "function"` on the loaded SDK module
- `typeof ctx.runInBackground === "function"`
- `Reflect.apply(pi.on.bind(pi), undefined, ["working_session_save", handler])` for a fork-only event; official `pi.on()` stores the handler and never fires it

Give official Pi a complete path for the same capability, such as running the tool in the foreground. Reach fork-only exports through the loaded module object, because official types reject a named import of them (`TS2305`).

## Shared contracts

Both distributions implement these at their floors. Source paths without a package prefix are under `packages/coding-agent/`.

- **Runtime:** Check [loading, trust and packages](runtime-extensions.md), [native tools, discovery and codemode](runtime-tools-codemode.md), [tool design and concurrency](tool-design-checklist.md), [events and SDK](runtime-events-sdk.md), or [CLI, JSON, RPC and Durable](runtime-cli-rpc-durable.md).
- **Lifecycle:** Follow [session state, reload, navigation and shutdown](lifecycle-sessions-replacement.md) or [compaction and restart](lifecycle-compaction-restart.md).
- **Providers:** Start with [auth and model metadata](provider-core-auth.md) or [media and classifiers](provider-media-classifiers.md). Compare fork [streams](provider-fork-streaming.md) and [adapters](provider-fork-adapters.md) for the selected route.
- **TUI:** Check [components and layout](tui-components-layout.md), [rendering, history and images](tui-rendering-media.md), or [editor, key hints and mouse input](tui-input-mouse.md).

### Tool schemas and arguments

- **Pi validates tool arguments with `@earendil-works/pi-schema`**, whatever built the schema. Check `Type.Refine()` constraints in `execute()`. `Type.BigInt()` converts numeric strings and numbers to bigint, and `Type.Undefined()` converts `null` to `undefined`; `Type.Void()` rejects every JSON argument. Keep portable tool inputs JSON-compatible. Codecs pass the encoded JSON value. Pi checks the standard formats plus `url` and `json-pointer-uri-fragment`; `Format.Set()` formats stay unchecked. Property names match literally, not as regular expressions, and `additionalProperties` applies only to undeclared properties. An unresolved `$ref` rejects only arguments at its place. Source: `packages/schema/src/{coerce,compiler,explain}.ts`.
- **Documentation mismatch:** both hosts' `docs/extensions.md` still say that `Type.BigInt()` and `Type.Undefined()` reject every argument. The source and the changelog are right.
- Coercion covers every tool schema, including plain JSON Schema and MCP tools: numeric strings become numbers, `"true"` becomes `true`, a single value becomes a one-item array, and `null` in an optional property is dropped. The model reads pi-schema messages such as `- path: missing` or `- limit: expected number, got string`, and tests match that text.
- **Import `Type`, `Static` and `TSchema` from `typebox`.** The published `@earendil-works/pi-ai` types export no TypeBox (`TS2305` on those names). Within its Jiti/embedded mapping, Pi resolves `@earendil-works/pi-ai` and `/compat` to its extension view (the compat entry plus TypeBox `Type`, `Static`, and `TSchema`). Native physical resolution is not unconditionally rewritten; qualify the shipped module form as described in [Native extension module loading](runtime-extensions.md#native-extension-module-loading). New code imports from `typebox`.
- **Coding agent:** `ToolDefinition`, `defineTool()` and `pi.registerTool()` are TypeBox-typed (`TParams extends TSchema`), so extension tools use TypeBox schemas. pi-schema builders such as `obj()` compile there with `unknown` params, and `@earendil-works/pi-schema` is the extension's own dependency, not a host-provided import. pi-ai `Tool` and agent-core `AgentTool` accept any JSON Schema object (`TParameters extends object`); agent-core infers TypeBox's common kinds and gives `unknown` for Enum, Tuple and Intersect.
- **Durable:** `@earendil-works/pi-durable` accepts any JSON Schema object in `defineTool()`. Its argument type uses pi-schema’s `Static`; use its builders for inference. See [Durable integration](runtime-cli-rpc-durable.md#optional-durable-integration).
- **`StringEnum` has two typings.** Inside Pi it returns a TypeBox `TUnsafe<T>`. The published pi-ai types return a pi-schema `Schema<T>`, which makes the property `unknown` inside `Type.Object`. Type-check against the module that extensions get at run time, as upstream's `examples/tsconfig.json` does: map `"@earendil-works/pi-ai"` in `compilerOptions.paths` to `./node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/pi-ai-extension-view.d.ts`, with `pi-coding-agent` as a development dependency.
- Tool search and codemode summaries follow local `$ref`s into `$defs` without looping on recursion. `pi-codemode` exports `resolveSchemaRef`. A `$ref` with a malformed percent escape renders its parameter as `unknown` instead of breaking every script. Source: `packages/codemode/src/declarations.ts`, `src/extensions/{tool-search,codemode}/tool.ts`.
- **Optional properties:** the fork omits optional non-nullable `null` fields before scalar conversion even in singleton array items and `allOf` objects. On both hosts omit absent fields at the source rather than relying on coercion.
- **Null inside a schema union:** the fork drops a `null` sent for an optional property of an object inside `anyOf` or `oneOf` only when the resulting value satisfies the enclosing `oneOf`, `allOf`, and sibling constraints, and clears coercion recursion scratch state if pass 1 throws. Official Pi converts it instead, for example to `"null"` for a string property. Both drop it for an optional property of a plain object. When the result matters, keep optional properties out of union branches, for example with one object and a `StringEnum` discriminator.

### Missing session working directory

On both hosts, interactive mode offers **Continue**, **Fork**, or **Cancel** when a saved session's directory no longer exists. This applies at startup (`--session`, `--resume`), to `/resume`, to `/import`, and to `ctx.switchSession()`. Source: `src/core/session-cwd.ts`, `src/core/agent-session-runtime.ts`, `src/modes/interactive/interactive-mode.ts`.

What an extension that calls `ctx.switchSession(path, { withSession })` observes on both hosts:

1. `session_before_switch` fires for the requested file before Pi checks the directory. The check fails before teardown, so the current session stays live while the prompt is open.
2. **Continue** retries the switch with the current working directory as a one-time override. `session_before_switch` fires again for the same file, and `withSession` receives the requested session. Pi does not store the choice.
3. **Fork** copies the session into the current session directory with a new ID, the current working directory, and the original as `parentSession`. `session_before_switch` fires again and names the copy, `withSession` receives the copy, and `session_start` has reason `resume`. If an extension cancels that second event, Pi deletes the copy and returns `{ cancelled: true }`.
4. **Cancel** returns `{ cancelled: true }` and leaves the current session open.
5. Print and RPC modes do not prompt on either host. The promise rejects with an error whose `name` is `MissingSessionCwdError`; the class is not a root export.

Do not assume that the session `withSession` receives has the path you requested.

## Fork boundaries

Rules for an extension that must run on both hosts and can use a [fork-only capability](#fork-only-capabilities):

- Do not import or require a fork-only addition unconditionally. Detect it structurally and keep a complete official path.
- Neither host has instruction groups (`builtin:instruction-groups`, `pi:instruction-groups`, `discover_tools`) or `pi.refreshTools()`. Optional tools use native `exposure: "deferred"`; [Native tools and deferred tool discovery](runtime-tools-codemode.md#native-tools-and-deferred-tool-discovery) covers activating `tool_search` and warning when nothing reaches them. On resume, a tool that discovery hid before it was ever declared comes back like a newly registered tool.
- JSON selection belongs to the fork's core `createReadToolDefinition`, so native cwd wrappers inherit it.
- `compactView` is a global setting, default off. `MessageRenderOptions.compactView` is absent on official Pi, so treat it as `false`. Preserve the user's selection and do not invent other renderer properties from its name.
- Process restart is launcher and runtime machinery. Detached background commands are a builtin extension that uses public lifecycle APIs.
- `pi update --fork` is runtime delivery, not an extension update, and needs explicit cutover authority.
- Quit differs. Official `runtime.dispose()` awaits `session.abort()` before `session_shutdown`. A certified working-session exit on the fork also waits without a limit before running handlers. An ordinary fork quit aborts the turn and waits at most 500 ms while `session_shutdown` handlers run; last tool and agent events can arrive during or after those handlers. A tool that has not settled by that bound can leave a call without its saved result. Clean up owned work in the handler and tolerate those late events. Source: `src/core/agent-session-runtime.ts`.

## Published configuration schemas

Both distributions publish configuration schemas under the `pi-coding-agent` package root (repository prefix `packages/coding-agent/`):

| Document    | Schema path                       |
| ----------- | --------------------------------- |
| Themes      | `schemas/theme.schema.json`       |
| Keybindings | `schemas/keybindings.schema.json` |
| Models      | `schemas/models.schema.json`      |
| Settings    | `schemas/settings.schema.json`    |

Editor URLs are the schemas' `$id` values, `https://pi.dev/schemas/<name>.schema.json`; theme metadata does not point into `src/modes/interactive/theme/`. Pi does not fetch `$schema` URLs to load configuration. Use the host's shipped schema and native loader for acceptance. Compared with the official release's shipped schemas, the fork adds `compactView`, `toolExposure`, `skillExposure`, `restartWhenStale`, and `lastChangelogForkCommit`<!-- fork-only --> in settings; `preferLocalLoopback`, `modelOverrides.hidden`, `classifierOverrides`, the five `inputLimits.images` fields (`maxBase64Bytes`, `maxDimension`, `manyImagesThreshold`, `manyImagesMaxDimension`, `supportsWebp`), `supportsPromptProgress`, and `supportsPersistentMode` in models; and `app.message.reply` in keybindings. `lastChangelogForkCommit` is Pi's own record of the fork changelog it showed, not extension-owned state.

- Themes reject extra top-level fields and unknown `colors` or `export` keys. Put reusable custom colors in `vars`, use documented export backgrounds, and resolve missing or circular variable references through the native loader. Names cannot contain `/`; `system` is reserved. Optional scrollbar, search, and `thinkingMax` tokens keep native fallbacks; do not duplicate a token inventory or add needless colors.
- Key values use the native `KeyId` spelling and case, including `pageUp` and `pageDown`, with lowercase `ctrl`, `shift`, `alt`, `super` modifiers, no duplicates, and valid base keys. Examples: `ctrl+shift+x`, `alt++`; not `Ctrl+X`, `option+x`, or `ctrl+ctrl+x`. Extension-owned action names remain allowed; schema validation is not a global action-name allowlist.
- `models.json` definitions and overrides require a supplied `contextWindow` and `maxTokens` to be positive numbers. Zero is not "unlimited"; omit optional values or supply verified positive limits.
- Validation enforces positive integer image dimensions and byte and count limits, JPEG quality of 1–100, and positive supplied prompt-cache lifetimes.
- Settings allow extension-owned keys. Do not make Pi's schemas a strict validator for unrelated extension configuration. When you adapt a fork settings schema, retain `compactView: boolean | "hybrid"` and the existing resource filters.

## Source map

Repository paths behind this reference. Read them at the selected revision. On the fork, include each listed changelog's sibling `FORK_CHANGELOG.md` when present.

- `packages/coding-agent/{CHANGELOG.md,schemas/*.schema.json,docs/{sdk,extensions,sessions,session-format,rpc,cli,tui,packages,codemode,mcp}.md,src/{index.ts,utils/flush-stdout.ts,core/{sdk,agent-session,agent-session-runtime,session-manager,session-cwd,model-runtime,model-registry,key-id-schema,keybindings-schema,model-config,settings-schema,prompt-templates,package-manager,system-prompt,skills}.ts,core/extensions/{types,loader,runner,virtual-modules,pi-ai-extension-view}.ts,core/tools/{file-mutation-queue,read,grep,find,path-utils}.ts,modes/interactive/{interactive-mode.ts,theme/{theme-schema,theme}.ts},modes/rpc/{rpc-client,rpc-mode,rpc-types}.ts},examples/tsconfig.json}`
- `packages/durable/{README.md,CHANGELOG.md,docs/spec.md,src/}` and fork `packages/durable/FORK_CHANGELOG.md`
- `packages/chord/{CHANGELOG.md,docs/design.md,src/}`
- `apps/roam/{README.md,docs/{pi-roam,names,base,plugins,writing-plugins,harness,sessions,target-api}.md,plugins/}` (use the source tree for docs omitted from npm)
- `packages/agent/{CHANGELOG.md,package.json,src/index.ts}`
- `packages/ai/{CHANGELOG.md,package.json,src/{index,compat,models,types,session-resources}.ts,src/api/{lazy,anthropic-messages}.ts,src/providers/{model-schema,compat-schema}.ts,src/utils/{estimate,streaming-json,string-enum}.ts}`
- `packages/tui/{CHANGELOG.md,src/{index,tui,terminal,terminal-colors,components/editor,components/input,utils}.ts}`
- `packages/schema/src/{coerce,compiler,explain}.ts` and `packages/codemode/src/{declarations,discovery}.ts`, `packages/codemode/src/runtime/{execution,prelude-source}.ts`
- Fork only: `FORK.md`, `packages/coding-agent/docs/{restart,working-session,background-command}.md`, `packages/coding-agent/src/extensions/{background-command,restart}/`, `packages/coding-agent/src/core/{working-session,background-work,runtime-record,tools/read-json}.ts`, and `packages/tui/src/{selection-source,selection-markers}.ts`. Also read `packages/coding-agent/src/extensions/{tool-search/tool,codemode/execute,codemode/tool}.ts` for fork look-ups and `core/tools/{read,missing-path,bash}.ts` for native-tool changes. Fork-only exports in shared files include `resolveModelReference` and `UnlistedPackage` (plus root-exported `ConfiguredPackage`) from `packages/coding-agent/src/index.ts` and `isProviderLimitError` from `packages/ai/src/utils/retry.ts`, and fork unlisted-package reporting/removal lives in `packages/coding-agent/src/{core/package-manager,package-manager-cli}.ts`. Provider summary and OpenAI Responses parity contracts also use `packages/ai/src/provider-summary.ts`, `packages/ai/src/api/{simple-options,openai-catalog,openai-prompt-cache,openai-responses-shared,openai-responses,openai-codex-responses,azure-openai-responses,cloudflare}.ts`, and the fork's session-manager, agent-session, sdk, system-prompt, extension runner/types, and model-runtime implementations.
