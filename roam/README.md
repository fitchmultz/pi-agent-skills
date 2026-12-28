# Pi Agent Skills

Use `@name` in the Roam composer to include a skill in your message.

## Install on Fitch Pi Roam

Install directly from Git:

```sh
pi-roam plugin install git:github.com/fitchmultz/pi-agent-skills
```

Or point Roam at the root of a local checkout:

```sh
pi-roam plugin install /path/to/pi-agent-skills
```

## How skills reach Roam

On Fitch Pi Roam, this plugin registers all 13 skills through `PluginSkills` on both the server and the session worker. The server offers suggestions before a session starts. The worker makes each skill and its references, scripts, templates, and assets available on the conversation's machine.

Official Pi Roam 1.12.0 has no `PluginSkills` registry, so the plugin does nothing there. Run `npm run install:roam` from the package root on the conversation's machine instead.
