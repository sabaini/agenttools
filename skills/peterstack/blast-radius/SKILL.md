---
name: blast-radius
description: Find what a change could break outside its diff, and prove the fact its safety rests on by running code. Use for "blast radius", "what could this break", or a small diff you do not trust yet.
---

# Blast radius

Find what a change breaks somewhere else, before it ships. Listing the callers is not the job, because a search does that. The job is the breakage a search does not show.

A written argument that a change is safe reads the same whether or not it is true. So find the one or two facts the safety rests on, and prove them by running code.

## How sure are you

For each such fact, get as far down this list as is cheap, and say where you stopped.

1. You said so. Worth nothing alone.
2. You pointed at the line: a real `file:line`, or the library's own source.
3. You showed that the bad case cannot happen, step by step.
4. You ran it: a script or test that calls the real code and fails loudly if you are wrong.
5. You reproduced it in the running app.

Level 4 is usually one small script that imports the library version the app ships and calls the function in question.

## Steps

1. Read the change: the diff, the symbols it adds, changes and deletes, and what now behaves differently that the diff does not spell out.
2. Find the fact it is safe because of. Most changes that look risky are safe because of one fact, such as "this call only drops cache entries that are already dead". If that fact holds, most of the risky cases clear at once. Spend your time here, not on a long list of maybes.
3. Look where search stops. Read the source and pinned version of any library you call, and any local patch to it. Work out when things run: ordering, teardown, retries. Follow what a symbol search misses: the JSON an API returns, a database column, a wire format, another program reading the same bytes, a feature flag, code three calls downstream.
4. Give each risk a real likelihood and a real cost. Keep the ones you confirmed. List separately what you checked and cleared. A search that finds nothing is an answer. Never invent a caller or an API.
5. Prove the fact from step 2. Write the script or test, run it, and paste the output.

## Hand back

- **What it does**, including the part that is not obvious.
- **The fact it is safe because of**, the level you reached, and the proof. If you could not prove it, write "unproven".
- **Risks**: how each one breaks, its `file:line`, how likely, how bad, and how to check.
- **Cleared**: what you checked and why it is fine.
- **Before merging**: the cheapest test or repro that would catch the real bug, including the script you wrote.
