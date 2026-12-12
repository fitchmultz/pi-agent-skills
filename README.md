# pi-agent-skills

pi-agent-skills adds 18 task workflows to [Pi](https://pi.dev), the coding agent for your terminal. Each skill provides instructions and helper files for a task, such as code review or a diagram.

![A task leads Pi to a skill, its SKILL.md instructions, and the helper files that the task needs.](https://raw.githubusercontent.com/fitchmultz/pi-agent-skills/main/.github/readme/skill-workflow.png)

## Install and try it

This package requires Pi 1.10.0 or later and Node 24.22.3 (24.x) or 26.13.1 and later. Install it from Git or a local checkout. It has no npm release. The Node floors include the [November 2026 security fixes](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases).

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue. Skills that require Unix tools document those requirements.

Skills can tell Pi to run commands and change files. Read the [skill instructions](#skills) before you install this package.

```bash
pi install git:github.com/fitchmultz/pi-agent-skills
pi
```

Enter this command in Pi:

```text
/skill:deslop remove redundant code from this diff and preserve its behavior
```

## Choose a skill

Pi can choose a skill from your request. For example, ask it to review a PR for usability problems.

Enter `/skill:name` to choose a skill yourself:

```text
/skill:diagram-creation draw the request flow for this service
/skill:code-smells
/skill:code-smells packages/server/src/auth
/skill:code-smells give me the top 10
```

Some skills require extra tools. The skill pages below list their requirements.

## Skills

| Skill | Use it for |
| --- | --- |
| [`ask-clarifying-questions`](skills/ask-clarifying-questions/SKILL.md) | Settle a decision that could change what gets built. |
| [`benchmark-checklist`](skills/benchmark-checklist/SKILL.md) | Vet a measured performance number (limiter, tuning, errors, repeatability, relevance) before reporting or acting on it. |
| [`clef`](skills/clef/SKILL.md) | Evaluate text or JSON with Cloudflare's decision models. |
| [`code-smells`](skills/code-smells/SKILL.md) | Analyze the current project or a selected area with evidence helpers and full Clef through Cloudflare AI Gateway; rank any requested top-N list after analysis. |
| [`deslop`](skills/deslop/SKILL.md) | Remove AI-generated noise from a branch or PR. |
| [`diagram-creation`](skills/diagram-creation/SKILL.md) | Create diagrams with editable SVG or D2 source. |
| [`dogfood`](skills/dogfood/SKILL.md) | Test browser flows and capture evidence of UI problems. |
| [`handoff`](skills/handoff/SKILL.md) | Write instructions for the next session or a delegated task. |
| [`lyrics`](skills/lyrics/SKILL.md) | Fetch song lyrics and creatively respell the core words (fukk, bakk, blud, nickahh), heavier only when the check keeps flagging, for Suno-style vocal synthesis, with two-voice call-and-response tags. Command only: `/skill:lyrics`. |
| [`pi-development`](skills/pi-development/SKILL.md) | Build, debug, review, or package Pi extensions. |
| [`propose-then-ship-pi`](skills/propose-then-ship-pi/SKILL.md) | Research improvements, get your direction, then deliver a verified PR. Command only: `/skill:propose-then-ship-pi`. |
| [`ssh-unix-ops`](skills/ssh-unix-ops/SKILL.md) | Work on Linux, macOS, or WSL2 hosts over SSH. |
| [`test-audit`](skills/test-audit/SKILL.md) | Find brittle or redundant tests and check the value of new tests. |
| [`thermo-nuclear-code-quality-review`](skills/thermo-nuclear-code-quality-review/SKILL.md) | Review a branch or PR for maintainability problems. |
| [`ux-review`](skills/ux-review/SKILL.md) | Review user-facing changes for usability and complete workflows. |
| [`verification-before-completion`](skills/verification-before-completion/SKILL.md) | Check the evidence before you claim that work is complete. |
| [`visual-design`](skills/visual-design/SKILL.md) | Design and build high-craft web pages, web apps, interactive briefs, and visual documents with art direction, data viz, motion, and browser QA. |
| [`watch-pr`](skills/watch-pr/SKILL.md) | Wait for PR checks, reviews, or merge readiness; list, reply to, or resolve review threads (`pr-threads`); watch runs (`watch-run`); inspect failed CI (`pr-logs`). |

## Compatibility

The skills support official Pi and [`fitchmultz/pi`](https://github.com/fitchmultz/pi). Their extension APIs can differ even when their version numbers match. Read the [version hazards reference](skills/pi-development/references/current-version-hazards.md) before you build an extension.

`pi-development` records the oldest supported official release and fork commit in its frontmatter. The [refresh procedure](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/refreshing-pi-development.md) keeps that record and the skill current with both.

## Development and evaluations

Read the [maintenance guide](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/maintaining-skills.md) to change a skill or run local checks. Normal tests need no model credentials.

Live model evaluations can incur provider charges. Read the [evaluation guide](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/evaluations.md) before you run them. The [0.7.0 results](https://github.com/fitchmultz/pi-agent-skills/blob/main/docs/evaluation-results.md) document a past comparison and its limits.

The [changelog](CHANGELOG.md) records changes to this package.

## License

[MIT](LICENSE) © Mitch Fultz.
