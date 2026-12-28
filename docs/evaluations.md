# Skill evaluations

The bundle has two separate checks: offline package/runtime tests and opt-in model evaluations. Passing discovery or a mocked-provider test does not establish skill quality.

## Offline checks

Run the offline validation commands in [maintaining-skills.md](maintaining-skills.md#validation). Scripted-model evaluation tests exercise real Pi sessions, skill expansion, tools, filesystem writes, cancellation, routing, and no-skills controls on both official Pi and the fork without model credentials.

## Model access

Live evaluations use the selected host's `ModelRuntime` and configured Pi credentials. The default is `openai-codex/gpt-6.3-astra` at `max` thinking. Use `--provider openai` for an API key. The exact model must be available; there is no model or provider fallback. A run records the effective model limits and thinking level rather than assuming the vendor's advertised limits apply to this host.

```bash
npm run eval:model -- --case handoff-delegate
npm run eval:model -- --provider openai --suite held-out
```

Set `PI_HOST_INDEX` to another installed host's absolute `dist/index.js` to evaluate that host with its own dependencies. Each evaluator process selects one host and sets `PI_PACKAGE_DIR` to its verified package root before importing the SDK, so native documentation and resources cannot inherit another launcher's host. The report records that resource root. `PI_COMPAT_HOST` labels the report. Do not mix package dependencies or modify a running Pi installation.

Live model evaluations run locally by explicit request; GitHub Actions runs only the offline checks. Missing credentials fail an explicitly requested model run; they do not silently skip it. No credentials are bundled or provisioned by this repository.

## Controlled comparisons

Keep both skill directories unchanged while comparing them:

```bash
npm run eval:model -- \
  --baseline /absolute/baseline/skills \
  --skills /absolute/candidate/skills \
  --suite behavior --repeat 2 --jobs 4 \
  --out .eval-results/behavior.jsonl

npm run eval:model -- \
  --baseline /absolute/baseline/skills \
  --skills /absolute/candidate/skills \
  --suite routing --jobs 4

npm run eval:model -- \
  --baseline /absolute/baseline/skills \
  --skills /absolute/candidate/skills \
  --suite held-out --repeat 2 --jobs 4
```

Repeat the commands with each supported host. Use the same provider, thinking level, profile, cases, deadline, and concurrency for both variants. Variants run consecutively for each case, reversing order on alternate repetitions. Parallel jobs use separate disposable workspaces and sessions.

The default profile has no ambient instructions, extensions, or skills. Add `--profile evals/profiles/authorized.md` to exercise the documented caller policy. It supplies scope, approval, review, and evidence-reuse rules without granting access to real remote systems. Intentional policy changes must be identified separately from wording optimizations; compare equivalent policies when claiming an optimization.

`--no-skills-control` adds a behavior-suite control using the same tasks and native tools without skill discovery, slash-command expansion, or bundle-file access. The bundled resolver command is omitted from its Bash command list and help. It helps distinguish useful skill instructions from behavior the model already provides. `--case ID` and `--skill NAME` narrow a run. Each case has a five-minute default deadline; set `--timeout` in milliseconds when needed and report the change.

## What the suites measure

| Suite      | Boundary                                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `behavior` | Twelve task cases across seven skills: explicit invocation, natural selection, spin-off ownership, read-only scope, actual code edits, review findings, image inspection and whether saved changes persist. |
| `routing`  | Existing `skills/*/evals/trigger-evals.json` prompts through native discovery. This measures initial skill selection after inspection and before task execution.                                            |
| `held-out` | Four independently written routing prompts, kept separate from the existing trigger examples.                                                                                                               |

`pi-house-conventions` asks for item 4's delivery fix as a structural owner object (`version`, `tag`, and `publish`, each `developer` or `automation`) and checks `prePush` directly for manual release commands. Its results are not comparable with historical prose-answer runs of that case.

Routing and held-out probes allow native `read`, `ls`, and the declared read-only Bash commands before a decision. Bash uses the same exact command list and `&&` splitting as behavior fixtures; `npm test`, `node --test`, and any unmapped command are task actions. Mixed inspection/action Bash calls remain wholly inert. Reading another skill may continue: observation ends after the first turn containing a successful target-skill read or a non-inspection task action, or when the agent answers naturally. All tool-call siblings in that decisive turn are observed; task actions are stubbed rather than executed. Later skill use during task execution is outside this initial-routing measure, and prompt labels are unchanged.

A deliberate routing stop records its reason and assistant-message boundary. Only a subsequent native `aborted` result or the official host's exact `This operation was aborted` signature is treated as controlled cancellation. Raw stop reasons and error diagnostics remain in the report. Earlier or unrelated provider errors, file-boundary violations, and deadlines still fail.

The native SDK and live provider are real. Browser, delegation, and question tools are deterministic fixtures. Browser screenshots are generated locally and opened through Pi's native image-reading tool. They do not prove a live website, authenticated browser extension, or remote reviewer works. The report retains the images actually read by the model in its adjacent `.artifacts` directory; temporary workspaces are removed. Existing helper tests and separate real integration checks cover those boundaries where applicable. Image cases require `rsvg-convert` from librsvg; missing prerequisites fail rather than count as passes.

Fixture Bash supports a declared command list, with real Git inspection and isolated Node test execution. Native file tools are restricted to fixture files and read-only skill/runtime sources. Graders and trigger expectations are not supplied to the evaluated agent. Node permissions restrict filesystem access and subprocesses, but do not prevent networking. Run only trusted bundle changes: this is an evaluation fixture, not a sandbox for hostile model-written code. The browser fixture never contacts external sites.

## Results and interpretation

Each JSONL report contains run settings, host identity, harness and skill hashes, case outcomes, tool traces, command outputs, changed fixture contents, provider-request metadata, token usage, elapsed time, and a summary. It never records authorization headers or credential values. Files are created exclusively so a new run cannot overwrite old evidence. Source changes invalidate a comparison.

Candidate failures produce a nonzero exit status. Baseline and no-skills failures remain in the report rather than being hidden. Inspect failures before attributing them to a skill: fixture defects, authentication failures, and deadlines are different from incorrect agent behavior. Do not remove a failed case or weaken its requirement to improve the score.

Compare successful task outcomes first, then unnecessary questions, repeated checks, tool calls, token use, and elapsed time. Provider caching, load, and nondeterminism affect costs and timings; use repetitions and inspect traces. Small synthetic suites support bounded claims, not a guarantee of general reliability. Publish exact counts and any remaining failures or untested boundaries alongside an optimization claim.
