# Bug fix

Every line you ship traces to something you observed at runtime.

1. Reproduce it yourself, on the surface where the user sees it. If it does not reproduce directly, synthesize the trigger, tighten the conditions, or add logging until it fires. Ask the user to reproduce it only after you have driven it as far as you can, and say what you could not reach.
2. If a cheap automated check can express the reproduction, write it now and watch it fail for the right reason, before you touch production code. Assert what a caller can observe, so that the check fails when the behaviour breaks and survives a change to the internals. No cheap check: go on without one and say so. No test is better than one that tests mocks or needs a harness built for it.
3. Find the cause by elimination. List the candidate causes, take the check that rules out the most of them, and repeat until one is left. When you do not know the program's state, log it and read it. For a regression, the commits and the PR that last touched the code are evidence too.
4. Confirm the mechanism before you write the fix: make an observation that would come out differently if your explanation were wrong.
5. Fix it where the system first went wrong. Ask whether the state that triggered the symptom is legitimate. If it is, handle it where the code broke. If it should never exist, a guard there hides the bug, so find what produced the state. Guards, retries, swallowed errors and clamped values are the usual ways to hide one.
6. Keep the fix to the fault. Whatever worked before the fix must give the same result after it. Stricter validation, a format that is now rejected and data that is now stored differently are a second change: name it in the reply and leave it out of the diff.
7. Rerun the original reproduction on the same surface, and the check from step 2. Both must now pass. A passing unit test shows that a branch behaves, not that the bug is gone. Then take inputs that the old code accepted and that your change touches, and show that they still give the same output.
8. Check sibling code paths for the same fault. Fix the ones the task covers. List the others, and do not widen the diff for them.

Whether the check from step 2 stays in the tree is the project's call, so follow its testing rules.

If two fixes built on the same assumption have both failed, stop writing fixes. Write the assumption down as one sentence and test it directly.

Reply with what was broken, the root cause, the fix, and the reproduction output before and after.
