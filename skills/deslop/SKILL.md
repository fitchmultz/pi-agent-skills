---
name: deslop
description: "Remove AI noise from code diffs or named files, modules, or directories in any language and from existing docs, PR descriptions, messages, or drafts. Not new features, bug fixes, reviews, or first drafts."
---

# Deslop

Prefer deletion and small edits. Judge code by the repository's automated checks and invariants; for prose, match the writer's voice. Preserve intended capabilities and meaning.

## Set the scope

For repository work, run `git status --short` first. Protect uncommitted hunks outside the requested scope, even in a file you're cleaning. Staged and unstaged hunks within the requested scope are editable; do not treat every dirty file as off-limits.

- **Branch or PR (default):** Use the stated base, otherwise `main` or the repository's integration branch. Ask only if the choice materially changes the diff. Inspect `git diff <base>...HEAD`, staged changes (`git diff --cached`), and unstaged changes (`git diff`). Edit only the requested changed hunks, including docs and comments. Include untracked files only when requested.
- **Named file, module, or directory:** Clean the requested area, including unchanged lines unless the request limits edits to the diff. Read callers and producers for context without expanding the edit scope.
- **Standalone writing:** Work directly on the supplied draft, PR description, or message. No repository pass needed.

## Clean code

For TypeScript, Rust, or C, read [references/code-patterns.md](references/code-patterns.md).

- Preserve external APIs, documented limits, platform rules, and security and trust boundaries. Keep caps, throttles, fail-closed gates, and fallbacks only when justified by a real requirement, platform constraint, or realistic failure. Check callers and documentation when unsure. Remove demonstrably invented restrictions in scope.
- Remove unrequested flags, options, and config knobs. Undo unrelated config and formatting churn within scope. Cut temporary debug logs, commented-out code, and dead imports, exports, helpers, and branches. Drop duplicate paths and obsolete compatibility shims once no supported caller needs them.
- Inline one-use pass-through wrappers and factories only when they add indirection without managing lifetime, binding a receiver, or supplying real defaults. Prefer language, standard library, or repository primitives when their semantics match.
- Keep code comments only for non-obvious invariants, `SAFETY:` reasoning, lifetime boundaries, external contracts, and upstream defects or platform quirks that explain surprising code. Move enforceable constraints into types or checks. Cut syntax narration and patch history from permanent docs.

### Casts

Look for chained assertions (`x as unknown as T`) and widening a known value to `unknown` just to assert its original type. Restore the typed value or fix the type at its producer when scope permits. For a local fix, try narrowing, `satisfies`, an inferred predicate, or an existing boundary parser. Don't add a new rejection path just to remove a cast.

Prefer type-level narrowing to assertions. Keep an assertion only when the compiler can't express a verified invariant and repository policy permits it. Never manufacture a `SAFETY:` comment. Leave `as const` alone. Don't ban `unknown`, `typeof`, or mocks.

In a diff-only cleanup, never edit an off-hunk producer. If no local replacement compiles and preserves behavior, leave the assertion unchanged and note why you skipped it.

### Catches and async

- Remove catches that only rethrow the same error. Remove a swallow only when proven redundant. Leave unclear cases alone.
- Keep catches that add context or handle real I/O, parse, trust, security, or containment boundaries.
- Strip pointless `async` wrappers only if promise and error semantics stay identical. Never remove `return await` wholesale: it can preserve stack traces and let a local `try/catch` handle rejection.

### Tests

Trace inputs to their actual producer, type, and boundary. A test that fabricates a condition shows how the code responds, not whether a real caller can trigger the failure.

- Keep malformed inputs at external, untyped, or deserialized boundaries. Remove a value only if the typed internal producer cannot emit it and only an impossible mock supplies it.
- Keep `it.each` and `describe.each` for multiple meaningful cases. Collapse single-case wrappers and needless nested tables. Reuse local test helpers.
- Trim or flag assertions that just echo a stub's return value. Preserve checks of observable behavior.

## Clean writing

For docs, PR descriptions, messages, or other prose, read [references/writing-patterns.md](references/writing-patterns.md).

- Lead with the point and enough context for a new reader. Preserve intent, technical details, uncertainty, and evidence-backed claims.
- Write like a peer. Keep every legitimate ask, question, commitment, and deadline, and preserve quoted evidence, code spans, and error strings verbatim. Tighten wordy asks or commitments while preserving their full meaning. Cut only filler, sales pitches, process narration, and unsolicited offers or follow-up menus.
- Keep visual formatting light.

## Verify and finish

Recheck the edits for unintended behavior or meaning changes, unrelated churn, and remaining noise. For code or type edits, run relevant tests, type checks, linters, and applicable sanitizer and undefined behavior checks. Reuse existing coverage rather than adding tests that freeze the cleaned-up source. Honor repository-required checks.

Stop when the material is clean or further edits would change intended behavior or meaning, expand scope, or require a product decision.

For paste-ready copy or messages, return only the cleaned text unless asked for notes; otherwise report the outcome and checks run. Mention only consequential omissions or skips and explain why.
