# peterstack user guide

peterstack is a small kit for agent work that has to be backed by something that was run. It has two parts:

- **Six skills** in [`skills/peterstack/`](../skills/peterstack/). A skill is a short text that the agent reads before it starts on a task.
- **The `develop` workflow** in [`t3-workflows/`](../t3-workflows/). It runs several agents on one work item in T3 Code and asks you at fixed points.

The skills are cut down from [pstack](https://github.com/cursor/plugins/tree/main/pstack): about 4,000 words, where the skills folder of pstack has about 49,000.

## Which part for which job

| You want to | Use | How it starts |
| --- | --- | --- |
| Fix a bug and see proof that it is fixed | `rigor` | You name it: `$rigor` |
| Make something faster, against a measurement | `rigor` | You name it |
| Change the structure and keep the behaviour | `rigor` | You name it |
| Settle a choice by building something throwaway | `rigor` | You name it |
| Stop agents repeating a mistake in a repository | `correct` | You name it: `$correct` |
| Have a change attacked before it merges | `interrogate` | "try to break this" |
| Know what a change breaks outside its diff | `blast-radius` | "what could this break" |
| Know whether a performance number can be trusted | `benchmark-checklist` | By itself, once a benchmark was run |
| Know why code is the way it is | `why` | "why does X work this way" |
| Hand over a whole work item, from plan to pull request | `develop` | You start a run |

## Calling a skill

`rigor` and `correct` load only when you name them, because they change how the agent works on the whole task. The other four load by themselves when your request matches their description. You can name those too, and naming is the sure way.

| Where | Write |
| --- | --- |
| T3 Code, any provider | `$rigor` in the composer. The `/` menu lists skills as well. |
| Claude Code | `/rigor` |
| Codex | `$rigor` |
| Pi | `/skill:rigor` |

Put the task after the name:

```text
$rigor the invoice command crashes for clients without a rate card, trace below
```

- A loaded skill stays in that conversation. For work without it, start a new thread.
- In T3 Code with Antigravity, `$rigor` reaches the model as plain text, and the model then reads the skill file itself.
- After you install or change a skill, restart the agent session. In T3 Code that is "Restart agent session" in the command palette. In Pi it is `/reload`.

## The skills

### `rigor`

For a bug, a performance problem, a refactor or a prototype, when every claim about the code should rest on something the agent ran.

```text
$rigor the invoice command crashes for clients without a rate card, trace below
$rigor the export takes 40 s for 60,000 rows and should take under 10
$rigor split billing so that rates and invoices each have one owner, no behaviour change
$rigor prototype two layouts for the settings page so that I can pick one
```

The agent reads one playbook, chosen by the kind of task:

| Task | The agent |
| --- | --- |
| Bug | Reproduces it where you see it. Where a cheap check can express the bug, writes it and watches it fail before it touches the code. Finds the cause by elimination, then fixes where the system first went wrong. Keeps the fix to the fault, and shows that inputs that worked before still give the same result. |
| Performance | Measures a baseline first and vets every number with `benchmark-checklist`. Finds what limits the number from a profile. Tries the cheapest kind of fix first, one change per measurement, and reverts what does not move the number. |
| Refactor | Pins the behaviour with a test or recorded output. Deletes before it reshapes. Moves in small steps, reruns the pin after each, and reverts when the result is not easier to read. |
| Prototype | Names the decision. Builds the options side by side in a scratch folder outside the source. Shows you the evidence and its pick, then stops. The code is throwaway. |
| Anything else | Says what done means as a check that can pass or fail, and works in units that each end in that check. |

The reply leads with what changed for you. For the claims the result rests on, it gives the command and the output lines. It says what it did not verify.

Good to know:

- It asks you only for product or preference calls, and before anything it cannot undo. It does not hand you a check it could run itself.
- A bug fix lists sibling code paths that have the same fault, and fixes only the ones your task covers. Ask for the others in the same message if you want them fixed.
- For a longer push on one number ("get p50 under 30 ms"), it first fixes the workload, the measuring command, the tests and the rule for accepting a change. It keeps one line per attempt and measures the winner again from a fresh start.
- Your project's own instructions win where they differ from a playbook.
- Its description also accepts the plain word "rigor" and "poteto mode" in a message. That relies on the model noticing the words and was not tested, and Codex loads the skill only on `$rigor`.

### `correct`

For a mistake that agents keep repeating in one repository. It turns the mistake into a check, so that the mistake fails loudly the next time.

```text
$correct agents keep importing the raw RPC client outside rpc/
$correct audit this repository for mistakes that agents repeat
```

- With a named mistake it works on that one. For an audit it reads recent commits, reverts, review comments, the agent instruction files and comments that explain workarounds, and groups what it finds. A group counts once it has happened twice.
- It proposes first: for each group, the evidence and the enforcement it recommends. Then it waits for your go, unless you already said which enforcement you want.
- It recommends the least invasive enforcement that works. In rising order of cost: delete what an agent would copy, add a lint or CI check whose error names what to use instead, add a type or a test, restructure. A written rule for agents comes last, because nothing fails when an agent skips it.
- After your go it makes one commit per group and shows that each new check fails on a real past mistake. An exception to a check needs your approval.

The reply gives each group with its evidence, the level it chose, and why a less invasive level did not work.

### `interrogate`

For an adversarial review of a diff, a branch, a pull request or a design. A finding counts only when a run proves it. It fixes nothing.

```text
try to break the feat/trend-reports branch before I merge it
interrogate PR 412
adversarial review of this change, with a panel
```

- The scope is what you name. Otherwise it is the branch's diff from its merge base, uncommitted changes included.
- It first states what the change is meant to do, and asks you when it cannot tell.
- For each way the change could fail it writes the smallest proof (a failing test, a script, a command with wrong output) and runs it.
- It leaves your checkout as it found it. Probes go to a scratch folder, or to a temporary worktree that it removes again.
- It is the only reviewer unless you ask for a panel. For a panel it starts separate reviewers, on different models where it can, and reruns each of their findings itself.

The reply has three parts: the intent, the findings worst first, and how many findings it dropped and why. Each finding has the command, the output lines that show the failure, how that breaks the intent, and where a fix would go when the run makes that clear. With nothing proven it writes "no verified findings".

Good to know: comments on style, naming and structure are left out on purpose. The report is long. In the tests it was about twice the length of a review without the skill.

### `blast-radius`

For a change you do not trust yet: what does it break outside its own diff?

```text
what could this break?
blast radius of the last commit
```

- It finds the one or two facts that the change's safety rests on, and proves them by running code.
- It looks where a search stops: the source of a library at the pinned version, the order in which things run, the JSON an API returns, a database column, a wire format, a feature flag, another program that reads the same bytes.
- It says how sure it is of each fact, on five levels: it said so, it pointed at the line, it showed step by step that the bad case cannot happen, it ran it, it reproduced it in the running app.

The reply names what the change does, the fact it is safe because of (with the level reached and the proof, or "unproven"), the risks, what it checked and cleared, and the cheapest test to run before merging. Each risk says how it breaks, where, how likely and how bad it is, and how to check it.

It pairs with `interrogate`. In the tests a request of this form loaded both:

```text
try to break this branch before I merge it. Also, what could it break in the existing code?
```

### `benchmark-checklist`

For a performance number that is about to be reported or acted on. It loads by itself when the agent ran a benchmark, measured a speedup or a regression, or picks between options on speed. `rigor` uses it for every number in performance work.

```text
the indexed engine is 4.5x faster in my benchmark run, make it the default
vet this number with benchmark-checklist before we act on it
```

Before a run the agent writes down the claim it expects to make, reads the measurement script and checks how busy the machine is. Then it answers seven questions, each from a run:

1. **Why not double?** What limits the number.
2. **Was it tuned?** Each side runs the way production runs it.
3. **Did it break limits?** The arithmetic against disk, network and cores.
4. **Did it error?** Failures are counted and outputs are correct.
5. **Does it reproduce?** At least 5 runs per side, alternating, with median and range.
6. **Does it matter?** The result as a share of the path a user waits on.
7. **Did it happen?** The work ran inside the timed region.

The reply leads with the verdict: faster, slower, no measurable difference, or inconclusive. Then it gives the number with its unit, the run count, the range and the limiter, and says what it did not measure that the decision could turn on.

Good to know: for a rough figure that you ask for, one run is enough, and the reply says that it was one run. A choice between options is never treated as a rough figure, so expect it to take longer than one run.

### `why`

For why code is the way it is: the reason for a design, the origin of a threshold, the change that introduced a regression. Not for how something behaves at runtime.

```text
why does the retry limit default to 7?
why did we pick sqlite for the job queue?
```

The agent answers from the record: the commits and pull request discussions that introduced the code and changed it later, and other sources when that trail is thin. It cites what the authors wrote, marks its own inferences, and says what the record does not answer.

## The `develop` workflow

`develop` takes one work item from plan to pull request in T3 Code. Several agents work on it, each in its own thread, and you decide at fixed points. The workflow pushes only after your answer.

Use it for work that is worth a plan and a review. For a quick fix, a normal thread with `$rigor` has less overhead.

### What a run does

1. The architect reads the code and returns a plan: acceptance criteria and one to four tasks, each with the files it owns and the check that verifies it. It changes no file yet. When a requirement is unclear, it asks you first.
2. You approve the plan, or have it changed.
3. One implementer per task works in its own worktree, at most three at a time.
4. The architect merges their branches and runs the project's checks. The workflow then checks in git that no implementer's work was left out.
5. The reviewer, on another vendor's model, reviews the merged result. Another agent fixes what the reviewer marks as blocking and the reviewer looks again, for up to two rounds.
6. The architect checks the result against each acceptance criterion, runs the checks again and drafts the pull request.
7. You decide what happens with the result.

Which model does which job is the `MODELS` constant at the top of [`develop.ts`](../t3-workflows/develop.ts). In version 4 the architect is Claude Fable 5.2, the implementers and the agent that fixes review issues are Claude Opus 5.5, and the reviewer is Gemini 4 Neon. So a run needs both the Claude and the Antigravity provider set up in T3 Code.

### Start a run

Before the first run, switch on Workflows in T3 Code under Settings, Labs, and register the project's folder as a project there. The app has no start action, so a run starts from a shell:

```sh
node <t3code>/apps/server/dist/bin.mjs workflow start develop \
  --key <a name for this run> \
  --input '{"project": "<project folder>", "workItem": "<what to build>"}' \
  --base-dir ~/.local/share/t3code-source
```

Starting again with the same `--key` gives the same run, not a second one. The input takes these fields:

| Field | Default | What it is |
| --- | --- | --- |
| `project` | Required | The folder of a git repository that is registered as a project in T3 Code |
| `workItem` | Required | What to build. The architect reads the first 20,000 characters. |
| `baseRef` | `origin/main` | The branch the work starts from: a local branch, or a branch of a remote written as `<remote>/<branch>` |
| `startFromOrigin` | `true` when `baseRef` is a branch of a remote | Fetch that branch from the remote and start from what it has there |
| `targetBranch` | `baseRef` without the remote's name, so `main` | The branch the pull request goes to |
| `branch` | A name that T3 Code picks | The name of the branch that gets pushed |
| `prBaseRepo` | The repository of `origin` | The repository the pull request is opened in |
| `issueUrl` | None | The web address of an issue the work is for. The run and the architect's thread link to it. What to build still comes from `workItem`. |
| `approvePlan` | `true` | `false` starts the implementers without the plan question |

The workflow asks git which of the two `baseRef` is. A name that is a local branch counts as local, also with a `/` in it: with `feat/planner` the work starts from your local branch, including commits you have not pushed, and the target is `feat/planner`. Any other name counts as a branch of a remote when it begins with the name of one of the repository's remotes, as `origin/main` does. For a base that is not a branch, such as a tag or a commit, name the `targetBranch` yourself. The plan question shows the base and the target, so you see what the run took them to be before any file changes.

The run then shows in the app: open the command palette and choose "Open workflows". "Needs you" lists the questions that wait for you, and "All runs" lists the runs.

### The questions you get

| Question | When | Your choices |
| --- | --- | --- |
| Clarification needed | Only when the architect has questions, up to 3 rounds | `answer` with your answers in the note, `use-defaults`, `cancel` |
| Plan ready | Always, unless the run was started with `"approvePlan": false` | `go` (a note is passed on to the implementers), `change` with a note (up to 5 times), `cancel` |
| Review still has blocking issues | Only when 2 fix rounds did not clear the review | `continue-to-architect`, `fix-with-guidance` with a note, `stop` |
| Ready to ship | Always | `push-and-open-pr`, `push-branch`, `request-changes` with a note (up to 5 times), `keep-local`, `cancel` |

A question shows on its run's page with one button per choice. The note is the one-line field that "Add a reason" opens under the buttons. A question waits until you answer it: none of the four has a time limit.

### Steering a run

- **Talk first.** Under a question, "Ask the agent first" opens the thread of the agent that worked last. At the plan question and at the ship question that is the architect. Write to it there, then answer the question. For the plan, `change` with a note such as "as discussed" has the architect put what you agreed into the plan. At the ship question the architect may make and commit a change you ask for in its thread. Then answer `request-changes`, which puts the new commit through the review and the final check again.
- **Read the ship question.** Its title starts with "Ready to ship", or with "NOT ready to ship" and the reasons. The choices are the same either way, so a result that is not ready can still be pushed. The question shows what git says, not what an agent claims: the commit, any commits made after the review, uncommitted changes, and whether a trial merge into the target branch is clean. From the agents it shows the reviewer's verdict with the blocking issues that are still open, and the architect's final check: how many acceptance criteria are met and which are not, the checks that ran, the remaining risks, and the draft title and body of the pull request.
- **The commit you were shown is the one that goes out.** The architect is told to push exactly that commit. Afterwards the workflow reads the remote branch, and stops with a message if it holds something else. If the worktree changed while the ship question was open, the run does not push. It goes through another change round, or stops when none is left.
- **Read what an agent did.** Every agent step on the run's page leads to its thread. These threads are not in the sidebar.
- **Keep the server running.** A run only advances while the T3 Code server is online. Finished steps are kept, so after a restart the run goes on where it was.

### How a run ends

- **Completed.** You chose a push or `keep-local`. The run's result gives the branch and the commit, the address of the pull request, the architect's summary, the acceptance criteria, the checks that ran, the remaining risks, your change requests and the run's worktrees.
- **Stopped.** The run ended on purpose and says why: you chose `cancel` or `stop`, the architect returned no usable plan, an implementer did not finish, or the commit you approved is not what the worktree or the remote branch holds. A stopped run cannot be resumed. Its commits stay in the worktree that the reason names.
- **Paused.** A step failed, for example because an agent ran out of time: each agent turn has a limit between 15 and 45 minutes. Open the run, read the error, fix the cause and choose "Resume". The failed step then runs again.
- **Cancelled.** "Cancel run" on the run's page ends a run at any point and stops its agents.

A run never removes its worktrees or its local branches: one worktree for the architect, which holds the result, and one for each implementer. The run's result lists them. Remove them yourself when you no longer need them.

The workflow's briefs name none of the six skills, and the skills have not been tested inside a run. How to change the workflow, check it and make a new version live is in [t3-workflows/README.md](../t3-workflows/README.md).

## Set up on another machine

Each agent finds the skills in its own way. Set up the ones you use.

```sh
REPO=~/src/agenttools   # where you cloned this repository

# Claude Code: one link per skill
mkdir -p ~/.claude/skills
for s in rigor correct interrogate blast-radius benchmark-checklist why; do
  ln -s "$REPO/skills/peterstack/$s" ~/.claude/skills/"$s"
done

# Codex: one link to the whole folder
mkdir -p ~/.codex/skills
ln -s "$REPO/skills/peterstack" ~/.codex/skills/peterstack
```

**Antigravity** reads the folders named in `~/.gemini/config/skills.json`. Use an absolute path. If the file exists already, add the entry to its `entries` list.

```json
{ "entries": [{ "path": "/absolute/path/to/agenttools/skills/peterstack" }] }
```

**Pi** reads the repository's whole `skills/` folder and finds the six skills one folder down. It gets that folder in one of two ways:

- A link, when `~/.pi/agent/skills` does not exist yet: `ln -s "$REPO/skills" ~/.pi/agent/skills`. The machine the checks ran on is set up like this.
- The Pi package install that the [README](../README.md) describes. This way was not checked for these skills.

**T3 Code** uses each provider's own skill folders, so there is nothing to set up in it. The workflow file is installed as [t3-workflows/README.md](../t3-workflows/README.md) describes.

To check the result, type `$` in the composer of T3 Code or in Codex and look for the six names. In Claude Code and Pi, ask the agent which skills it has.

Three things to leave alone:

- Do not link these skills into `~/.agents/skills/`. Antigravity lists a linked skill there and then refuses to read its files.
- Do not set `disable-model-invocation` on `rigor` or `correct`. Antigravity hides a skill that sets it, and could then never load it. The two skills say in their description that they load only when named, and Codex enforces that through `agents/openai.yaml` in each of the two folders.
- Do not put notes or other loose `.md` files directly into `skills/`. Pi loads them as skills.

## What is tested, and what it costs

The skills were tested on 2026-12-13 with Gemini 4 Neon at the `xhigh` thinking level, in T3 Code, on four small test repositories with hidden checks. Each task ran with and without the skill. Scripts scored what a script can score, and judges that did not know which run had a skill scored the rest.

Without any skill the model already passed every pass-or-fail check. The skills changed the graded measures:

| Skill | Measure | Without | With |
| --- | --- | --- | --- |
| `rigor`, bug fix | Inputs that still worked after the fix, of 14 that worked before | 3, 5, 10 | 8, then 14 after one added step |
| `rigor`, bug fix | Runs in which a test was seen failing before the fix | 0 of 3 | 2 of 2 |
| `benchmark-checklist` | Measurement-quality points met, of 6, by a judge | 2, 2 | 5, then 6 |
| `interrogate` with `blast-radius` | Reported problems that were real new defects, by a judge | 5 of 15, 5 of 12 | 5 of 7, then 4 of 6 |

- **Cost.** Replies with a skill were about twice as long. Runs took from about the same time to about twice as long.
- **Not tested.** `correct`, `why`, and the performance, refactor and prototype playbooks of `rigor`. Other models. The skills inside a `develop` run.
- **Thin evidence.** Two runs with each tested skill, two or three without, small repositories, and judges of the same model.

A skill is an instruction, not a guarantee. The replies are built so that you can check them: the commands and the output lines are in them.

Whether the skills load was checked on all four agents:

| Agent | What was checked |
| --- | --- |
| Antigravity, through T3 Code | All test runs. `benchmark-checklist`, `interrogate` and `blast-radius` loaded by themselves on matching requests, and `rigor` loaded on `$rigor`. `correct` and `why` were listed and readable, but no task used them. |
| Codex | Its skill list shows all six. `$rigor` gives the model the skill text. Unnamed, `rigor` and `correct` stay out of the model's list. |
| Claude Code | A session's skill list shows all six. |
| Pi | Its loader finds all six. |

No full task was run with a skill on Claude Code, Codex or Pi.

`develop` was checked in two ways:

- **A dry run.** It puts the workflow through the real T3 Code engine with scripted agents and real git, in 47 scenarios. Among them are the questions with their limits, base branches with and without a remote, a worktree that changes while the ship question is open, and a push that does not match the approved commit. It cannot show whether real agents follow their briefs.
- **One real run**, with version 2 on 2026-12-12, on a work item that needed one task. It reached the ship question 23 minutes after the start, after five agent turns in three threads, and the reviewer approved at its first review.

Versions 3 and 4 had not run with real agents by 2026-12-13. Version 3 added the plan question, the change requests and talking to the architect while a question waits. Version 4 changed how the workflow tells a local base branch from a branch of a remote. Both have run in the dry run only, and were not tried in the app. The real run needed no clarification, no fix round and no question about blocking issues, so real agents have not been seen in those either.

## Changing a skill

- Edit the files under `skills/peterstack/<name>/`. The links make the change visible to every agent. Restart the agent session afterwards.
- Change a line only with a reason, and keep the texts short. Their size is the point.
- When a change could alter behaviour, run the matching test repository again. The kit with the four repositories, the harness, the transcripts and the verdicts is not in this repository. On the machine where the tests ran it is `~/.local/share/peterstack/eval-2026-12-13.tar.gz`.
- Keep the `name` in the frontmatter equal to the folder name, and keep `agents/openai.yaml` in `rigor` and `correct`.
- The skills adapt pstack's text. Keep [the notice and the licence](../third-party/pstack/NOTICE.md) in the repository for as long as any of them is here.

## When something does not load

| What you see | Likely cause | What to do |
| --- | --- | --- |
| The agent ignores `$rigor`, or does not know a skill | The session started before the skill was installed or changed | Restart the agent session |
| A review request did not load `interrogate` or `blast-radius` | The request did not match the description | Name the skill: `$interrogate` |
| Antigravity lists a skill and then works without it | The skill is a link in `~/.agents/skills/` | Remove the link and name the folder in `skills.json` |
| A skill is missing on Antigravity only | Its frontmatter sets `disable-model-invocation` | Remove the flag |
| Codex does not list `rigor` or `correct` when asked | Intended: they load only when named | Write `$rigor` |
| Pi offers a skill that is not one of yours | A loose `.md` file sits directly in `skills/` | Move the file out of `skills/` |

## Credits

The skills are distilled from [pstack](https://github.com/cursor/plugins/tree/main/pstack) 0.15.51 by Lauren Tan (poteto), MIT licensed. Which skill comes from which part of pstack is in [third-party/pstack/NOTICE.md](../third-party/pstack/NOTICE.md).
