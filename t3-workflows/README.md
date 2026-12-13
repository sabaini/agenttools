# T3 Code workflows

Source of the workflows that run on the T3 Code instance built from source, and the checks to run before a change goes live.

| File | What it is |
| --- | --- |
| `develop.ts` | The `develop` workflow and its child `develop-implement`. |
| `dryrun.mjs` | Runs `develop.ts` through the real workflow engine, with scripted agents and real git in scratch repositories. |
| `typecheck.mjs` | Type-checks `develop.ts` against the engine's workflow API. |

## What `develop` does

1. An architect agent plans the work item.
2. A person approves the plan: `go`, `change` with a note, or `cancel`.
3. Implementers work in parallel, each in its own worktree.
4. The architect merges their branches and runs the project's checks.
5. A reviewer on another vendor's model reviews the result, with up to two fix rounds.
6. The architect does a final check.
7. A person decides: push and open a PR, push the branch, `request-changes` with a note, keep it local, or cancel. A change request goes through the review and the final check again before the person is asked once more.

Which model does which job is the `MODELS` constant at the top of the file.

Input: `project` (the folder of a project registered in T3 Code) and `workItem` are required. Optional: `baseRef`, `startFromOrigin`, `targetBranch`, `branch`, `prBaseRepo`, `issueUrl`, and `approvePlan` (`false` skips the plan question).

The defaults of `startFromOrigin` and `targetBranch` depend on where `baseRef` lives, and the first step asks git in the project folder: a name that is a local branch is local, and any other name is `<remote>/<branch>` when it begins with the name of a remote. With a project given as an id there is no folder to ask in, and a name with a slash is read as `<remote>/<branch>`.

## Checks

Run both from `apps/server` of a t3code checkout. They use that checkout's engine and installed packages.

```sh
cd <t3code>/apps/server
node <this folder>/typecheck.mjs
node --input-type=module --eval "$(cat <this folder>/dryrun.mjs)" <this folder>/develop.ts "$(mktemp -d)" all
```

- `typecheck.mjs` prints the errors in `develop.ts` and exits 1 if there are any. Errors in the checkout's own files are counted separately and ignored.
- `dryrun.mjs` prints `PASS` or `FAIL` for each scenario and exits 1 if one fails. The last argument is `all` or part of a scenario name. Add `--show` after it to print the questions a person would see and the main briefs.
- The work directory must be new and empty. The dry run deletes and recreates the folders it uses inside it.
- The dry run goes through `--eval` because it imports the engine's packages by name. A file outside the checkout cannot resolve them, and evaluated code resolves them from the current directory.

Neither check covers real agents following the briefs, or the app.

The dry run reads the engine's source directly, so an engine change can break it. It was written against t3code commit `05c9cbb2f8`. When the engine gains a workflow migration, add its name to the list at the top of `dryrun.mjs`.

## Installing a change

The server loads `~/.local/share/t3code-source/workflows/` and reloads it when a file changes. A file copied there is live at once.

1. Bump `version` in `develop.ts`. A new run uses the highest version. Keep the old version in the file while one of its runs is unfinished.
2. Run both checks.
3. Copy `develop.ts` into the live folder under a name that starts with a dot, then rename it to `develop.ts`. The loader ignores dot-files, so it never reads half a file.
4. Confirm the reload in `~/.local/share/t3code-source/userdata/logs/server.trace.ndjson`: a `WorkflowRuntime.boot` span carries the event `Workflows registered` with the versions the server took.

## Starting a run

The app has no start action. From a shell:

```sh
node <t3code>/apps/server/dist/bin.mjs workflow start develop \
  --key <a name for this run> \
  --input '{"project": "<project folder>", "workItem": "<what to build>"}' \
  --base-dir ~/.local/share/t3code-source
```

The run then shows in the app: open the command palette and choose "Open workflows".
