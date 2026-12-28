---
name: benchmark-checklist
description: "Design, run, or vet benchmarks and performance numbers (limiter, tuning, errors, repeatability, relevance) before reporting or acting on them."
---

# Benchmark checklist

Use this when you produce a performance number: a PR's before and after, a regression claim, a hillclimb harness, or a library or config choice. Answer each question with evidence from a run, not a guess about the code.

For a quick ballpark the user asked for, one run is enough. Still check questions 4 and 7, and say that it is one run. Skip the rest unless that run looks wrong. A choice between options is never a ballpark.

## Before you run anything

- Write down the claim you expect to make, in the words you would ship ("export is 30% faster at p50 on the 60k-row dataset"). The questions test that sentence.
- Set the decision threshold and acceptable regressions before comparing results. For example, "switch if median export time falls by at least 20%, peak memory grows by at most 5%, and no new errors appear."
- Read the measurement script. Note what it times, counts, and ignores.
- Check the load average with `uptime` and the core count with `nproc` (Linux) or `sysctl -n hw.ncpu` (macOS). Confirm these commands inspect the same machine running the workload, not a separate client, container, or remote host. If the machine is busy, find out what is running. If you cannot stop it, run randomized pairs as in question 5 and report the competing load.

## The questions

1. **Why not double?** Name the limiter. Profile in a run you do not report, because profilers and tracers slow the work down. Use CPU per process (`top`, `pidstat` on Linux), a runtime or native profiler (`node --cpu-prof`, `py-spy`, `perf` on Linux, `sample` or `xctrace` on macOS), I/O wait, and syscall counts (`strace -c` on Linux), then map the hot spot to source. Watch the load generator too: if it saturates first, you measured the load generator. If a change did not move the number, the limiter explains why, so find it before you call the change useless.
2. **Was it tuned?** Run every side the way production runs it: release builds, production flags and env, batching and transaction settings, connection pools, caches as warm or cold as production sees them, and the same versions and data. If one side runs on defaults, you compared configurations, not implementations. A limiter that is a setting (a commit per row, a debug build, a missing index) means that side is untuned. Tune it and measure again before you pick a winner. If you cannot tune it, do not pick a winner from that run. When the user is choosing what to adopt, narrowing the claim to the code as it ships today does not fix this, because they adopt the option, not today's settings.
3. **Did it break limits?** Do the arithmetic. Compare bytes per second with disk and network bandwidth, operations per second times cost per operation with your cores, and the time saved with the time the changed piece took. Removing a piece that takes 10% of the run can make the run at most about 11% faster. A result past a limit measured something other than the work, such as a cache, a no-op, or a bug.
4. **Did it error?** Count failures and non-success responses, and check that outputs are correct, not just present. Rejections are often fast, and timeouts and retries are slow. If the script does not count errors, add the count.
5. **Does it reproduce?** Run A and B back to back on the same input. Randomly choose A then B or B then A for each pair so neither side always pays for warmup, inherits a warm cache, or runs on a hotter CPU.
   - Match the uncertainty interval to the predeclared decision statistic while preserving pairing. For a mean or per-pair effect, analyze `B - A` (or per-pair ratio) with a paired confidence interval or whole-pair bootstrap. For a change in medians or percentiles across runs (such as `1 - median(B) / median(A)`), resample whole pairs and recompute that exact statistic in each replicate. A consistent effect can still be smaller than either side's raw run-to-run spread because pairing cancels shared drift.
   - Use a small pilot to estimate uncertainty and size enough independent pairs to tell whether the change beats the decision threshold. More independent pairs narrow the uncertainty. Reserve rank-sum tests for independent, unpaired runs.
6. **Does it matter?** Next to any micro result, measure the end-to-end path a user waits on, with realistic data sizes and concurrency, and report the micro result as a share of the whole. A helper that takes 1% of a request can make the request at most about 1% faster, however fast the helper gets.
   - For latency under steady or independently arriving load, check for coordinated omission: does the generator stop sending during stalls? Compare scheduled arrivals with actual starts and completions. Count missed arrivals and measure from scheduled arrival through queueing and retries to completion or timeout.
7. **Did it even happen?** Confirm the work ran inside the timed region: the request reached the server, the rows were written, the bytes were read, and the code used the result. Lazy code (generators nobody iterates, promises nobody awaits, results the JIT can discard) and timeouts produce numbers for work that never happened.

## Report

- Lead with the verdict: faster, slower, no meaningful difference, or inconclusive. Say whether the result met the decision threshold and stayed within the regression limits.
- For an explicitly requested ballpark, one run is enough: report it as a single run, state the question 4 and 7 checks, and omit the paired runs, uncertainty interval, and remaining questions unless that run looks wrong. A choice between options is never a ballpark.
- Give the effect with its unit, pair or run count, uncertainty interval for the predeclared statistic, raw ranges, and limiter. For example, "Across 16 randomized pairs, median export time fell 22% (95% paired bootstrap CI: 20% to 24% faster; raw ranges 36 to 46 ms before and 28 to 37 ms after). JSON parsing on one core was the limiter."
- Report request-level p95 and p99 latency separately from run-to-run variation. Give the request count and report each percentile only when enough requests fall in its tail to estimate it reliably. A few run times cannot establish p99.
- Call it faster or slower only when the interval clears the decision threshold in that direction without crossing it.
- Say "no meaningful difference" only for equivalence: the interval rules out both meaningful gains and losses. An interval can span zero and still establish this when it stays within those bounds.
- Otherwise call it inconclusive, including when the interval spans the decision threshold or leaves either a meaningful gain or loss possible.
- Also call it inconclusive when you claim a difference but cannot name the limiter, when a side ran untuned, or when you could not check questions 4 and 7. Name the gap.
- Keep a PR body to one primary number. Put the runs, range, and limiter evidence in a linked artifact or notes file.
