---
name: correct
description: Turn a mistake that agents keep repeating in a repo into a check that prevents it. Invoke only when the user writes correct, $correct or /correct, with the mistake or a request to audit repeated mistakes. Never choose it yourself.
---

# Correct

The user keeps correcting agents in this repo for the same mistake. Find the smallest change to the repo that makes the mistake impossible, or makes it fail loudly.

Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles.

## Scope

Work on the mistake the user named. When they ask for an audit, read recent commits, reverts, review comments, the agent instruction files, and comments that explain workarounds, then group what you find into classes. A class counts once it has happened twice.

## Propose first

For each class, give the evidence and the enforcement you recommend. Then stop for the user's go before you change the repo, unless they already said which enforcement they want.

Recommend the least invasive change that works. In rising order of cost:

1. Delete what an agent would copy: the old way, dead code, a stale example.
2. Add a lint or CI check whose error names the file, type or function to use instead. Where the pattern is already common, fail only on new instances.
3. Add a type, so that the bad state cannot be written, or a test of the behaviour.
4. Restructure: one owner for each piece of state, one supported way for each task, internals hidden so that the wrong import fails. Propose this only when no check can express the rule.

A written rule for agents comes last and only for judgment calls, because nothing fails when an agent skips it.

## Prove each check

One commit per class. Show that each new check fails on a real past mistake. An exception goes on the offending line with its reason, and needs the user's approval.

When a check replaces a written rule, delete the rule in the same change. Keep an operational, security or policy rule in prose until the check that replaces it exists and has been shown to fail on a violation.

Reply with each class and its evidence, the level you chose, and why a less invasive level did not work.
