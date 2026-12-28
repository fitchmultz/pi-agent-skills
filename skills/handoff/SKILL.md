---
name: handoff
description: "Write a paste-ready continuation or bounded delegation prompt. Manual invocation only: on coding-agent hosts use /skill:handoff continue ... or /skill:handoff delegate ... (continue and delegate are modes, not separate slash commands); on Roam use @handoff; on Durable submit expandBundledSkill('handoff', 'continue ...') or its delegate equivalent. Does not launch another agent."
disable-model-invocation: true
---

# Handoff

Output only a self-contained handoff the user can paste verbatim, without code fences or commentary unless the user explicitly asks for surrounding explanation. Put any requested explanation before the handoff block; in continuation mode, the handoff block still ends at the `---` separator. Address the receiving agent directly in second-person imperative voice, as if the user is instructing it.

Use the current conversation, decisions, constraints, repo state, and evidence. If earlier decisions fell out of active context after compaction, rollover, or a Durable or Roam reset, inspect available `history` or `notes` tools first when present rather than guessing. Preserve relevant user and communication preferences. Summarize useful state, not the transcript or abandoned branches. Distinguish observed facts, user decisions, assumptions, and proposed next steps; never turn a proposal into authorization.

## Choose the mode

On coding-agent hosts, invoke `/skill:handoff continue ...` or `/skill:handoff delegate ...`; `continue` and `delegate` are modes, not separate slash commands. On Roam use `@handoff`. On Durable submit the text from `expandBundledSkill("handoff", "continue ...")` or `expandBundledSkill("handoff", "delegate ...")` (or the host's explicit skill interface).

Obey an explicit mode. Otherwise infer:

- **Continue:** move the conversation to another session, model, or thread.
- **Delegate:** give another agent a bounded task to report back for review or integration.

Ask only if the wrong mode would materially change the result. This skill needs no delegation tool.

## Continue

- Start with exactly: `Continue the conversation from the previous session.`
- Include the goal, important decisions, constraints, relevant repo/worktree state, files or systems inspected, open questions, risks, and the most useful context for resuming.
- Include commands and verification status only when relevant to continuation. Give inspectable evidence paths and the code/environment state they cover; label stale or missing proof so the receiver can reuse valid checks without assuming all checks passed.
- Optimize for continuity. Do not turn a planning conversation into an immediate execution order unless the user wants that.
- End with a plain separator line: `---`. End immediately after it, with no label, note, or placeholder.

## Delegate

- State the exact task first so the receiver can begin without more user text.
- Include necessary context, scope, non-goals, constraints, acceptance criteria, and verification requirements. If delegating from a plan, isolate only that slice.
- Preserve repo and architecture constraints. Give concrete paths and current evidence where needed. State allowed edits or read-only scope, unresolved approval boundaries, and who owns integration. Do not grant the receiver tools, nested delegation, or external-write authority beyond the user and harness permissions.
- Require a concise, task-appropriate completion reply:
  - Always: outcome summary.
  - `Files changed`: only if files were modified.
  - `Verification`: only if commands or checks ran.
  - `Findings`: for research, review, or investigation.
  - `Open questions` or `Risks`: only if any remain.

Stop when the receiver can continue or execute without asking the user to reconstruct context. Do not force irrelevant report sections or vague instructions such as “take a look.”
