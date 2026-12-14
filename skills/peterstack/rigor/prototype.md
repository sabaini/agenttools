# Prototype

A prototype exists to make one decision cheaply. The code is thrown away, so the usual bar inverts here: speed beats polish, and the smallest-change rule, tests and clean-up do not apply. The rigor goes into asking the right question.

1. Name the decision: which layout, which interaction, which approach, which timing. No decision, no prototype.
2. Build it in a scratch folder outside the production source, with the lightest thing that shows the answer: plain HTML for a visual choice, the smallest script for a behaviour or timing question. No abstractions, no production framework.
3. When comparing options, build them side by side behind one switch, each labelled. Add an option the user did not ask for when you see a better one.
4. Observe the thing you are deciding: a screenshot of each variant, the printed output, the logged timing. That observation is the evidence. Show visual variants to the user. A description of them is not enough.
5. Report the options, the trade-offs and your pick. Then stop. The real build is a separate task.

Reply with the options, the evidence for each, your recommendation, and the scratch path. Say that the code is throwaway.
