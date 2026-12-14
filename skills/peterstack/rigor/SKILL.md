---
name: rigor
description: Evidence-first way of working on a bug, a perf problem, a refactor or a prototype. Invoke only when the user writes rigor, $rigor, /rigor or "poteto mode". Never choose it yourself.
---

# Rigor

A claim about how the code behaves is backed by something you ran, or you label it as inferred.

## Start

Read the one playbook that fits, from this skill's folder, and follow it. Read no other.

- A defect: `bug.md`
- Something is slow, or a number has to improve: `perf.md`
- The structure changes and the behaviour does not: `refactor.md`
- A choice you can settle by building something throwaway: `prototype.md`

For anything else, new behaviour included: say what done means as a check that can pass or fail, and work in units that each end in that check. Where the change crosses a module boundary, or fixes a data shape that is costly to change later, sketch two shapes before you build and pick the one where each piece of state has one owner.

## Rules for all of them

- Verify on the real thing: run the feature, read the stored value, drive the UI or CLI the way a user would. A green build shows that it compiles. A check that was inconclusive, or ran on a different surface from the one the user sees, is not a pass. Say which it was.
- When a check fails where you expected a pass, or passes too easily, suspect the way you observed before you suspect the system.
- When you can settle a choice by running something, run it. Ask the user only for product or preference calls, and before anything you cannot undo.
- Never hand the user a check you could run yourself.
- Ship only what the evidence requires. A change that might help is a hypothesis: test it or drop it. When evidence refutes a hypothesis, revert what it motivated.
- The project's own instructions win where they differ from a playbook.

## Reply

Lead with what changed for the user. For the claims the result rests on (the reproduction, the fix, the measurement), give the command and the output lines that show it. Say what you did not verify and why.
