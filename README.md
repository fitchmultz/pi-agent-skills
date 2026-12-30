# pi-agent-skills

Give [Pi](https://pi.dev) 13 reusable workflows for tasks like reviewing a pull request, testing a terminal app, or drawing an architecture diagram. Each skill includes instructions and, where needed, scripts, templates, or examples.

![A task leads Pi to a skill, its SKILL.md instructions, and the helper files that the task needs.](https://raw.githubusercontent.com/fitchmultz/pi-agent-skills/main/.github/readme/skill-workflow.png)

## Install and try it

Use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.12.0 or later with Node.js 26.13.1+ (Node 24 remains within the declared range but is not CI-qualified). Install from Git; there is no npm release.

```sh
pi install git:github.com/fitchmultz/pi-agent-skills
pi
```

In Pi, try this on a branch you’re reviewing:

> /skill:ux-review Review the checkout changes. Can a customer recover if payment fails?

Pi can also choose a skill from a plain-language request. Use `/skill:name` to choose one yourself. Four manual-only skills (`code-smells`, `handoff`, `lyrics`, and `ux-review`) require explicit invocation.

## Choose your host

The same 13 skills are available across three hosts on both distributions: each host offers 9 skills to the model and keeps `code-smells`, `handoff`, `lyrics`, and `ux-review` available by explicit request. (`spin-off` requires a saved coding-agent session and `tmux`, so stock Durable and Roam fall back to native session controls, a plain handoff prompt, or explicit `handoff` invocation via `@handoff` on Roam or `expandBundledSkill("handoff", ...).text` on Durable.)

| Host                         | Official Pi 1.12.0+                            | Fitch Pi 1.12.0+                                                |
| ---------------------------- | ---------------------------------------------- | --------------------------------------------------------------- |
| Coding agent                 | `pi install`, then `/skill:name`               | `pi install`, then `/skill:name`                                |
| `@earendil-works/pi-roam`    | Install on the execution machine, then `@name` | Load the bundled Roam plugin (or install locally), then `@name` |
| `@earendil-works/pi-durable` | Register the skills extension                  | Register the skills extension                                   |

### Roam

Roam requires Node.js 26.15.1 or later and doesn't read `package.json#pi.skills`.

**Fitch Pi Roam (plugin):** This package ships a standalone Roam plugin (`chord.plugins: ["roam"]`, plugin `fitchmultz.skills`) that registers all 13 skills and their 113 companion files through `PluginSkills` on both the server and the session worker. On Fitch Pi Roam with `fitchmultz/pi#888` (which strips `.npmrc` from staged Git copies), install directly from Git (or use **Add plugin** on Roam's **Plugins** page with `git:github.com/fitchmultz/pi-agent-skills` and enable `fitchmultz.skills`); earlier Fitch Pi Roam builds with `PluginSkills` can install from a local checkout instead:

```sh
pi-roam plugin install git:github.com/fitchmultz/pi-agent-skills
# Or from a local checkout:
pi-roam plugin install /path/to/pi-agent-skills
```

Start-screen and session `@` pickers then surface every skill (including manual-only `@code-smells`, `@handoff`, `@lyrics`, and `@ux-review`), and the worker materializes `SKILL.md` and companion files on the conversation's machine on demand. Enabled project and home filesystem skills take precedence over a bundled plugin skill of the same name; disabling filesystem switches keeps the plugin skills active. Node scripts, tooling, or custom Node setups that want the bundled `PluginSkill[]` data directly can import `loadBundledPluginSkills()` from `@fitchmultz/pi-agent-skills/roam` (do not import `./roam` inside a Roam plugin facet because it resolves `skills/` via `import.meta.url`, which Chord's facet loader refuses).

**Official Pi Roam 1.12.0 (machine-local install):** Official Pi Roam 1.12.0 does not include `PluginSkills` or the Fitch Pi `.npmrc` staging fix (`fitchmultz/pi#888`), so `pi-roam plugin install git:github.com/fitchmultz/pi-agent-skills` is refused (due to the repository's root `.npmrc`) and a local plugin install degrades to a clean no-op. From a checkout of this repository on the machine where the conversation runs, install into `~/.config/pi/skills`:

```sh
npm run install:roam
```

This runs `node scripts/install-roam-skills.mjs` and links the skills into `~/.config/pi/skills`. Keep the checkout in place, or use `npm run install:roam -- --mode copy` for a self-contained copy. In Roam, type `@watch-pr` or `@lyrics`. A project skill with the same name takes precedence.

The installer leaves existing personal skills in place and installs the rest. To back up and replace just one conflict, run `npm run install:roam -- --replace handoff`. Run `npm run install:roam -- --uninstall` to remove only managed entries.

### Durable

Bare Durable doesn't discover skills. Add this Git package to your app's dependencies, then install the bridge alongside the coding tools in the registry you pass to `Harness.open`:

```js
import { createRegistry } from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createBundledSkillsExtension, expandBundledSkill } from "@fitchmultz/pi-agent-skills/durable";

const registry = createRegistry();
registry.install(createCodingTools());
registry.install(createBundledSkillsExtension());

// For an explicit request, submit this text as user input.
const { text } = expandBundledSkill("lyrics", "check verse 1");
```

The execution environment must be able to read the package paths in the prompt. The separate [fitchmultz/pi-durable](https://github.com/fitchmultz/pi-durable) Cloudflare app has its own skill storage and is outside this matrix.

## Skills

| Skill                                                        | Use it for                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`benchmark-checklist`](skills/benchmark-checklist/SKILL.md) | Check whether a performance measurement is repeatable and relevant.                                                                                                                                                                   |
| [`code-smells`](skills/code-smells/SKILL.md)                 | Find and rank maintainability problems without editing code. The independent source review requires Gemini Helium High via Cloudflare AI Gateway. Invoke explicitly with `/skill:code-smells`, `@code-smells`, or the Durable bridge. |
| [`deslop`](skills/deslop/SKILL.md)                           | Remove AI noise from diffs or named files, modules, or directories in any language, and tighten existing docs, PR descriptions, messages, and drafts.                                                                                 |
| [`diagram-creation`](skills/diagram-creation/SKILL.md)       | Create high-craft technical diagrams with editable HTML, SVG, or D2 source.                                                                                                                                                           |
| [`dogfood`](skills/dogfood/SKILL.md)                         | Test real workflows in a browser, macOS app, or terminal UI, including independent checks of changed user journeys.                                                                                                                   |
| [`handoff`](skills/handoff/SKILL.md)                         | Write instructions for the next session or a delegated task. Invoke explicitly with `/skill:handoff`, `@handoff`, or the Durable bridge.                                                                                              |
| [`lyrics`](skills/lyrics/SKILL.md)                           | Find and respell lyrics for vocal synthesis. Invoke explicitly with `/skill:lyrics`, `@lyrics`, or the Durable bridge.                                                                                                                |
| [`pi-development`](skills/pi-development/SKILL.md)           | Build, debug, review, or package coding-agent extensions, Durable integrations, or Roam plugins.                                                                                                                                      |
| [`spin-off`](skills/spin-off/SKILL.md)                       | Launch a named, independent Pi coordinator for a project with a copy of this session’s history. Requires a saved session and tmux.                                                                                                    |
| [`ssh-unix-ops`](skills/ssh-unix-ops/SKILL.md)               | Work on Linux, macOS, or WSL2 hosts over SSH.                                                                                                                                                                                         |
| [`ux-review`](skills/ux-review/SKILL.md)                     | Review user-facing changes for usability and complete workflows. Invoke explicitly with `/skill:ux-review`, `@ux-review`, or the Durable bridge.                                                                                      |
| [`visual-design`](skills/visual-design/SKILL.md)             | Design and build web pages, apps, and illustrated reports, then check them in a browser.                                                                                                                                              |
| [`watch-pr`](skills/watch-pr/SKILL.md)                       | Follow PR checks and reviews, inspect failed jobs, and respond to review threads.                                                                                                                                                     |

## Compatibility and permissions

Apple Silicon macOS and Linux are tested. Windows support is best-effort; please file an issue or PR for Windows bugs. Some skills require Unix tools or service credentials. Skills can direct Pi to run commands and edit files, so review the linked instructions before use.

## More docs

- [Maintaining skills](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/maintaining-skills.md) and [updating Pi compatibility](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/refreshing-pi-development.md)
- [How evaluations work](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/evaluations.md) and [0.7.0 comparison results](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/evaluation-results.md)
- [Changelog](CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-agent-skills/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands. See [skills/](skills/) for installed instructions.

## License

[MIT](LICENSE) © Mitch Fultz.
