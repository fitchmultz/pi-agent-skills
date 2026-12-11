# Review Panel

Use local reviewers when explicitly required or when their independent analysis saves time or improves quality. The implementing agent owns integration, fixes, verification, and delivery. Reviewers inspect and report without editing product code.

## Select the review focus lenses

Complete every explicitly requested review. Otherwise choose distinct focus lenses for the actual change; there is no mandatory four-lens panel or fresh opt-in requirement. Supply the chosen lens directly in the `delegate({ context: "fresh", readOnly: true, ... })` prompt—there is no profile lookup.

| Focus lens | Purpose |
| --- | --- |
| `correctness-verification` | Correctness, maintainability, and meaningful verification. |
| `simplicity-anti-slop` | Unnecessary complexity and anti-slop, preserving the complete intended behavior. |
| `security` | Relevant authentication, authorization, secrets, injection, or data-exposure concerns. |
| `cross-family-adversarial` | Optional second-provider adversarial review at `thinking: "high"` when deliberately selected. |

Follow current model policy and standing review requirements; inherit the parent model by default (omit `model`) or deliberately choose a second provider family at `thinking: "high"` for optional cross-family adversarial review rather than hard-coding model IDs. Run deslop and verification in the parent; use the bundled UX review for changes affecting people.

Use native `delegate({ context: "fresh", readOnly: true, cwd, prompt, ... })` to launch each review child and `agent_runs` to inspect, continue, or stop runs. If an explicitly required review (such as a required delegation capability or required second-provider route) is unavailable, report that missing review and continue independent authorized work; do not silently substitute or skip it.

## Run the reviews

1. Launch each review with `delegate({ context: "fresh", readOnly: true, ... })`, giving a clear focus lens, exact revision or identified snapshot, and relevant owner decisions. Pass absolute worktree `cwd`; do not rely on `change_dir` to supply it.
2. Launch reviewers separately and asynchronously so each result can wake the parent. Continue useful independent work; use ordinary tools for routine monitoring and completion notifications when waiting is necessary.
3. Keep reviewed source stable. Use isolated worktrees or snapshots if implementation must continue concurrently.
4. Inspect each result as it arrives and address confirmed failures immediately.

An expired reviewer process has not completed a required review. Resume via `agent_runs({ action: "continue", ... })`, rerun, or split it in the parent to obtain findings; never present timeout as a passing verdict.

## Changes and rebuttals

- Judge findings against the approved outcome, reachable behavior, and concrete evidence. Fix valid in-scope defects.
- The owning agent may clear incorrect, out-of-scope, or approved-behavior-conflicting findings with an evidence-backed rebuttal. Originating reviewer agreement is not required; a follow-up ticket alone is not reasoning.
- Repeat reviews for changed code, failures, concrete unresolved concerns, or explicit requirements. Select reviewers whose analysis was affected.
- Refresh relevant security review when security-sensitive behavior changes. A rebuttal or informational risk note alone does not require another review.
- Mechanical base synchronization with unchanged reviewed behavior does not restart reviews. Verify combined code and current CI; for new scope or combined stacks, review the resulting behavior/interactions with appropriate roles.

Preserve actual repository checks, human approvals, and unresolved valid security findings. An agent rebuttal neither fabricates a passing check nor permits bypassing repository protections.

## Reviewer brief

Include the task, approved outcome/non-goals, original owner instructions or pointers, absolute worktree, base/revision, PR link, relevant changes since prior reviews, and why the reviewer is useful or required. Carry forward accepted tradeoffs, waivers, and findings with their resolutions.

Provide inspectable validation with sufficient code/environment context for reuse. Reviewers run missing/invalidated checks and independently assess the change; earlier findings and summaries are inputs to verify.

Use tools actually available to each read-only child and supply parent-only information in the brief. Children cannot spawn children, so keep any fanout or review splitting in the parent session; the parent owns the complete result. Write readable messages with normal spacing.

For optional `cross-family-adversarial` review, provide the thermo-nuclear rubric's `### Git / diff output`, `### Changed file contents`, and relevant `### Targeted context`, plus owner decisions.

## Completion

Required reviewers have performed their reviews and the owner has resolved actionable findings through fixes or evidence-backed rebuttals. Record material findings/resolutions in the PR or work record; keep the user update focused on outcome, verification, and real blockers.
