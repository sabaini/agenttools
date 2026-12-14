# Perf

Tie every change to a measurement. Reading the source is how you form a hypothesis, not how you confirm one.

1. Measure first. Capture a baseline on a workload that reproduces the complaint. If no workload reproduces it, building one is the task. Before the first change, check that the tests pass, and write down the run-to-run spread and the size of gain that would count.
2. Vet the baseline and every later number with the `benchmark-checklist` skill.
3. Find what limits the number from a profile or trace. One capture gives you the strongest hypothesis, not a confirmed cause: a before and after pair confirms it. A hot frame you cannot map to a source line is not a diagnosis yet. When a profile or heap snapshot is too large to read, load it into sqlite, one row per sample or node, and query it.
4. Try the cheapest kind of fix that could reach the target, in this order, and stop at the first that does:
   1. Do not do the work at all, because nothing uses the result.
   2. Do it once, not again.
   3. Do less of it.
   4. Do it later.
   5. Do it when nobody is waiting.
   6. Do it concurrently.
   7. Do it cheaper.
5. One change, one measurement. Keep the change if the number moves past the spread and the tests still pass. Otherwise revert all of it.
6. Correctness and simplicity outrank the number. Revert a win that breaks behaviour. Keep a simplification that holds the number.

## A sustained push on one metric

Before the first change, fix four things together and then leave them alone: the workload, the one command that measures it, the tests that must keep passing, and the rule for accepting a change (the direction that counts as better, and a gain larger than the spread). The command prints the metric, an error count and a count of the work done. Show that it separates a slow case from a fast one before you freeze it. Set a target and a maximum number of attempts.

Each attempt has one hypothesis that names a mechanism ("defer X off the start-up path because it blocks first paint"), not a technique to try. Reject an attempt when the command reports errors, when less work was done, when a test fails, or when the gain is inside the spread. Keep one line per attempt (hypothesis, before, after, kept or reverted) in your reply or in a file outside the repository. After several rejections in a row, change the kind of idea before you conclude the work is done.

When the target is met, measure the winner again from a fresh start before you report it, so that one lucky run cannot end the push. Never relax the target or the acceptance rule to meet them.

Reply with the baseline, the result, the difference, the run count and range, what limits the number now, and where the raw output is.
