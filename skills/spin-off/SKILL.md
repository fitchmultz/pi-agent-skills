---
name: spin-off
description: "Spin a topic out of this conversation into its own project. Launch a named, independent main Pi session to coordinate it and start work. Not a paste-ready handoff, a child assignment, or a discussion about splitting work."
---

# Spin off a project

Fork the current saved session. Keep the source open and unchanged. The new main can delegate through its own tools; a child, a prompt to paste, or switching this session to another branch won't do. For prompt-only requests use `handoff` instead.

## Launch once

Infer the project, a short descriptive session name, and an existing working directory from the request and workspace. Use the current host unless directed otherwise. Ask only if a consequential choice remains unclear.

Run the [launcher](scripts/spin-off.mjs) from Pi's shell tool using the absolute script path. Replace the example with a concise directive addressed to the new owner:

```sh
node /path/to/spin-off/scripts/spin-off.mjs 'Catalog export' '/projects/catalog' <<'TASK'
Own the product export design. We agreed on CSV with name and price only. Streaming is a suggestion, not a decision. Planning only: no implementation or publishing. The importer and release stay with the source.
The sample in fixtures/products.csv was inspected; large files are untested. Compare streaming with buffering now and recommend one. Tell the source if the importer contract must change.
TASK
```

Include the outcome, decisions vs. proposals, scope, authority and holds, useful evidence, first action, and any coordination needed. The launcher supplies the role change, source ID, no-recursion instruction, claim and project note. If inherited context is distracting, the coordinator can reset its own context **after** recording what it needs, preserving history.

The helper uses `PI_SESSION_FILE` and `PI_SESSION_ID` to start `pi --fork` in detached tmux.

For another host, locate an already readable journal there with the same header ID. An older copy can share that ID but omit recent decisions or holds. In **one shell operation**, compare the current source and destination immediately before launching: count bytes and compute SHA-256 in the same pass over each file on its own host. Run the helper **there** with the verified path and ID only if both lengths and digests match. Keeping the check and launch together avoids another Pi turn appending to the source between them. Never guess a remote path or transfer the journal.

## Verify ownership

The receipt gives the tmux name, directory and **expected** Pi ID. If configured, PocketMux supplies a link only when all three match a live Pi pane. In Intercom, look for the new main by name, directory and a distinct project-specific `workingOn` claim. Use its listed address, not the Pi ID. Without a clear claim, inspect the new pane for actual work on the directive. A terminal, busy indicator or launch receipt alone is not ownership.

Report the name, link or tmux target, and what the coordinator has actually taken on. If unconfirmed, say what's missing. Inspect the existing session for startup prompts or errors. Never launch again just because verification failed or the create result is uncertain.
