# Pi Roam plugins and skills

Official Pi Roam and Fitch Pi Roam use `@earendil-works/pi-roam` `1.12.0` at the [verified floors](current-version-hazards.md#targets-and-floors). Use the **Roam** Node minimum in the Component table, not the coding-agent minimum. A Chord server coordinates per-session workers running a Durable `Harness` and serves web and native clients. Roam uses the `PI_ROAM_*` environment namespace and depends on neither `pi-coding-agent` nor `pi-tui`. A coding-agent extension is not a plugin. If the change only adds instructions, skip the plugin and [install the skill on the execution machine](#skill-discovery-and-mentions).

## Package and name a plugin

Start with `docs/writing-plugins.md`, `docs/plugins.md`, `docs/names.md`, and `examples/hello/` from the target package. `pi-roam plugin new <folder> --name <name> --description <text>` creates the project and can add it to a running Pi. Use an isolated installation for experiments.

1. **Discovery:** Chord finds facet folders. A single plugin can live at the repository root or in `src/`. For a suite, list folders or globs in `package.json#chord.plugins`, for example `"chord": { "plugins": ["plugins/*"] }`. The folder identifies the plugin to Chord, not to Roam.
2. **Identity:** Roam reads each plugin's `plugin.json` without executing code. Give an external plugin a qualified `name`, `version`, `title`, and `description`. List required running plugins in `requires`. In `plugin.ts`, call `plugin("acme.notes")` with the same name and build the plugin's names from that object. Do not derive identity from the npm package name.
3. **Packaging:** use `"type": "module"` and keyword `pi-roam-plugin`. Declare `@earendil-works/pi-roam` in `peerDependencies` with `^<tested>` (for example `^1.12.0`) and pin that tested version exactly in `devDependencies`. Never use a `"*"` peer or bundle a second runtime via `dependencies`. Ship the TypeScript sources and manifest. Expose only public contracts such as `./contract` and `./contract.web` through `exports`, not facet entry points. Extend `@earendil-works/pi-roam/tsconfig.plugin.json` for type checking.

## Choose a facet

Use `plugin` and `defineFacet` from `@earendil-works/pi-roam/v1`. Each facet is a default export built with `defineFacet((host, self) => { … })`; provide only the facets needed. Keep shared declarations in `contract.ts` and facet-specific ones in `contract.<facet>.ts`.

| Facet       | Runs as                                                 | Public API                                                                          |
| ----------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `server.ts` | Trusted server, once per Pi: storage, routes, and kinds | `@earendil-works/pi-roam/v1/server`                                                 |
| `worker.ts` | Session agent: tools, prompt sections, and hooks        | `@earendil-works/pi-roam/v1/worker` and `@earendil-works/pi-roam/v1/worker/harness` |
| `web.tsx`   | Person using a tab: views, controls, and feedback       | `@earendil-works/pi-roam/v1/web`                                                    |

For an action on a kind, use `thingTools`. For contributions that shape the agent, register `thingHarness(self, Kind, part)`. The worker supplies held things of that kind and session objects. `HeldThings` tracks what the agent holds; `SessionHarness` exposes the open harness. Respect changing grants and lifetimes. Read `docs/harness.md` and `docs/sessions.md` before carrying a reference across calls.

Import `defineTool` from the **worker/harness** subpath for Roam's typed result, `direct`, and `scope` options. Plugin tools default to Code Mode. Declare `structuredOutputSchema` and provide `structuredOutput` on success; `answered(value)` supplies both the model text and script value. Set `direct: true` to offer a tool to the model too, or `scope: "main"` to exclude subagents. Do not rely on coding-agent tools such as [tool_search](runtime-tools-codemode.md#native-tools-and-deferred-tool-discovery) or [background_command](runtime-cli-rpc-durable.md#detached-shell-jobs); neither is offered to the Roam model. Keep UI in the web facet, without coding-agent checks for ctx.mode or ctx.hasUI. Follow `docs/ui-extension-points.md` and `docs/page.md` to build with Roam's native UI primitives, component tokens, and registries such as `toolCard` and `entryRenderer` across both desktop and narrow mobile viewports. Use [Durable task and replay rules](runtime-cli-rpc-durable.md#optional-durable-integration) for work that survives the worker.

## Skill discovery and mentions

The prompt plugin scans the conversation's machine and folder through its `ExecutionEnv`, not the browser's filesystem or necessarily the server's. Check Project skills and Home folder skills switches. With both on, the order is:

1. `<folder>/.pi/skills`.
2. `.agents/skills` in that folder and then each ancestor through the first Git root, or the filesystem root if none. The home location counts as a user source only.
3. `~/.config/pi/skills`, then `~/.agents/skills`.

Install the entire skill directory including helpers there. Roam ignores `~/.pi/agent`, `package.json#pi.skills`, and ignore files. Keep `SKILL.md` frontmatter in the supported YAML subset: `name`, `description`, and `disable-model-invocation`. The model gets an XML `<available_skills>` catalog with names, descriptions, and absolute paths. `disable-model-invocation: true` omits the skill from the catalog but still allows explicit mention. Pick `@<name>` in the composer to include its body inline. There is no `/skill:` command; `/` at message start lists prompt templates.

By default the coding tools plugin supplies direct `read`, `write`, `edit`, and `bash` on the conversation machine in its working folder. Resolve helpers against the skill's location. Verify the catalog, an explicit manual-only mention, and a real helper there. Sources: `plugins/prompt/{skills-found,skill-file,skills-section,skill-mention}.ts` and `plugins/tools/worker.ts`.

## Verify both distributions

Run the scaffold's type and formatting checks and `pi-roam plugin check .`. Exercise the facets with `@earendil-works/pi-roam/v1/testing` (see `docs/testing.md`), then load the shipped package on each target and try the action from the client through the worker. Verify the selected machine, tool output, and displayed result.

At the floors, `plugins/prompt`, `plugins/tools`, and `plugins/harness` match upstream. Check the selected fork's `FORK.md` and source for retained differences: migration safeguards, live transcript calls, file-search cancellation, and test fixture staging. Fitch Roam also inherits fork Durable, Env, and Chord changes, including Codemode module v5 rather than official v3. Resume interrupted scripts on the matching runtime.
