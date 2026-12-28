# Smell rubric

Inspired by the author's internal Orrery engine: structural signals plus
behavior-based questions about cohesion and duplication. This rubric is
self-contained and does not inherit Orrery's quotas or thresholds. Judge the
actual code, callers, and project contracts. Metrics are evidence to interpret,
not admission gates for review.

## Structural evidence

| Category    | Investigate                                                                                        | Corroboration and false positives                                                                                                                                                                                                                     |
| ----------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `god-file`  | One module concentrates responsibilities, state, decisions, or coupling that change independently. | Identify the responsibilities and changes that collide. A large cohesive implementation or test suite is not a god file merely because of its length or function count.                                                                               |
| `complex`   | Control flow or state transitions make behavior difficult to reason about or change safely.        | Cite the actual decision tree, nesting, interacting conditions, or implicit state. Use measured per-function complexity as context without a skill-owned minimum. Routine null fallbacks and JSX conditionals are not equivalent to tangled behavior. |
| `oversized` | A file's organization makes finding, understanding, or changing its responsibilities difficult.    | Explain a useful boundary and the maintenance consequence. Line count alone does not establish a smell. Large data, generated output, or a cohesive lifecycle suite is not an architectural defect by size.                                           |
| `cycle`     | Resolved dependency edges form a strongly connected group.                                         | Cite actual edges/import sites, not an SCC's arbitrary member order as if it were a path. Distinguish runtime imports, type-only references, re-exports, and intentional recursion. Unresolved imports and parse failures are coverage gaps.          |
| `scattered` | One responsibility requires coordinated changes across disconnected ownership areas.               | Show what changes together and why the separation is harmful. Layering, platform adapters, tests, docs, tooling, and infrastructure can legitimately span directories; directory count is not a smell.                                                |
| `orphan`    | Code appears to have no consumers in the inspected graph.                                          | Check public/package exports, framework conventions, entrypoints, plugins, dynamic imports, scripts, and external consumers. No incoming graph edge is not proof of dead code or grounds for deletion.                                                |

These categories guide investigation, not a closed whitelist of defects. Report
other concrete maintainability problems when source and callers establish them;
name the actual problem rather than forcing it into a misleading category.

## Repositories with zero human authorship

Treat these as primary defects. Cite the affected contract or execution path:

- **Prose-only invariants:** A comment or instruction carries a constraint that a type, parser, or automated check could enforce.
- **Nondeterministic lifetimes:** A resource or task has no clear owner or reliable cleanup on success, failure, or cancellation.
- **Unjustified escape hatches:** Unsafe operations lack proof that their preconditions hold, risking undefined behavior, or a suppression hides a diagnostic without a permitted exception.
- **Unnecessary public surface:** An export, option, or extension point adds a compatibility obligation without a supported consumer or contract.

## Cohesion and duplication

- **Mixed responsibilities:** Trace the module's state, imports, and consumers.
  Which independent changes collide here? Orchestrating several stages of one
  end-to-end concern can be cohesive.
- **Junk drawer:** Explain how the files cooperate. A pipeline's helpers,
  adapters, and tests may serve one purpose. A name like `utils`, `common`, or
  `shared` alone says little about ownership.
- **Duplication:** Compare behavior, caller contracts, and intentional differences
  on every side. Show which change must be repeated and where shared ownership
  would help. Shared syntax, interfaces, boilerplate, or a test exercising its
  implementation do not establish duplication. Look for differently written
  equivalents even when the clone detector reports none.
