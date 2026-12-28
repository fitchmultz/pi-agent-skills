# Evidence helpers

The helpers collect evidence; they do not rank smells, choose a top N, or replace
your source review. Run them against the resolved project and scope,
not the directory where the skill happens to be installed. Keep artifacts outside
the source scope and read large results through file pagination or structured
queries rather than clipping them to a fixed sample.

## Setup and collection

Use Node/npm, Python, and uv. The collector's PEP 723 metadata installs its Lizard
and pathspec dependencies through uv's normal cache. For token-clone analysis,
install the maintained PMD 7.29+ CLI and a working Java runtime. On macOS:

```sh
brew install pmd
pmd --version
```

Elsewhere, unpack the [official PMD binary distribution](https://docs.pmd-code.org/latest/pmd_userdocs_installation.html),
add its `bin` directory to `PATH`, and check `pmd --version`.
Complete ordinary tool installation yourself when authorized; do not skip an
analysis pass just because its tool was not preinstalled. Preserve existing
project-native analyzer configuration and useful results.

Resolve `SKILL` to this skill's directory and `PROJECT` to the selected project.
Choose a new artifact directory. If `/tmp` is ephemeral (for example, in a
containerized Durable workspace), use a persistent workspace temp directory
outside the source tree for results needed across restarts, or finish collection
and review in the same session. Each shell call must set or reuse the literal
`SKILL`, `PROJECT`, and `REPORT` paths it uses.

```sh
SKILL="/absolute/path/to/code-smells"
PROJECT="/absolute/path/to/project"
REPORT="$(mktemp -d)"
uv run --script "$SKILL/scripts/collect.py" --root "$PROJECT" \
  --output "$REPORT/inventory.json"
```

For a narrowed scan, use this collection command instead, with repeated
root-relative `--scope` arguments:

```sh
SKILL="/absolute/path/to/code-smells"
PROJECT="/absolute/path/to/project"
REPORT="$(mktemp -d)"
uv run --script "$SKILL/scripts/collect.py" --root "$PROJECT" \
  --scope packages/auth --scope src/session.ts \
  --output "$REPORT/inventory.json"
```

Without `--root`, collection defaults to the Git root of the current directory,
otherwise the current directory.
Explicit roots are not widened. A missing/outside-root scope is an error, not a
fallback to scanning everything. The output must be new and outside the selected
source scopes, preventing overwrites and self-inventory.

`inventory.json` includes every inventoried path and its status, SHA-256 of
current bytes, file metrics, every Lizard function/span/metric, exclusions,
inventory errors, and tool versions. It includes small/simple functions and large
files without warning-threshold or size filtering. Git discovery retains ignored
tracked files and eligible untracked files; non-Git walking honors nested
`.gitignore` rules with pathspec.

Lizard is a lexical metric extractor, not a syntax validator. Inspect unsupported
languages, parser diagnostics, decoding errors, unreadable paths, and explicit
non-traversal records. A file without recognized functions may still contain
important module-level behavior. Expand in-scope nested projects and approved
symlink targets separately when needed; keep external/private targets outside
scope. Individual file reads are live snapshots, not an atomic project snapshot.

## Dependencies and token clones

```sh
SKILL="/absolute/path/to/code-smells"
REPORT="/absolute/path/to/report"
node "$SKILL/scripts/structure.mjs" --inventory "$REPORT/inventory.json" \
  --output "$REPORT/structure"
```

The helper uses maintained graph libraries and PMD, preserving complete evidence
and coverage artifacts. Its Node tooling is installed with npm outside project
source; `--tools-dir` can reuse an existing installation. Select the actual
project resolver configuration with `--tsconfig` when applicable. For multiple
workspace resolver contexts, analyze each appropriate group/config and reconcile
cross-project references; one tsconfig is not a universal resolver. Report
output must be a new directory outside the project root.

Exit **2** means `structure.json` and raw artifacts were saved with coverage
gaps; inspect them and follow up rather than discarding the run. Exit **1**
means the invocation failed before a report could be saved.
Non-source docs and config files such as `README.md`, `package.json`, and YAML
are excluded from unsupported-language coverage gaps in graph and clone
analysis.

For JS/TS, inspect the full dependency graph, parser failures, unresolved
references, and cyclic strongly connected groups. A cycle group's member order
is not an ordered cycle path; use its real graph edges. Type-only imports are
included, so distinguish them from runtime initialization cycles. Computed
imports, framework discovery, unsupported languages, and bundler aliases may
need project-native tools and source tracing.

PMD CPD runs on complete supported language groups using its smallest nonempty
token unit, with no skill-owned file-size, occurrence, or result cutoff. Retain
all clone groups/occurrences and reconcile analyzed-file receipts with the
manifest. Trivial token coincidences are expected and are not findings. Inspect
parse/extension/suppression coverage rather than interpreting empty XML as no
duplication. Project CPD suppression markers are project policy, not proof that
suppressed code is smell-free. Token matching does not establish semantic
consolidation, nor detect every differently written equivalent.

In ECMAScript snapshots for CPD, the helper replaces a leading `#!` with `//`
and records `hashbangAsComment: true` in `paths.json`. Original line numbers
and source hashes are preserved.

Ambiguous extensions such as `.h`, `.m`, and `.sql` require a known language:
for example, add `--cpd-language h=cpp` when those headers are C++. Unsupported
formats remain explicit gaps, not files silently assigned the nearest grammar.

Use other native analyzers for languages and resolver behaviors these tools do
not support. A truthful tool gap should drive the next inspection, not silently
exclude that source from the overall review.
