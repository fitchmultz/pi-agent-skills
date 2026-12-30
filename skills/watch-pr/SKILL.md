---
name: watch-pr
description: "Wait for PR checks, reviews, or merge readiness; list, reply to, or mark GitHub review threads resolved (no code edits), watch runs, or inspect failed CI via bundled scripts."
---

# Watch a pull request

If the host stores skills outside the workspace filesystem (for example, standalone `pi-durable`), materialize this skill before running scripts, use the returned on-disk directory as `SKILL_DIRECTORY`, and rematerialize after a workspace restart.

Use the four helpers under `scripts/` instead of custom `gh` polling loops:

- `scripts/watch-pr.mjs`: poll a PR until head-commit checks, configured reviewers, threads/comments, and GitHub merge state are ready (or blocked). Never merges, comments, reruns, or resolves.
- `scripts/pr-threads.mjs`: list inline review threads and PR comments, reply to inline threads (`PRRT_...`), resolve a thread with `pr-threads.mjs --resolve PRRT_...`, minimize a PR comment with `--resolve IC_...`, or patch PR descriptions safely.
- `scripts/pr-logs.mjs`: inspect failed GitHub Actions or Depot CI checks/jobs on the head commit.
- `scripts/watch-run.mjs`: poll a GitHub Actions or Depot CI run until completion or an approval gate.

All four scripts strip ambient `GH_TOKEN`/`GITHUB_TOKEN` and use one [configuration file](config.example.json). A nonempty `WATCH_PR_CONFIG` wins, then `PI_CODING_AGENT_DIR/watch-pr.json` if the directory is set. Otherwise use `~/.pi/agent/watch-pr.json`, falling back to Roam's `${XDG_CONFIG_HOME:-~/.config}/pi/watch-pr.json` only if the first file is absent and the second exists.

**Running either watcher:** Use `background_command` when available (Fitch Pi or a Durable/Roam host providing it). The JSON examples below start background jobs. Do other work or end the turn; never poll the job. Without it (official Pi, bare Durable, or stock Roam), run the example's `command` in foreground `bash`. Set the **script's** `--timeout SECONDS` below the shell tool's `timeout` budget, or take a single snapshot with `--once` (`watch-pr.mjs` also accepts `--once --json`). Both read-only watchers are safe to restart after interruption.

**Polling:** Both watchers poll every 15 seconds for the first 3 minutes, every 30 seconds until 10 minutes, then every 60 seconds. Use `--interval SECONDS` for a fixed interval (positive values below 10 clamp to 10; `--interval 60` stays fixed). Eligible GitHub REST reads reuse ETags. GitHub rate-limit waits take precedence.

## Watch a PR (`watch-pr.mjs`)

From the pushed worktree use `--sha HEAD` (resolved once). Outside that checkout, pass a PR URL or a number with `--repo OWNER/NAME` and an explicit `--sha` commit ID. Never manually expand a short SHA. The watcher reports failures and review threads while slower jobs are still running.

```json
{
  "action": "start",
  "command": "node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123 --sha HEAD"
}
```

- **Sequencing rule:** always finish `pr-threads.mjs` replies/resolutions or `gh pr comment`/review mutations **before** starting `watch-pr.mjs`—never batch them together, or the first poll can race ahead and exit `3`.
- **Head and timing:** `--sha HEAD` or `--sha SHA` waits for a fresh push and follows newer pushes; remote-only runs accept 7–40 hex digits. `--timeout SECONDS` defaults to `3600` or config (`0` = no limit). `--once` takes a snapshot; add `--json` for structured output.
- **Multiple PRs:** Pass multiple numbers or URLs to watch them together. Each PR stops polling once settled; the watcher waits for all PRs and returns the highest exit code. `--sha` applies to one PR only.
- **Watch for merge:** `--until merged` keeps waiting after `READY` until GitHub reports `MERGED`; normal readiness blockers still stop the watch.
- **Watch specific checks:** Repeat `--check NAME` to wait for just those checks on the PR head. Use the displayed check name or `Workflow / Check`. This ignores unrelated checks, reviewers, threads, and merge gates; it cannot be combined with `--until merged` or `--required-checks-only`.
- **Required checks only:** `--required-checks-only` ignores pending/cancelled non-required checks but still reports explicit failures. Returns `9 UNKNOWN` if the base branch has no required status checks.
- **Shared commits:** When PRs share a head commit, `watch-pr.mjs` and `pr-logs.mjs` automatically check which runs belong to the requested PR. A newer passing run can clear a known failure only if the scripts can tie it to that PR.
- **Stale reviews:** A verdict for the current head takes precedence over text verdicts for old or unspecified commits. If a required check reviewer ran on a prior head but has not started on the current one, the watcher names both commits and caps that reviewer's wait at 300 seconds (or its shorter configured cap).
- **Completion notice:** Only for jobs started with `background_command`, exit `0` (`READY` or `MERGED`) has no notice body; use `background_command` `status` to inspect the commit if needed. `READY` reflects GitHub gates on the reported commit, not user merge authority or holds.
- **Merge queue:** if queued in GitHub's merge queue, the watcher stays active until `MERGED` (`0`), queue check failure (`4`), or queue ejection (`4`/`6`).

| Exit | Verdict                              | Action                                                                                                                                                                                                                                                                                                                                                     |
| ---- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `READY` or `MERGED`                  | All checks, configured reviewers, threads/comments, and merge state passed on the reported commit, or PR merged.                                                                                                                                                                                                                                           |
| `2`  | `BLOCKED: merge conflicts ...`       | Rebase/merge base and resolve conflicts.                                                                                                                                                                                                                                                                                                                   |
| `3`  | `BLOCKED: ... threads / PR comments` | Address and resolve open inline threads (`PRRT_...`), reply to `[resolved, new reply]` threads with `pr-threads.mjs`, and either minimize blocking PR comments (`IC_...`) with `pr-threads.mjs --resolve IC_...` or post quoted/linking replies with `gh pr comment`.                                                                                      |
| `4`  | `BLOCKED: N checks failed`           | Inspect via `pr-logs.mjs`, fix, push, and restart watcher with `--sha HEAD` or the new commit SHA.                                                                                                                                                                                                                                                         |
| `5`  | `BLOCKED: timed out / not ready`     | Check what remained pending (including rate-limit waits or a missing `--sha` commit).                                                                                                                                                                                                                                                                      |
| `6`  | `BLOCKED: ...`                       | Draft, closed, changes requested, behind base branch, or missing required human approval.                                                                                                                                                                                                                                                                  |
| `7`  | `BLOCKED: GitHub query failed`       | Check network/auth for the reported GitHub CLI.                                                                                                                                                                                                                                                                                                            |
| `8`  | `BLOCKED: NAME did not sign off`     | Inspect the linked reviewer check run or review comment, remediate, and restart watcher.                                                                                                                                                                                                                                                                   |
| `9`  | `UNKNOWN: ...`                       | Readiness unproven (e.g. reviewer hit its `timeoutSeconds` cap). For a stalled Greptile review (`no review on <sha> after 600 s`) when CI and other required reviewers are green: check recent repo PRs for a stall, try at most one `@greptileai` retrigger on that head, and if it still fails to start, ask the user whether to merge without Greptile. |
| `64` | invalid args / config                | Check stderr.                                                                                                                                                                                                                                                                                                                                              |

## Manage review threads and PR comments (`pr-threads.mjs`)

```bash
# List unresolved threads, [resolved, new reply] threads, and unaddressed PR comments (--json for IDs, --all for all)
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --list

# Reply from file/stdin ("-") without shell interpolation and resolve
node SKILL_DIRECTORY/scripts/pr-threads.mjs --repo OWNER/REPO --reply PRRT_... --body-file reply.md --resolve PRRT_...

# Ordered batch of replies/resolutions from file or stdin ("-")
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --batch - <<'EOF'
[{"id":"PRRT_...","body":"Fixed in abc1234.","resolve":true,"expectedLatestCommentId":"PRRC_..."},{"id":"IC_...","resolve":true}]
EOF

# Anchored PR body edits ([{"oldText":"...","newText":"...","all":false}]) from file or stdin ("-")
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --patch-body edits.json
```

- Before retrying an interrupted reply or batch, inspect live threads with `--list --all --json` and retry only missing operations. For inline threads, prefer `--batch` with `expectedLatestCommentId` (from `latestComment.id`); include it when resolving an existing multi-comment thread so concurrent replies are not buried.
- `--reply` posts to inline review threads (`PRRT_...`); for PR comments (`IC_...`), either minimize with `--resolve IC_...` or post quoted/linking replies with `gh pr comment`.
- **Bot replies:** Set `summaryBot` in [configuration](config.example.json) to a GitHub bot login (case-insensitive, optional `[bot]` suffix). The most specific scope wins. Without it, replies stay inline.
  - As the PR author, target a PR with `--batch` and supply `body` or `bodyFile` plus `resolve: true`. Only threads containing just that verified bot's original comment qualify. Other submitters, human or mixed discussions, reply-only items, repo-only batches, and direct `--reply` stay inline.
  - Consecutive qualifying answers share one update to the PR author's summary. Each answer links to its finding. If the update would exceed GitHub's comment size limit, new answers go inline instead. The script checks the head and threads before posting, then rechecks them and the saved summary before each resolution. Use one submitter per PR because GitHub doesn't support conditional comment updates.
- Inspect batch receipts (`ok`, `blocked`, `partial`, `uncertain`, `notAttempted`). A verified summary returns `summary: { id, url }` per item. An unconfirmed write returns `uncertainAction: "summary"`. If resolution fails after publication, the item is `partial` with `resolved: false`. Inspect the PR conversation and live threads before retrying. Never post the answer again when only resolution remains.
- Exit codes: `0` success, `7` GitHub error or incomplete batch item, `64` usage/patch/config error.

## Inspect failed CI (`pr-logs.mjs`)

```bash
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/pull/123 --max-lines 20
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/actions/runs/123 https://depot.dev/orgs/ORG/workflows/ID --json
```

Prints failed jobs/steps, annotations, last N failure lines (default `20`), and copyable rerun commands (never executes reruns). Uses `gh run view --log-failed` (or job/step log fallback while in progress) for GitHub Actions and `depot ci diagnose` for Depot CI. Exit codes: `0` ok, `7` query failed, `64` usage/config error.

## Watch a workflow run (`watch-run.mjs`)

```json
{
  "action": "start",
  "command": "node SKILL_DIRECTORY/scripts/watch-run.mjs https://github.com/OWNER/REPO/actions/runs/123"
}
```

Accepts a GitHub Actions run URL (or numeric ID + `--repo OWNER/NAME`) or Depot CI URL (`workflows/ID`, optional `?job=`/`&attempt=`). Supports `--timeout` (configured `timeoutSeconds` or `3600` by default; `0` = unlimited), `--until-job NAME` (repeatable), `--once`, and, for GitHub Actions only, `--stop-at-waiting` (exit `0 SETTLED` at own deployment gate) and `--wait-for-approval`.

If you do not have a run ID yet, use `--commit SHA|HEAD` or `--branch NAME` with `--repo OWNER/NAME` (or the checkout's `origin`). Narrow the search with `--workflow NAME-OR-FILE` and `--event EVENT` (such as `push`). Add `--org ORG` to search Depot CI instead of GitHub Actions; branch-only Depot discovery resolves the branch tip through GitHub (`gh`). Discovery waits for a match to register, then watches the newest matching run by ID.

```bash
node SKILL_DIRECTORY/scripts/watch-run.mjs --commit HEAD --workflow deploy.yml --event push
```

Exit codes: `0` `PASSED` / `SETTLED`, `4` `FAILED` / `CANCELLED`, `6` `BLOCKED` (deployment approval gate on this run or concurrency holder), `7` `UNKNOWN` or query/Depot failure, `8` `TIMEOUT` / `PENDING` (`--once`), `64` usage/config error.
