---
name: benchmark-checklist
description: Vet a performance number before reporting or acting on it. Use when you ran a benchmark, measured a speedup or regression, or are choosing between options on measured speed.
---

# Benchmark checklist

Answer each question with evidence from a run, not from reading the code.

For a rough figure the user asked for, one run is enough. Still answer questions 4 and 7, and say that it was one run. A choice between options is never a rough figure.

## Before you run

- Write the claim you expect to make, in the words you would report ("export is 30% faster at p50 on the 60k-row dataset"). The questions test that sentence.
- Read the measurement script: what it times, what it counts, and what it ignores.
- Check how busy the machine is (`uptime`, `nproc`). If you cannot quiet it, interleave the two sides so both see the same noise, and say so in the report.

## The questions

1. **Why not double?** Name what limits the number, from a profile or counters taken in a run you do not report, because profilers slow the work down. Watch the load generator too: if it saturates first, you measured the load generator. If a change did not move the number, the limiter says why.
2. **Was it tuned?** Run each side the way production runs it: release build, production flags, pools, batching, caches as warm as production sees them, the same data and versions. A side that runs on defaults compares configurations, not implementations. If the limiter is a setting (a commit per row, a debug build, a missing index), tune it and measure again before you pick a winner. If you cannot tune it, pick no winner from that run. Narrowing the claim to "as configured today" does not rescue a comparison the user will use to choose what to adopt, because they adopt the option, not today's settings.
3. **Did it break limits?** Do the arithmetic. Compare bytes per second with disk and network bandwidth, operations per second times cost per operation with your cores, and the time saved with the time the changed piece took. Removing a piece that takes 10% of the run makes the run at most about 11% faster. A result past a limit measured something else: a cache, a no-op, or a bug.
4. **Did it error?** Count failures, and check that outputs are correct, not only present. Rejections are fast. Timeouts and retries are slow. If the script does not count errors, add the count.
5. **Does it reproduce?** Run each side at least 5 times, alternating A, B, A, B, so warm-up and drift favour neither. Report the median and the range. A gap smaller than the run-to-run spread is no measurable difference.
6. **Does it matter?** Next to a micro result, measure the end-to-end path a user waits on, with realistic sizes and concurrency, and give the micro result as a share of the whole.
7. **Did it happen?** Confirm that the work ran inside the timed region: the request arrived, the rows were written, the code used the result. Lazy code and timeouts produce numbers for work that never ran.

## Report

- Lead with the verdict: faster, slower, no measurable difference, or inconclusive.
- Give the number with its unit, the run count, the range and the limiter. For example: "p50 fell from 41 ms to 33 ms, median of 7 runs per side, range 32 to 35 ms after, bound by JSON parsing on one core."
- Say what you did not measure that the decision could turn on.
- Call it inconclusive when you claim a difference but cannot name the limiter, when a side ran untuned, or when you could not answer questions 4 and 7. Name the gap.
