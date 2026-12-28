# Tool Design Checklist

This checklist targets coding-agent extensions: `withFileMutationQueue()`, package data under `getAgentDir()`, TypeBox `ToolDefinition`, and `createBashTool` session variable injection (`PI_SESSION_*` on both, 300-second default only on the fork). [Durable](runtime-cli-rpc-durable.md#optional-durable-integration) uses JSON Schema `defineTool`; its `createCodingTools()` supplies only `read`, `write`, `edit`, and `bash`, with no default timeout or session injection.

Use when adding/changing custom tools or overriding built-in tools. For Mitch's packages and the fork, [house-conventions-tool-contract.md](house-conventions-tool-contract.md) owns what goes in each text slot, parameter names, exposure, result text, and errors; this checklist keeps the API mechanics.

## Decision

- Command vs tool choice is intentional.
- The model should call this autonomously; otherwise use a command.
- Tool name is stable, clear, and prompt-friendly.
- Power-user capability is not weakened by default; scope, provenance, project-trust interaction, and mode behavior are explicit instead.

## Prompt contract and schema split

Design tools as a routed set, not isolated schemas. For each natural user intent, decide which active tool should win, which sibling tools overlap, and which fallback should not be used.

- Tool name: stable, natural, specific, and prompt-friendly.
- `description`: the contract. It is sent with the tool declaration: what the tool does, what a call changes and leaves alone, and the limits the model needs to read the result.
- `promptSnippet`: the one-line label of the tool in the `<tools>` section of the default system prompt. A tool without one is not listed there.
- `promptGuidelines`: cross-tool routing and critical common/safety paths only; every bullet names the tool because Pi appends guidelines flat to the `<rules>` section. Pi includes them only while the tool is declared and drops exact duplicates. Under a custom system prompt Pi builds neither section.
- `parameters`: valid call shape only. Use fields, enums, required/optional, bounds, defaults, and mutual exclusions; keep field descriptions local.
- Docs/README: long workflows, examples, edge cases, command references, and troubleshooting.
- Skills/templates: repeatable user workflows that orchestrate tools.
- Tool result `content`, of a returned result or a thrown error: immediate model-facing recovery guidance when the model must act.
- Tool result `details`: structured evidence, renderer state, artifact verification, and exact next-action payloads.
- Tool result top-level `usage`: real pi-ai `Usage` for nested model work so persistence and full-session token/cost totals remain correct; never bury it in `details`.

## Schema and prompt metadata

- Parameters use strict TypeBox schemas imported from `typebox`. Pi validates them as JSON Schema with pi-schema, so `execute()` checks constraints that JSON Schema cannot express, such as `Type.Refine()` refinements, codecs or `Format.Set()` formats.
- String enum fields use `StringEnum([...])` for Google-compatible schemas.
- Path fields say how a path is read: cwd-relative or absolute, and whether `~` or a leading `@` is expanded or taken literally.
- Avoid aliases and optional-field soup unless compatibility requires them; use `prepareArguments()` for old stored-session compatibility instead of widening the public schema.
- Do not put routing rules, full workflows, examples, troubleshooting, or philosophy in parameter descriptions unless needed to prevent invalid calls.
- `promptSnippet` is present when the tool should appear in the `<tools>` section.
- `promptGuidelines` explicitly name the tool in every bullet and stay small enough for always-on context.
- `defineTool()` is used for standalone definitions and SDK `customTools` arrays so TypeBox params stay inferred; inline `pi.registerTool({ ... })` already infers params. Type-check `StringEnum` fields against the host's extension view (see `current-version-hazards.md`); against published pi-ai types they infer `unknown`.
- Tests and model-facing recovery text expect pi-schema validation messages (`- path: missing`), and plain JSON Schema tools receive the same argument coercion as TypeBox tools.
- The selected fork pi-schema package's root exports `appendPointer`<!-- fork-only -->, `escapePointerSegment`<!-- fork-only -->, `formatJsonPointer`<!-- fork-only -->, `parseJsonPointer`<!-- fork-only --> and `unescapePointerSegment`<!-- fork-only -->. Parsing preserves empty segments: `""` or non-`/` text becomes `[]`, while `/` means one empty key. These are not strict pointer validators or URI-fragment decoders. Official Pi needs an owned JSON Pointer utility: preserve empty keys, escape `~` before `/`, and decode `~1` before `~0`; do not use dotted paths or private imports. An extension importing pi-schema declares its own dependency, so check that resolved artifact rather than assuming the fork host supplies these exports.
- On both hosts, use the field errors to explain invalid arguments. Official Pi also echoes the arguments; the fork omits that copy when the pretty-printed JSON exceeds 4,000 characters. Do not depend on the echo for recovery or assume it redacts sensitive values.
- Keep raw `ValidationError.path` for machine field addressing. Pi's dotted error label is presentation, not a reversible JSON Pointer; fork argument errors label the empty-property pointer `/` as `root`, while official Pi's label is empty. Ordinary labels such as `path` stay unchanged. Sources: `packages/{schema/src/pointer,ai/src/utils/validation}.ts`.
- `constrainedSampling` is set only when provider-side strict schema or grammar is intended. Use `{ type: "json_schema", strict: "prefer" }` by default; use `"require"` only when unsupported models must fail; use `{ type: "grammar", variants: { openai_lark?: string, openai_regex?: string } }` only with `compat.supportsOpenAIGrammarTools`. Omit or set `false` to opt out.

## Factory/load timing

- During factory load, session-bound actions are avoided; registration APIs and registered default-only `getFlag()` reads are safe, while `pi.exec()` is reserved for essential startup work.
- Session-bound action methods run from `session_start`, commands, tools, or events.
- Dynamic `pi.registerTool()` after startup is intentional and does not require `/reload`.
- The `defaultTools` setting changes the startup built-in selection globally or per project; a plain list does not exclude default-active extension/SDK tools. On the fork, `-name` entries also suppress their registration-time activation, including late registrations. Validate configured selections, and follow [Native tools and deferred tool discovery](runtime-tools-codemode.md#native-tools-and-deferred-tool-discovery) for lifecycle details and the official-host path.

## Execution behavior

- `execute(toolCallId, params, signal, onUpdate, ctx)` signature matches current types.
- Long work observes `signal` and uses `onUpdate` when progress matters.
- A model-visible failure is a returned result with `isError: true` or a thrown error. Both reach the model as an error result. Only the returned form keeps `details` and `structuredContent`; a thrown error, a failed validation, and a blocked call reach the renderer with `details: {}`. `ctx.executeTool()` never rejects for a tool failure: read `isError`. The house rule is to return the failure; see [Errors](house-conventions-tool-contract.md#errors).
- Result-level `terminate: true` is used only for final structured-output behavior when every finalized sibling in the batch may skip the follow-up LLM turn. Blocked `tool_call` handlers can also return `{ block: true, terminate: true }`; termination applies only to blocked calls, and the follow-up turn is skipped only when every finalized batch result terminates.
- Tools stay parallel by default. `tool_call` preflight is sequential, but sibling results are unavailable there; result events may interleave by completion while final tool-result messages use assistant source order.
- Shared non-file state has an explicit concurrency plan. `executionMode: "sequential"` is batch-wide: one sequential sibling makes Pi execute every call in that assistant response in source order. A fork background run (`ctx.runInBackground`) continues after the response that started it; its `ctx.executeTool()` calls still wait in the nested-call queue when the called tool or the agent's `toolExecution` is sequential.
- Independent resources use keyed queues instead of batch-wide serialization when possible.
- For one file, use `withFileMutationQueue(absolutePath, fn)` around the whole read-modify-write window on both hosts.
- For several targets or alternate spellings, feature-detect `withFileMutationQueues` on the loaded coding-agent root or `/sdk`, not by version or a static named import. On the fork, pass all absolute paths at once (written spelling first) and do lookup inside the callback. It reserves the deduplicated keys atomically in request order alongside native `edit` and single-key mutations. Disjoint sets can run together; an empty list runs immediately. Do not nest queue calls: a second reservation can wait on your own first one.
- On official Pi, queue independent changes one file at a time. If the whole set must be exclusive, coordinate all participating writers through one owner; the single-key helper cannot reserve a set against native tools. Neither helper supplies rollback or cross-process exclusion.
- `tool_call` handlers use `isToolCallEventType()` for typed narrowing; `tool_result` handlers use built-in result guards such as `isBashToolResult()` instead of relying on direct `toolName` comparisons. On both hosts a guard only compares `toolName` with the built-in name: a namespaced tool does not match, and an override that keeps the name does. Those tools need their own verified identity path.

### Local edit targets

On the fork, extension tools and SDK `customTools` that change local files can supply `ToolDefinition.getLocalEditTargets`<!-- fork-only -->. Return `{ paths, preview }` synchronously, with every absolute local file path the call may change, including both ends of a move. Omit remote targets. Native local `edit` and `write` definitions already participate; supplying custom operations removes that default.

- Bind relative paths once to the intended execution directory, for example in `prepareArguments`. Pi validates, runs `tool_call` hooks, then asks for targets on the **post-hook** arguments. Hooks can mutate inputs without revalidation. Report the same bound paths `execute()` will use, including rewrites; do not recompute from raw model input or a later cwd. Keep the method free of I/O and mutation. A thrown error or relative target blocks the call.
- With [directory discovery](runtime-extensions.md#directory-instructions) enabled, unseen instructions stop the **whole call** before `execute()`, even inside codemode and even if a sibling just read them. Review the delivered instructions before retrying. A new linked-worktree scope needs only a one-line binding when the same repository-relative instruction file (such as `AGENTS.md`) has identical text already visible from another checkout of that repository. The edit proceeds if all pending updates are such bindings. Use `preview: true` only for a read-only preview: it can proceed and discover instructions like a read.
- Keep validation, authorization and mutation queues in the actual execution path on both hosts. The fork skips the callback when discovery is disabled. Official Pi has no callback: use the same bound arguments and checks, and start in the target directory for startup instructions. Do not implement a second scanner that bypasses the host's context filters.

Sources: fork `src/core/{extensions/types,agent-session,scoped-instructions,tools/edit,tools/write}.ts`; both hosts `packages/agent/src/agent-loop.ts`.

## Built-in wrappers and overrides

- Prefer `create*ToolDefinition()` for extension tool overrides.
- Prefer `create*Tool()` for SDK custom tools or when adapting an `AgentTool`.
- Bash overrides that use `createBashToolDefinition`/`createBashTool` inherit session env injection (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`) unless `exposeSessionEnvironment: false` disables it or custom operations replace the env entirely; user-entered `!`/`!!` commands are not injected with these variables. Fork `background_command` bypasses `user_bash` and always injects these session variables itself.
- Use built-in operation interfaces (`ReadOperations`, `BashOperations`, etc.) or `spawnHook` for remotes, sandboxes, and wrappers.
- Test custom path probes with a missing and an inaccessible exact spelling. On both hosts, reject with code `ENOENT` for missing `read`/`edit` (`access`) and `grep` (`isDirectory`); return `false` from `exists` for missing `ls`/`find`. A file is a valid `isDirectory: false` answer. Propagate other errors. See [native file paths](runtime-tools-codemode.md#native-file-paths).
- Use `createLocalBashOperations()` instead of reimplementing local shell/process-tree behavior.
- Built-in result/details shape is preserved.
- Prompt metadata is re-declared; it is not inherited.
- Renderer inheritance choice is intentional and per slot.

## Output and rendering

- Model-facing `content` is concise and useful.
- Large output is truncated with `truncateHead`/`truncateTail` and `DEFAULT_MAX_BYTES`/`DEFAULT_MAX_LINES` unless tighter limits fit; the full output path/artifact is named. One line over the byte limit needs its own handling: `truncateHead` returns empty content with `firstLineExceedsLimit`, and `truncateTail` returns the end of the line with `lastLinePartial`. What a cut result ends with, and paging past the end, are in [Results](house-conventions-tool-contract.md#results).
- Immediate next-step guidance stays in visible `content`; stable state, UI/audit data, artifact verification, and exact action payloads live in `details`; nested provider accounting stays in top-level `usage` and is preserved by `tool_result` hooks.
- Custom renderers follow [Tool cards](house-conventions-ux.md#tool-cards): the result part handles `isPartial`, `expanded`, `context.isError`, and any `details`, including `{}`; the call part shows no live state.
- Renderer state uses `context.state`; expensive components use `context.lastComponent` when useful.
- `context.invalidate()` is used for renderer-local async updates.
- Custom shells (`renderShell: "self"`) handle their own framing, padding, backgrounds, and width limits. The house conventions do not use them.
- Rendered lines fit width via `truncateToWidth`/`visibleWidth`/`wrapTextWithAnsi` when needed.

## Mode and policy

- TUI-only flows check `ctx.mode === "tui"`.
- Dialog-capable flows check `ctx.hasUI`.
- If the only authorization path is an interactive confirmation, non-UI behavior is explicit.
- Project trust is treated as an input-loading gate, not a per-tool permission system or a reason to neuter requested tool power.
- Tools or global/CLI extensions that choose to respect project trust use `ctx.isProjectTrusted()` for the effective decision; intentional risk-on project config policies are documented and honor explicit opt-outs.
- Automation/power-user non-UI execution can be enabled by explicit config, CLI flag, allowlist, sandbox-only mode, or env opt-in; do not blanket-block when automation is the feature.
- Tool behavior is validated in the mode(s) where it can run.
