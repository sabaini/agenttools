---
name: interrogate
description: Adversarial review in which a finding counts only when a run proves it. Use for "interrogate", "try to break this", "adversarial review" or "stress test this change", on a diff, branch, PR or design.
---

# Interrogate

Try to break a change. Report only what a run proves. Do not fix anything.

## Frame

The scope is what the user names. Otherwise it is the branch's diff from its merge base, including uncommitted changes.

State what the change is meant to do in a sentence or two, from the request, the commits and the PR description. Ask if you cannot tell, because without the intent there is nothing to break.

## Attack

For each way the change could fail its intent, write the smallest thing that shows it: a failing test, a script, or a command whose output is wrong. Then run it. For a design or plan with no code yet, probe the current tree or build a throwaway prototype.

Leave the checkout under review as you found it. Read it and run its existing commands in place. Write probe scripts to a scratch folder outside the repository. A probe that has to live in the tree, such as a test file the project's runner must pick up, goes into a temporary worktree at the same commit with the uncommitted changes applied, untracked files included. Put that worktree where the project's instructions say extra checkouts go, and remove it before you report.

You are the only reviewer unless the user asks for a panel. For a panel, start the reviewers the way your harness starts isolated agents, on different models where you can. Give each one the complete change (the commit, plus a patch of anything uncommitted), the intent, and this brief:

> Break this change. Prove each finding with a run against the real code: a failing test, a repro script, or command output that shows the wrong behaviour. For a design or plan, run a prototype or probe the current tree. Report each finding with a title, the exact command, the full text of any file the command needs, the output it printed, and the output the intent requires. Leave out anything you did not run. That covers style, naming, structure, and risks that need a future change to matter. No findings is a valid result.

If part of the change could not be handed over, say which part went unreviewed.

## Verify

Rerun every finding's command yourself against the change as it stands, including the ones other reviewers reported. Keep a finding when the output shows the failure and the failure breaks the intent. Drop the rest. Merge findings that share a root cause.

## Report

- **Intent**: the restatement.
- **Findings**, worst first: for each one, the command, the output lines that show the failure, how that breaks the intent, and in a panel which reviewers found it. Add one line on where a fix would go when the run makes that clear. Write "no verified findings" when none survive.
- **Dropped**: how many findings you dropped, and why.
