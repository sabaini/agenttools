# README

Tools for coding agents (currently focused on pi).

## Available extensions

This package currently exposes these pi commands:

- `/review`
- `/specwriter`
- `/spectorator`
- `/gh-faults`

It also exposes prompt templates from `pi-prompts/` and shared skills from `skills/`.

## Pi package usage

This repository is a local pi package. It exposes:

- extensions from `pi-extensions/`
- skills from `skills/`
- prompt templates from `pi-prompts/`

Packaging note:

- keep `package.json` manifest entries directory-based (`./pi-extensions`, `./skills`, `./pi-prompts`), not glob-only
- this is important for local-package mode: directory entries reliably load nested extension entrypoints like `pi-extensions/review/index.ts`
- with glob-only manifest entries, pi may still show the package in `pi list` while commands such as `/review` are missing because the package resources were not actually registered
- after changing package resources, run `/reload`

Install it globally so commands like `/review`, `/specwriter`, `/spectorator`, and `/gh-faults` are available in every project:

```bash
pi install /home/ubuntu/src/agenttools
```

Then reload pi resources:

```text
/reload
```

## Spectorator extension

`/spectorator` creates a fixed-format markdown spec skeleton, asks the agent to fill it in, and then opens a Plannotator-powered browser review gate through the `spectorator_review_spec` tool. Feedback and annotations are returned to the agent for another edit/review cycle until the spec is approved.

Spec files default to `~/data/specs`; set `SPECTORATOR_DIR` to override the directory.

Examples:

```text
/spectorator add browser review for specs
/spectorator --title "Spectorator" --path specs/spectorator.md create a spec creation/review extension
```

`/specwriter` remains useful for improving an existing spec draft.

## Review skill

`skills/reviewskill` is the review engine and works in any Agent Skills-compatible harness. Its dependency-free Python scripts prepare deterministic review packets for working-tree, branch/range, GitHub PR, or whole-repository scopes. The rubrics live in `skills/reviewskill/rubrics/`; all are applied unless `--rubrics` selects a subset, and `--rubric-dir` adds or overrides rubrics from another directory.

Optional browser presentation is available via `skills/reviewskill/scripts/present_review.py`, which renders a Markdown review report to a sibling HTML file and opens it when a GUI/browser is available.

Run the engine's tests with `npm run test:py`.

## Review extension

The Pi `/review` extension is a thin front end over the review skill: it provides the rubric, scope, and pull-request pickers, then runs `prepare_review.py` and hands the resulting packet to the agent. It needs `python3` on the PATH. The extension also registers a `prepare_review` tool that runs the same script.

`review-*` prompt templates from your user or project prompt directories are passed to the engine as extra rubric directories, so they show up in the `/review` picker next to the bundled rubrics. Reports are written to `.pi/reviews/`.

Interactive `/review` prompts ask the agent to call `present_review` after writing the Markdown review. If the session has a UI and a graphical environment, the tool runs `present_review.py`, which renders a sibling `.html` file and opens it in the default browser. If not, behavior falls back to the Markdown summary/path response.

Branch-scoped reviews accept any valid git ref (branch/tag/commit) for `base` and `head`. You can also pass a revision expression in `base` (for example `base..head`, `base...head`, or single-commit selectors like `abc123^!`) when using `/review` custom range mode or `prepare_review` branch scope.

Examples:

```text
# /review UI -> choose "Custom ref range"
HEAD^...HEAD
v1.2.0..main
abc1234...def5678
05dce7c^!

# tool form
prepare_review scope=branch base=HEAD^...HEAD
prepare_review scope=branch base=v1.2.0..main
prepare_review scope=branch base=05dce7c^!
```

## peterstack

Six skills in `skills/peterstack/`, distilled from [pstack](https://github.com/cursor/plugins/tree/main/pstack), and the `develop` workflow for T3 Code in [`t3-workflows/`](t3-workflows/README.md). The notice and licence for the skills are in `third-party/pstack/`.

The user guide is [docs/peterstack.md](docs/peterstack.md). It covers how to call each skill and what it does, how to start and steer a `develop` run, the setup for Claude Code, Codex, Antigravity and Pi, and what was tested.

| Skill | What it is for | When it loads |
| --- | --- | --- |
| `rigor` | Evidence-first work on a bug, a perf problem, a refactor or a prototype | Only when you name it: `$rigor`, `/rigor` |
| `correct` | Turn a mistake that agents keep repeating into a check | Only when you name it: `$correct`, `/correct` |
| `interrogate` | Adversarial review in which a finding counts only when a run proves it | "try to break this", "adversarial review" |
| `blast-radius` | What a change could break outside its diff | "what could this break", "blast radius" |
| `benchmark-checklist` | Vet a performance number before acting on it | When a measured speedup or regression is about to be used |
| `why` | Why code is the way it is, from the recorded history | "why does X work this way" |
