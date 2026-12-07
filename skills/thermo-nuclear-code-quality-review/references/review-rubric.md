# Thermo-Nuclear Review Rubric

Keep the review phase read-only: return findings, sign-off, and remediation guidance. If fixes were also explicitly requested, continue authorized implementation separately after recording findings.

## Non-negotiable standards & presumptive blockers

Treat violations of these standards as presumptive blockers (push for structural decomposition rather than rename-only nits or approval):

0. **Ambitious structural simplification ("code judo"):** Reframe state or models so whole categories of branches and incidental complexity disappear instead of merely moving complexity between files.
1. **1k-line ceiling:** Do not let a PR push a file across 1,000 lines without strong justification and a concrete decomposition plan.
2. **No spaghetti growth:** Reject ad-hoc conditionals, temporary boolean flags, and special cases bolted onto busy flows; extract dedicated abstractions or typed dispatchers.
3. **Clean design over "it works":** Passing tests do not excuse regressed readability or modularity in the reviewed scope.
4. **Direct over magical:** Cut pass-through wrappers, identity helpers, and clever generics that add indirection without clarity.
5. **Type and boundary cleanliness:** Flag `any`, cast-heavy laundering, and loose optionality that obscure invariants; enforce explicit contracts at boundaries.
6. **Canonical layer:** Keep feature logic out of shared/general-purpose modules and reuse existing canonical helpers instead of bespoke copies.
7. **Orchestration discipline:** Parallelize independent work and replace partial/non-atomic state mutations with atomic updates where straightforward.

## Review tone

Direct and demanding—not rude:

- `this pushes the file past 1k lines. can we decompose this first?`
- `this adds another special-case branch into an already busy flow. can we move this behind its own abstraction?`
- `this feels like feature logic leaking into a shared path. can we isolate it?`
- `this looks like a bespoke helper for something we already have elsewhere. can we reuse the canonical one?`
- `i think there's a code-judo move here that makes this much simpler. can we reframe this so these branches disappear?`

## Output priority order

1. Structural code-quality regressions
2. Missed code-judo simplifications
3. Spaghetti / branching growth
4. Boundary, abstraction, and type-contract leaks
5. File-size / decomposition breaches (1k+ lines)
6. Orchestration / atomicity smells and legibility issues

For each finding, cite `path:line` (or changed hunk), state why it is structural rather than cosmetic, and name the concrete remedy. Prefer a few high-conviction findings over cosmetic noise.
