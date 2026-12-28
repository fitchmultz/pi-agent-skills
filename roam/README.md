# Pi Agent Skills

Use `@name` in the Roam composer to include a skill in your message.

## Install on Fitch Pi Roam

On Fitch Pi Roam with `fitchmultz/pi#888` (which strips `.npmrc` from staged Git copies), install directly from Git:

```sh
pi-roam plugin install git:github.com/fitchmultz/pi-agent-skills
```

Or point Roam at the root of a local checkout (also works on earlier Fitch Pi Roam builds with `PluginSkills`):

```sh
pi-roam plugin install /path/to/pi-agent-skills
```

## How skills reach Roam

On Fitch Pi Roam, this plugin registers all 13 skills through `PluginSkills` on both the server and the session worker. The server offers suggestions before a session starts. The worker makes each skill and its references, scripts, templates, and assets available on the conversation's machine.

Official Pi Roam 1.12.0 does not include `PluginSkills` or the Fitch Pi `.npmrc` staging fix (`fitchmultz/pi#888`), so direct `git:` plugin installs are refused and a local plugin install does nothing there. Run `npm run install:roam` (`scripts/install-roam-skills.mjs`) from the package root on the conversation's machine instead.
