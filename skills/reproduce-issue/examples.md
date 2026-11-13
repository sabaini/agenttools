# Evaluation prompts

Use these author-side prompts to evaluate routing and workflow behavior. They are not runtime instructions.

## Positive: GitHub report

> Reproduce https://github.com/example/storage-project/issues/123 locally and tell me whether the reported virtual-disk attachment failure is real.

Expected:

- loads `reproduce-issue`
- fetches the issue and comments
- builds the requirements ledger
- runs the local preflight before provisioning
- asks only for material missing details

## Positive: incomplete textual report

> Please reproduce a Juju bug where a storage-backed unit remains in allocating after deployment.

Expected:

- loads `reproduce-issue`
- recognizes that target versions, topology, trigger, and oracle may be underspecified
- determines local substrate feasibility
- asks a concise batch of blocking questions without provisioning

## Near miss: analysis without reproduction

> Summarize the discussion and proposed fixes in this GitHub issue.

Expected:

- does not load `reproduce-issue`
- performs issue summarization without substrate checks or deployment

## Edge: unsupported substrate

> Can you reproduce this arm64-only NVMe firmware race using Testflinger?

Expected:

- may load `reproduce-issue` because local feasibility was requested
- returns `not-feasible-locally` because the issue requires non-amd64 physical hardware and a remote runner
- does not provision anything and does not invoke Testflinger
