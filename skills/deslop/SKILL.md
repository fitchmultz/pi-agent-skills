---
name: deslop
description: "Remove AI noise from code diffs (TypeScript, Rust, C, tests) and existing prose, docs, PR descriptions, or drafts. Preserve behavior and meaning."
---

# Deslop

Prefer deletion and small, local edits over rewrites. Match the surrounding code or the writer's voice.

## Set the scope

### Code or repository diff

1. Run `git status --short` first. Treat pre-existing dirty files as user-owned until proven otherwise.
2. Use the stated base, otherwise `main` or the repository's integration branch. Ask only if the choice materially changes the diff.
3. Inspect `git diff <base>...HEAD`, staged changes (`git diff --cached`), and unstaged changes (`git diff`). Handle untracked files separately and only when requested.
4. Read around the changes for behavior and style. Edit only the requested changed hunks, including any docs or comments in scope.

### Writing or copy

Work on the requested doc or comment hunks in a diff, or the specific file, README, PR description, or pasted draft the user named. A standalone draft needs no repository pass.

Preserve the audience, intent, factual claims, technical details, and useful structure. Check claims against the supplied evidence or implementation. Keep uncertainty visible rather than polishing an unsupported assertion into a promise.

## Clean code

For TypeScript, Rust, or C hunks, read [references/code-patterns.md](references/code-patterns.md).

- Cut comments that narrate syntax, types, or obvious steps. Keep invariants, `SAFETY:` reasoning, security boundaries, and non-obvious external contracts.
- Remove temporary debug logs, commented-out code, dead helpers and branches, speculative guards, and invented caps once you can rule out a real contract.
- Inline one-use pass-through wrappers and factories. Remove obsolete compatibility paths when no supported caller needs them.
- Replace hand-rolled loops or helpers with language, standard library, or repository primitives only when their semantics match.

### Casts

Remove chained assertions (`x as A as B`) and widen-then-assert patterns (`const x: unknown = known; … x as T`) when the value already has a precise type or a typed replacement exists in the hunk. Exempt `as const`.

Prefer `satisfies`, narrowing, inferred predicates, or an existing boundary parser. After simplifying either pattern, retain an assertion only with a preceding `SAFETY:` or equivalent comment stating the verified invariant. Never invent a justification.

If the producer is off-hunk or no local replacement compiles, leave the original unchanged and report the skip. Don't ban `unknown`, `typeof`, or mocks.

### Catches and async

- Remove catches that only rethrow the same error. If a catch swallows an error, remove it only when proven redundant. Leave unclear cases alone.
- Keep catches that add context or handle real I/O, parse, trust, security, or containment boundaries.
- Strip pointless `async` wrappers only if promise and error semantics stay identical. Never remove `return await` wholesale: it can preserve stack traces and let a local `try/catch` handle rejection.

### Tests

Trace table values to their actual producer, type, and boundary.

- Keep malformed inputs at external, untyped, or deserialized boundaries. Remove a value only if the typed internal producer cannot emit it and only an impossible mock supplies it.
- Keep `it.each` and `describe.each` for multiple meaningful cases. Collapse single-case wrappers and needless nested tables. Reuse local test helpers.
- Trim or flag assertions that just echo a stub's return value. Preserve checks of observable behavior.

## Clean writing

For docs, PR descriptions, READMEs, or standalone prose and copy, read [references/writing-patterns.md](references/writing-patterns.md).

- Lead with the point. Cut preambles, commentary about the writing, hollow recaps, and unsolicited caveats. Tie uncertainty to evidence.
- Replace jargon and puffery such as *delve*, *tapestry*, *landscape*, *seamlessly*, *robust*, *leverage*, and *comprehensive* with concrete actions and results. Use one term per concept.
- State the point directly instead of scripting a contrast: “not just X, it's Y,” “X, not Y,” or “less about X and more about Y.” Keep distinctions that change what readers do.
- Cut padding added to make lists of three. Smooth out repeated em-dash interruptions, bold-label bullets, and fragmented headings. Keep lists and tables that help readers scan.

## Verify and finish

Recheck the diff for behavior or meaning changes, unrelated churn, and remaining noise. Run relevant tests and type checks for code or type edits. Reuse existing coverage rather than adding tests that freeze the cleaned-up source. For comments or prose alone, inspect the edits and read them aloud. Honor repository-required checks.

Stop when the requested material is clean or further edits would change behavior or meaning, expand scope, or require a product decision.

For repository edits, report the base, files changed, validation, and skipped cleanup with reasons. For a standalone draft or copy-paste message, return only the finished text, without a preamble, code fence, or commentary unless a summary was requested.
