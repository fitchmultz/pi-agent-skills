# Pi Roam plugins and skills

Official Pi Roam and Fitch Pi Roam use `@earendil-works/pi-roam` `1.12.0` at the [verified floors](current-version-hazards.md#targets-and-floors). Use the **Roam** Node minimum in the Component table, not the coding-agent minimum. A Chord server coordinates per-session workers running a Durable `Harness` and serves web and native clients. Roam uses the `PI_ROAM_*` environment namespace and depends on neither `pi-coding-agent` nor `pi-tui`. A coding-agent extension is not a plugin. If the change only adds instructions on official Pi Roam, skip the plugin and [install the skill on the execution machine](#skill-discovery-and-mentions); Fitch Pi Roam also lets a plugin contribute bundled skills through its skill registry.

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

Fitch Pi Roam submissions steer by default: pending steers arrive together in order and follow-ups run one at a time. Official Roam defaults busy inputs to follow-up and both queue modes to `"all"`. Set `whenBusy` and the queue mode explicitly when behavior must match. Keep Roam's transcript author separate from model sender metadata on a custom input entry.

To update conversation documents atomically on Fitch Pi Roam, contribute an extension through `HarnessPlugins` as described in `docs/harness.md#submission-admission`<!-- fork-only -->. Use the [Durable admission hook](runtime-cli-rpc-durable.md#input-admission), not an after-run hook.

## Skill discovery and mentions

The prompt plugin scans the conversation's machine and folder through its `ExecutionEnv`, not the browser's filesystem or necessarily the server's. Check Project skills and Home folder skills switches. With both on, the order is:

1. `<folder>/.pi/skills`.
2. `.agents/skills` in that folder and then each ancestor through the first Git root, or the filesystem root if none. The home location counts as a user source only.
3. `~/.config/pi/skills`, then `~/.agents/skills`.

Install the entire skill directory including helpers there. Roam ignores `~/.pi/agent`, `package.json#pi.skills`, and ignore files. Keep `SKILL.md` frontmatter in the supported YAML subset: `name`, `description`, and `disable-model-invocation`. The model gets an XML `<available_skills>` catalog with names, descriptions, and absolute paths. `disable-model-invocation: true` omits the skill from the catalog but still allows explicit mention. Pick `@<name>` in the composer to include its body inline. There is no `/skill:` command; `/` at message start lists prompt templates.

By default the coding tools plugin supplies direct `read`, `write`, `edit`, and `bash` on the conversation machine in its working folder. Resolve helpers against the skill's location. Verify the catalog, an explicit manual-only mention, and a real helper there.

### Plugin-contributed skills (fork only)

Fitch Pi Roam adds `PluginSkills`<!-- fork-only --> and `PluginSkill`<!-- fork-only --> on `@earendil-works/pi-roam/v1/prompt` (also re-exported on `@earendil-works/pi-roam/v1/worker` and `@earendil-works/pi-roam/v1/worker/prompt`<!-- fork-only -->). Contribute the exact same bundled skills from **both** `server.ts` and `worker.ts` (no web facet is needed):

- **Server + worker split:** Before a session starts, the server supplies pre-session/start-screen `@` composer suggestions (names and descriptions only; no bodies or companion bytes are sent to the browser). Inside an existing session, the session worker supplies the session `@` composer suggestions and owns materialization, `<available_skills>` inclusion, and `@` mention expansion. A worker-only contribution therefore appears only inside existing sessions.
- **Shape and atomic materialization:** Each `PluginSkill` has a lowercase slug `id` (`[a-z0-9][a-z0-9-]{0,63}`), complete `SKILL.md` `text`, and optional `files` entries (`{ path, content }` with unique relative POSIX paths beside `SKILL.md` and UTF-8 string or `Uint8Array` bytes). On the conversation machine, the worker materializes companions atomically under `<uploads>/.plugin-skills/<plugin>/<hash12>/<skill.id>/` (where `<plugin>` is the sanitized Chord plugin discovery path, not the `plugin.json` manifest name) before finalizing `SKILL.md`, preserving binary bytes (such as `.woff2` fonts) without execute bits; invoke scripts with their interpreter. Changing the document or any companion gives the skill a new content-addressed directory so concurrent workers do not overwrite each other.
- **Precedence, switches, and manual-only skills:** Enabled project and home filesystem skills override a bundled plugin skill of the same name. Disabling filesystem skill switches leaves bundled plugin skills active. A `disable-model-invocation: true` skill stays out of `<available_skills>` while appearing in `@` pickers and expanding with a `source: "plugin"` binding so an explicit plugin pick stays bound even if filesystem discovery finishes later.
- **Cross-host feature detection:** Official Pi Roam `1.12.0` ships `@earendil-works/pi-roam/v1/prompt` without `PluginSkills` or `PluginSkill`, and Chord validates static ESM imports against the host at build time. For a plugin that targets both distributions, never statically import `PluginSkills` or `PluginSkill` (including `import type` of `PluginSkill`) from any `@earendil-works/pi-roam/*` subpath; define a local structural type for your skill entries instead while keeping shared types such as `Registry` from `@earendil-works/pi-roam/v1`. Also never import `@earendil-works/pi-roam/v1/worker/prompt` or use dynamic `import()`. Instead, import the shared prompt namespace and feature-detect the registry structurally, and resolve packaged skill files via `pluginFile` from `@earendil-works/chord/plugins` (never `import.meta.url`, `__dirname`, or `__filename`):

```ts
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { defineFacet, type Registry } from "@earendil-works/pi-roam/v1";
import * as promptApi from "@earendil-works/pi-roam/v1/prompt";

type BundledSkill = {
  readonly id: string;
  readonly text: string;
  readonly files?: readonly { readonly path: string; readonly content: string | Uint8Array }[];
};
type SkillsRegistry = Registry<readonly BundledSkill[], unknown>;

function detectPluginSkills(): SkillsRegistry | undefined {
  const candidate: unknown = Reflect.get(promptApi, "PluginSkills");
  return typeof candidate === "object" && candidate !== null && Reflect.get(candidate, "kind") === "registry"
    ? (candidate as SkillsRegistry)
    : undefined;
}

export default defineFacet((_host, self) => {
  const registry = detectPluginSkills();
  if (registry === undefined) return;
  const skillDir = resolve(dirname(pluginFile("plugin.json")), "..", "skills", "review");
  self.contribute(registry, [
    {
      id: "review",
      text: readFileSync(join(skillDir, "SKILL.md"), "utf8"),
      files: [{ path: "refs/checks.md", content: readFileSync(join(skillDir, "refs", "checks.md"), "utf8") }],
    },
  ]);
});
```

When the registry is absent on official Pi Roam `1.12.0`, the facet degrades to a clean no-op and users keep using machine-local skill folders.

Sources: `plugins/prompt/{skills-found,skill-file,skills-section,skill-mention,skills-held,plugin-skills,skill-expansion}.ts`, `src/api/v1/worker/plugin-skills.ts`, and `plugins/tools/worker.ts`.

## Verify both distributions

Run the scaffold's type and formatting checks and `pi-roam plugin check .`. Exercise the facets with `@earendil-works/pi-roam/v1/testing` (see `docs/testing.md`), then load the shipped package on each target and try the action from the client through the worker. Verify the selected machine, tool output, and displayed result.

At the floors, `plugins/tools` matches upstream while Fitch Roam extends `plugins/prompt` (plugin-contributed skills with companion files and composer surfacing) and `plugins/harness` (authorized conversation location moves), alongside `plugins/environments` and `plugins/things` fork additions. Check the selected fork's `FORK.md` and source for those additions and retained differences: migration safeguards, live transcript calls, file-search cancellation, and test fixture staging. Fitch Roam also inherits fork Durable, Env, and Chord changes, including Codemode module v6 rather than official v3. Resume interrupted scripts on the matching runtime.
