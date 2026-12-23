# pi-agent-skills

Give [Pi](https://pi.dev) 19 reusable workflows for tasks like reviewing a pull request, testing a terminal app, or drawing an architecture diagram. Each skill includes instructions and, where needed, scripts, templates, or examples.

![A task leads Pi to a skill, its SKILL.md instructions, and the helper files that the task needs.](https://raw.githubusercontent.com/fitchmultz/pi-agent-skills/main/.github/readme/skill-workflow.png)

## Install and try it

Use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.11.0 or later with Node.js 24.22.3+ within 24.x or 26.13.1+. Install from Git; there is no npm release.

```sh
pi install git:github.com/fitchmultz/pi-agent-skills
pi
```

In Pi, try this on a branch you’re reviewing:

> /skill:ux-review Review the checkout changes. Can a customer recover if payment fails?

Pi can also choose a skill from a plain-language request. Use `/skill:name` to choose one yourself. Two skills are command only, as marked below.

## Skills

| Skill | Use it for |
| --- | --- |
| [`ask-clarifying-questions`](skills/ask-clarifying-questions/SKILL.md) | Settle a decision that could change what gets built. |
| [`benchmark-checklist`](skills/benchmark-checklist/SKILL.md) | Check whether a performance measurement is repeatable and relevant. |
| [`clef`](skills/clef/SKILL.md) | Evaluate text or JSON with Cloudflare's decision models. |
| [`code-smells`](skills/code-smells/SKILL.md) | Find and rank maintainability problems without editing code. The independent source review requires Gemini Helium High via Cloudflare AI Gateway. |
| [`deslop`](skills/deslop/SKILL.md) | Remove AI-generated noise from a branch or PR. |
| [`diagram-creation`](skills/diagram-creation/SKILL.md) | Create diagrams with editable SVG or D2 source. |
| [`dogfood`](skills/dogfood/SKILL.md) | Try real workflows in a browser or terminal UI and document reproducible problems. |
| [`handoff`](skills/handoff/SKILL.md) | Write instructions for the next session or a delegated task. |
| [`lyrics`](skills/lyrics/SKILL.md) | Find and respell lyrics for vocal synthesis. Command only: `/skill:lyrics`. |
| [`pi-development`](skills/pi-development/SKILL.md) | Build, debug, review, or package Pi extensions. |
| [`propose-then-ship-pi`](skills/propose-then-ship-pi/SKILL.md) | Research improvements, get your direction, then deliver a verified PR. Command only: `/skill:propose-then-ship-pi`. |
| [`spin-off`](skills/spin-off/SKILL.md) | Launch a named, independent Pi coordinator for a project with a copy of this session’s history. Requires a saved session and tmux. |
| [`ssh-unix-ops`](skills/ssh-unix-ops/SKILL.md) | Work on Linux, macOS, or WSL2 hosts over SSH. |
| [`test-audit`](skills/test-audit/SKILL.md) | Find brittle or redundant tests and check the value of new tests. |
| [`thermo-nuclear-code-quality-review`](skills/thermo-nuclear-code-quality-review/SKILL.md) | Review a branch or PR for maintainability problems. |
| [`ux-review`](skills/ux-review/SKILL.md) | Review user-facing changes for usability and complete workflows. |
| [`verification-before-completion`](skills/verification-before-completion/SKILL.md) | Check the evidence before you claim that work is complete. |
| [`visual-design`](skills/visual-design/SKILL.md) | Design and build web pages, apps, and illustrated reports, then check them in a browser. |
| [`watch-pr`](skills/watch-pr/SKILL.md) | Follow PR checks and reviews, inspect failed jobs, and respond to review threads. |

## Compatibility and permissions

Apple Silicon macOS and Linux are tested. Windows support is best-effort; please file an issue or PR for Windows bugs. Some skills require Unix tools or service credentials. Skills can direct Pi to run commands and edit files, so review the linked instructions before use.

## More docs

- [Maintaining skills](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/maintaining-skills.md) and [updating Pi compatibility](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/refreshing-pi-development.md)
- [How evaluations work](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/evaluations.md) and [0.7.0 comparison results](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/evaluation-results.md)
- [Changelog](CHANGELOG.md)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-agent-skills/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands. See [skills/](skills/) for installed instructions.

## License

[MIT](LICENSE) © Mitch Fultz.
