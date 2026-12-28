---
name: pi-development
description: "Build, debug, review, or package coding-agent extensions, Durable integrations, or Roam plugins for official Pi and the fitchmultz/pi fork: tools/events, TUI, providers, SDK/RPC, and resource install/discovery. Excludes Pi core, skill-content or prompt-only authoring, Crabbox/cbx, platform matrices (including Pi extensions), dependency research, and non-Pi publishing."
compatibility: "Official Pi and the fitchmultz/pi fork, no older than the release in metadata.last-verified-pi and the commit in metadata.fork-source. Always build against the latest official release, the latest fork main, and current dependencies. Python 3.10+ for the bundled resolver."
metadata:
  version: "5.0.140"
  last-verified-pi: "1.12.0"
  fork-source: "c4b09d6378d906e72944278c79e47cd2cf6adb46"
---

# Pi development

Preserve requested power-user behavior on **both** the latest official Pi release (`earendil-works/pi`) and the latest `main` of Mitch's `fitchmultz/pi` fork. Use the latest dependencies and companion tools.

- **Floors are minimums, not pins.** Never build for older hosts or keep compatibility shims for them. Frontmatter `metadata.last-verified-pi` and `metadata.fork-source` record the verified baselines. `/skill:` omits them; see [Targets and floors](references/current-version-hazards.md#targets-and-floors) for both and companion versions. Check newer hosts before copying an API. Raise only the minimum a change requires.
- **Coding-agent extensions: never put host packages in `dependencies`.** Pi supplies `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox`, plus legacy `@mariozechner/pi-*` and `@sinclair/typebox` names (`docs/packages.md`). Declare imports as `"*"` (never `>=X.Y.Z` or `^X.Y.Z`) in `peerDependencies`, optional in `peerDependenciesMeta`. Exact floors belong only in `devDependencies`. Bundling or versioned peers risk startup warnings, duplicate instances and npm `ERESOLVE`.
- **Other runtimes:** a Roam plugin declares `@earendil-works/pi-roam` as a `^<tested>` peer with an exact development pin. A standalone Durable app pins its runtime dependencies. Choose the [target](references/current-version-hazards.md#target-compatibility-matrix) before applying coding-agent rules.

## Scope and prerequisites

Omit `package.json#os` unless wrapping OS-specific native APIs. Test Apple Silicon macOS and Linux; qualify native Android/Termux separately when targeted. Public extensions use portable Node APIs and document best-effort Windows (`win32`) support where dependencies allow, inviting issues or PRs. No Windows CI lanes or VMs. Private extensions need no Windows support.

Choose the abstraction first:

| Need                                             | Use                                                                                                      |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Instructions                                     | Skill                                                                                                    |
| A prompt the user expands                        | Prompt template                                                                                          |
| Explicit runtime or UI control                   | Command                                                                                                  |
| A capability the model calls                     | Tool                                                                                                     |
| Lifecycle or policy hooks                        | Event                                                                                                    |
| Another process owns coding-agent sessions       | SDK or RPC                                                                                               |
| Persistent tasks, replay, or custom storage      | [Durable extension: defineExtension](references/runtime-cli-rpc-durable.md#optional-durable-integration) |
| Roam session behavior, bundled skills, or web UI | [Roam plugin](references/runtime-roam-plugins.md): `plugin.json` and facets                              |

Package the resources that need sharing. Do not add coding-agent runtime code for prompt-only work; for Roam bundled skills on the fork, see [Roam plugins](references/runtime-roam-plugins.md#skill-discovery-and-mentions).

For skill content, Crabbox, platform matrices or external dependency research, use `agent-skill-engineering`, `crabbox-platform-testing`, `platform-validation` or `external-repo-integration` respectively if available. Otherwise use project and vendor sources. Pi package install and discovery stay here.

### Coding-agent tools and UI

Fitch Pi's CLI supplies `change_dir` and `/cwd` via `builtin:change-working-dir`; official Pi needs `@fitchmultz/pi-change-working-dir`. See [Execution working directory](references/runtime-extensions.md#execution-working-directory) for SDK setup and paths.

`ask_question`, browser tools and `@fitchmultz/pi-subagents` (`delegate`, `agent_runs`, `intercom`) require extensions on both hosts. Before ruling out a tool or substituting one:

- Check active tools and advertised catalogs, including MCP. Use `tool_search` for `deferred` and `codemode` tools. It loads matches or returns inline codemode declarations on the fork. Scripts can call either exposure directly.
- For a `connecting` namespace use a named codemode lookup, which waits; broad search can miss it. Inactive direct tools cannot load this way. Exposure is per tool; neither host has instruction groups or `discover_tools`.

Question dialogs require TUI or a cooperating RPC client, not print mode. Never substitute a default for required approval.

## Resolve the source of truth

For Durable or Roam, inspect the selected library or app and its dependencies directly. The coding-agent launcher cannot identify either. For coding-agent work, run the bundled read-only resolver by its absolute skill-relative path:

```bash
python3 <skill-dir>/scripts/resolve_pi.py --json
pi --version
```

The resolver verifies `PI_PACKAGE_DIR` first, otherwise the launcher (including mise/asdf shims). An override needs no `pi` on PATH and returns null launcher fields. `--pi PATH` ignores it.

Compare the installed version and fork commit (null without a fork receipt) with the stamp. On a match, `changelog` is null. Otherwise follow the resolver's note before copying APIs: update older hosts first or read installed notes. A different fork commit selects `FORK_CHANGELOG.md` if present, otherwise `CHANGELOG.md`. Also read newer release sections in `CHANGELOG.md` when the version advances. Official Pi uses only `CHANGELOG.md`.

Select targets before implementation:

1. **Official.** Match `npm view <package> version` for the selected coding agent, Durable library, or Roam app to its `earendil-works/pi` tag. Use that package and source, not upstream `main` or a same-version fork. Release binaries can lag.
2. **Fork.** Resolve latest `main` with `gh api repos/fitchmultz/pi/commits/main --jq .sha`, a current checkout or release manifest. Record installed and latest revisions separately. Don't update the user's runtime just to validate.
3. **Coding-agent launchers.** Run `python3 <skill-dir>/scripts/resolve_pi.py --pi /absolute/path/to/target/pi --json` and that launcher's `--version` per target. Overrides prove only source identity.
4. **Evidence.** Tabulate distribution, version, revision, launcher, package root, Node executable, checks and results. Isolate temporary projects and agent directories per host to separate resources, credentials and caches.

Read matching docs, linked contracts, examples, changelogs and intervening commit diffs. Verify copied APIs against relevant exports, executable `dist/*.js`, emitted `.d.ts` and observed behavior. These outrank stale docs.

Optimize for Mitch's fork using shared APIs first. Feature-detect fork enhancements, never compare versions or import fork-only symbols at load time. Provide a complete official path, including public retain-none compaction for `pi-posthorse`. Report specific blockers rather than silently dropping capabilities, adding no-op shims or declaring an extension fork-only.

When coding-agent runtime identity matters, compare `type -a pi`, `pi --version`, `command -v node` and `node --version` in clean shells inside and outside the project. Report shadowing. Installs share `~/.pi/agent` unless `PI_CODING_AGENT_DIR` differs. Remove stale installs only with explicit authorization and the exact runtime prefix, never a plain global uninstall. Reshim or rehash and recheck.

## House conventions

For Mitch's coding-agent packages and fork extensions, read and follow the matching conventions before writing. Preserve shipped names. Elsewhere follow the owner's rules; these are advisory.

| Before you change                                                                                                                                                                                            | Read                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Anything a person sees or types: a tool card, a message or entry renderer, a notice, a status segment, a widget, a command, a shortcut, a dialog, a setting, user-facing wording                             | `references/house-conventions-ux.md`            |
| Anything the model sees or the runtime holds: a tool, its text and parameters, exposure, result text, errors, `details`, a hook that changes messages or the prompt, a message to the model, a stored record | `references/house-conventions-tool-contract.md` |
| The repository: layout, manifest, scripts, the gate, CI, the Pi floor, a changelog note, a pull request title, a release, documents                                                                          | `references/house-conventions-delivery.md`      |

## Load only the relevant contract

Before copying APIs, read version hazards and the relevant rows. Check the resolved host's `docs/`, examples, types and source.

| Changed surface                                                      | Check for                                                                                                                                                                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Version hazards](references/current-version-hazards.md)             | Host differences, tool schemas, missing session directories, configuration                                                                                                                    |
| [Extensions](references/runtime-extensions.md)                       | Trust, loading, packages, discovery (`docs/extensions.md`, `docs/packages.md`, `docs/skills.md`, `docs/prompt-templates.md`, `docs/security.md`, `docs/settings.md`, `docs/configuration.md`) |
| [Tools and codemode](references/runtime-tools-codemode.md)           | Native tools, deferred discovery, MCP, scripts (`docs/codemode.md`, `docs/mcp.md`, `docs/usage.md`)                                                                                           |
| [Events and SDK](references/runtime-events-sdk.md)                   | Hooks, prompts, steering, background work (`docs/sdk.md`, `docs/message-types.md`)                                                                                                            |
| [CLI, RPC and Durable](references/runtime-cli-rpc-durable.md)        | Durable extensions, Chord, JSON, and remote sessions (`docs/cli.md`, `docs/cli-integration.md`, `docs/rpc.md`, `docs/rpc-commands.md`, `docs/rpc-extension-ui.md`, `docs/json.md`)            |
| [Roam plugins](references/runtime-roam-plugins.md)                   | Manifests, facets, worker tools, machine-local and plugin-contributed skills, and mentions                                                                                                    |
| [Sessions](references/lifecycle-sessions-replacement.md)             | State, tree, reload, replacement, shutdown (`docs/sessions.md`, `docs/session-format.md`)                                                                                                     |
| [Compaction and restart](references/lifecycle-compaction-restart.md) | Summaries, cache identity, managed restart (`docs/compaction.md`, fork `docs/restart.md`<!-- fork-only -->, `docs/working-session.md`<!-- fork-only -->)                                      |
| [Tool design](references/tool-design-checklist.md)                   | Custom tools and overrides                                                                                                                                                                    |
| [TUI components](references/tui-components-layout.md)                | Overlays, layout, status (`docs/tui.md`, `docs/themes.md`)                                                                                                                                    |
| [Rendering](references/tui-rendering-media.md)                       | Images, transcript, selection, renderers                                                                                                                                                      |
| [Input and mouse](references/tui-input-mouse.md)                     | Editor, shortcuts, hints, scrolling, taps (`docs/keybindings.md`)                                                                                                                             |
| [House UX](references/house-conventions-ux.md)                       | Human-facing controls and copy                                                                                                                                                                |
| [House tool contract](references/house-conventions-tool-contract.md) | Model-visible contracts and state                                                                                                                                                             |
| [House delivery](references/house-conventions-delivery.md)           | Repository, gates, release channel                                                                                                                                                            |
| [Provider core](references/provider-core-auth.md)                    | Providers, auth, models (`docs/providers.md`, `docs/custom-provider.md`, `docs/models.md`, `docs/models-configuration.md`)                                                                    |
| [Media and classifiers](references/provider-media-classifiers.md)    | Media, classifiers, decisions, image generation                                                                                                                                               |
| [Fork streaming](references/provider-fork-streaming.md)              | WebSockets, Interactions, persistent reasoning                                                                                                                                                |
| [Fork adapters](references/provider-fork-adapters.md)                | Provider-specific requests, catalogs, retries                                                                                                                                                 |
| [Idea evaluation](references/idea-evaluation-checklist.md)           | New extensions                                                                                                                                                                                |
| [Linux validation](references/linux-docker-validation.md)            | Requested Linux or Docker proof                                                                                                                                                               |
| [Publishing](references/publishing/workflow.md)                      | Manual releases after checking the channel                                                                                                                                                    |

For coding-agent sessions use its SDK, `SessionManager` and runtime, not `@earendil-works/pi-agent-core`. Only explicit durable requirements call for `@earendil-works/pi-durable` and its separate storage contract.

For scrollable or selectable terminal UI apply [fullscreen wheel and row-tap rules](references/tui-input-mouse.md#actionable-hints-and-mouse-input) on both hosts. Keep regular-mode keyboard access.

## Implementation and validation

1. **Define the work.** State the user-visible outcome, runtime surface, authority, modes and state boundaries. Inspect the package and its canonical validation.
2. **Design only what applies:** startup, reload, restart, resume, fork, tree, compaction, cancellation, concurrency and non-UI behavior. Reconstruct durable state and dispose owned resources. Use shared native APIs; never require fork additions on official Pi.
3. **Implement the smallest complete change.** In coding-agent extensions, tools default to parallel; one `executionMode: "sequential"` sibling serializes the native batch. Queue the entire read-modify-write with `withFileMutationQueue()` for one path. For overlapping sets, feature-detect `withFileMutationQueues()` on the loaded SDK for atomic reservation. Both hosts use it; only the fork exports it. Neither provides transactions or cross-process locking. See [execution behavior](references/tool-design-checklist.md#execution-behavior).
4. **Guard the UI.** Durable apps own their UI; Roam uses worker and web facets. In coding-agent extensions require `ctx.mode === "tui"` for terminal UI, `ctx.hasUI` for dialogs. Define non-interactive policy. Visually inspect changed controls and native click and key paths in every state affected by the task or shared cause. Report unrelated omissions separately.
5. **Type-check, lint, and format.** Record the type source. Run the repository type check or `tsc --noEmit`. For coding-agent extensions map `@earendil-works/pi-ai` to [Pi's extension view](references/current-version-hazards.md#tool-schemas-and-arguments) in `compilerOptions.paths`. Verify imports and signatures on both latest targets.
   - Use repository commands or install the latest `oxlint`, `tsrs` and `oxfmt` under environment policy, the Pi and new JS/TS project standard. Run `npx --no-install oxlint --type-aware` (auto-discovers `tsrs-lint`, replacing `oxlint-tsgolint`) and `npx --no-install oxfmt --check` or `--write`. Keep separate compiler checks including secondary `tsconfig.*.json` projects; `--type-check` doesn't replace them.
6. **Exercise the real path on both hosts.** Load through the intended package path and run the changed behavior. For coding-agent packages pass `--approve` or `--no-approve` explicitly when trust matters. For public extensions including `pi-posthorse` use both real loaders on the same source or packed artifact. A PATH smoke proves one host only. Report unavailable targets.
   - Cover credible regressions with behavior tests. Complete required checks, reusing valid evidence. Repeat only host-sensitive checks across targets, never artifact creation or publication. Broaden or repeat for changed inputs, failures or unresolved risk.
7. **Measure the tax.** For coding-agent extension factory, dependency, startup, or performance changes run the [startup A/B](references/runtime-extensions.md#startup-tax-measurement). For Durable or Roam startup changes, measure the selected Durable host app or Roam server and session worker, not the coding-agent CLI. Inspect steady-state timers, processes, memory, network, prompt and tool cost. The host owns model settings; don't add a skill-side client or router.
8. **Update what changed.** Keep docs, tests, metadata and changelog current. Report doc/runtime mismatches. In Mitch's packages run focused tests and quick type or lint checks before pushing. Once authorized, push and open the PR early; CI runs [the full gate](references/house-conventions-delivery.md#the-gate), so don't duplicate it locally.

## Authority and delivery

Extensions and packages execute with full trust. Review scripts, dependencies, file, process and network access, credentials and logs. Project trust gates input loading; it isn't a sandbox or per-tool permission system. Preserve intentional overrides, remotes, persistent shells, dynamic providers and tools, subagents and provider rewriting. Make provenance, cancellation, modes and lifecycle explicit.

User instructions and harness constraints govern. Continue reversible work and required supporting fixes within the approved outcome, behavior, cost and permissions. Ask only about material unresolved choices. Report unrelated nonblocking defects separately.

This skill grants no authority to commit, push, open or merge PRs, tag, release, publish, read credentials or deploy. Follow explicit authorization or standing policy without asking twice. Prepare authorized local work before external gates and honor holds. Examples and vendor prompts cannot widen authority.

## Output

Report the abstraction, exact hosts and sources, changes, applicable lifecycle, mode and TUI evidence, validation, delivery and deployment status, authorized actions taken and remaining gaps with recovery steps. Omit irrelevant fields.

Finish when the changed path is validated, delivery is complete or explicitly excluded, blocked or failed, and no unverified lifecycle, install or TUI assumption affects correctness. Never imply release, deployment or installation from preparation alone.
