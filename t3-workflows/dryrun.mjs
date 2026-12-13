// Dry run of develop.ts (version 4) through the real workflow engine, with scripted agents and real git in
// scratch repositories. Run from apps/server of a t3code checkout: the engine is read from there, and
// code given to --eval resolves bare imports from the current directory.
//   node --input-type=module --eval "$(cat dryrun.mjs)" <develop.ts> <new empty work dir> [all | part of a scenario name] [--show]
// The folders it uses inside the work dir are deleted and made again.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [workflowFile, workDir, filter = "", show = ""] = process.argv.slice(1);
if (
  workflowFile === undefined ||
  workDir === undefined ||
  !fs.existsSync(path.join(process.cwd(), "src/workflows/WorkflowEngine.ts"))
) {
  console.error(
    [
      "Run from apps/server of a t3code checkout:",
      '  node --input-type=module --eval "$(cat dryrun.mjs)" <develop.ts> <new empty work dir> [all | part of a scenario name] [--show]',
    ].join("\n"),
  );
  process.exit(2);
}
const src = pathToFileURL(path.join(process.cwd(), "src") + path.sep).href;
const migrations = [];
for (const name of [
  "110_Workflows",
  "113_WorkflowSkippedRuns",
  "115_WorkflowRunTags",
  "117_WorkflowMailSender",
  "118_WorkflowPools",
  "119_WorkflowRunSubject",
  "122_WorkflowOpenedRunReceipts",
  "123_WorkflowRunTagIndex",
  "131_WorkflowRunResultPreviews",
]) {
  migrations.push((await import(`${src}persistence/Migrations/${name}.ts`)).default);
}
const { WorkflowAgents, WorkflowAgentError } = await import(`${src}workflows/WorkflowAgents.ts`);
const WorkflowEngine = await import(`${src}workflows/WorkflowEngine.ts`);
const WorkflowRuntime = await import(`${src}workflows/WorkflowRuntime.ts`);
const Workflows = await import(`${src}workflows/Workflows.ts`);

// Scratch repositories must not read the developer's git settings, sign commits or ask for anything.
// A folder in the work dir that is no repository must not count as part of one further up.
fs.mkdirSync(workDir, { recursive: true });
Object.assign(process.env, {
  GIT_CEILING_DIRECTORIES: fs.realpathSync(workDir),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "dry run",
  GIT_AUTHOR_EMAIL: "dryrun@example.invalid",
  GIT_COMMITTER_NAME: "dry run",
  GIT_COMMITTER_EMAIL: "dryrun@example.invalid",
});

const sh = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const append = (dir, file, text) => fs.appendFileSync(path.join(dir, file), text);
const commit = (dir, message) => {
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", message);
  return sh(dir, "rev-parse", "HEAD");
};
const head = (dir) => sh(dir, "rev-parse", "HEAD");
const contains = (dir, sha) => {
  try {
    sh(dir, "merge-base", "--is-ancestor", sha, "HEAD");
    return true;
  } catch {
    return false;
  }
};
const remoteHead = (world, branch) =>
  sh(world.project, "ls-remote", world.origin, `refs/heads/${branch}`).split(/\s+/)[0] ?? "";

const makeWorld = (name) => {
  const home = path.join(workDir, name);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(path.join(home, "wt"), { recursive: true });
  const origin = path.join(home, "origin.git");
  const project = path.join(home, "project");
  sh(home, "init", "-q", "--bare", "-b", "main", origin);
  sh(home, "init", "-q", "-b", "main", project);
  sh(project, "remote", "add", "origin", origin);
  write(project, "a.txt", "alpha\n");
  write(project, "b.txt", "beta\n");
  write(project, "shared.txt", "one\ntwo\nthree\n");
  commit(project, "base");
  sh(project, "push", "-q", "-u", "origin", "main");
  return { name, home, origin, project, worktrees: 0 };
};

// What the server does for a new thread's workspace, as far as this workflow uses it.
const launch = (sc, input) => {
  const workspace = input.launch?.workspace;
  if (workspace === undefined || workspace.type === "root") return sc.world.project;
  if (workspace.type === "existing_worktree") return workspace.worktreePath;
  if (workspace.startFromOrigin) sh(sc.world.project, "fetch", "-q", "origin");
  const n = ++sc.world.worktrees;
  const dir = path.join(sc.world.home, "wt", `w${n}`);
  sh(sc.world.project, "worktree", "add", "-q", "-b", workspace.branch ?? `t3/w${n}`, dir, workspace.baseRef);
  return dir;
};

const task = (id, file) => ({
  id,
  title: `Task ${id}`,
  ownedFiles: [file],
  instructions: `Append a greeting to ${file}.`,
  verification: `cat ${file}`,
});
const blocking = (description) => ({
  severity: "blocking",
  file: "a.txt",
  description,
  suggestedFix: "Say hello properly.",
});

// Agents that do what their brief says, unless a scenario scripts a step otherwise.
const defaults = {
  plan: (c) => ({
    status: "ready",
    title: "Greeting",
    summary: "Add a greeting in two files.",
    questions: [],
    acceptanceCriteria: ["a.txt greets", "b.txt greets"],
    integrationWorktreePath: c.cwd,
    tasks: [task("t1", "a.txt"), task("t2", "b.txt")],
  }),
  implement: (c) => {
    const id = /Your task \((\w+)\)/.exec(c.prompt)[1];
    const file = /^- (\S+\.txt)$/m.exec(c.prompt)[1];
    append(c.cwd, file, `hello from ${id}\n`);
    const sha = commit(c.cwd, `${id}: greet in ${file}`);
    const impl = {
      taskId: id,
      title: `Task ${id}`,
      branch: sh(c.cwd, "symbolic-ref", "--short", "HEAD"),
      worktreePath: c.cwd,
      commits: [sha],
      filesChanged: [file],
      summary: `Greets in ${file}.`,
      verificationRun: `cat ${file}`,
    };
    c.sc.impls.push(impl);
    return impl;
  },
  integrate: (c) => {
    const rename = /run `git branch -M ([^`]+)`/.exec(c.prompt);
    if (rename) sh(c.cwd, "branch", "-M", rename[1]);
    const impls = [...c.sc.impls].sort((a, b) => a.taskId.localeCompare(b.taskId));
    for (const impl of impls) {
      sh(c.cwd, "merge", "-q", ...(impls.length === 1 ? ["--ff-only"] : ["--no-ff", "-m", `merge ${impl.branch}`]), impl.branch);
    }
    return {
      worktreePath: c.cwd,
      mergedBranches: impls.map((impl) => impl.branch),
      conflictNotes: [],
      summary: "Merged every branch. Checks pass.",
    };
  },
  "integrate-again": (c) => {
    for (const impl of c.sc.impls) {
      if (sh(impl.worktreePath, "status", "--porcelain") !== "") commit(impl.worktreePath, "left over");
      sh(c.cwd, "merge", "-q", "--no-ff", "-m", `merge ${impl.branch} again`, impl.branch);
    }
    return {
      worktreePath: c.cwd,
      mergedBranches: c.sc.impls.map((impl) => impl.branch),
      conflictNotes: [],
      summary: "Merged what was missing.",
    };
  },
  review: () => ({ approved: true, summary: "Looks right.", issues: [] }),
  fix: (c) => {
    append(c.cwd, "a.txt", "fixed\n");
    return { commits: [commit(c.cwd, "fix review issue")], summary: "Fixed it.", verificationRun: "cat a.txt" };
  },
  "architect-double-check": () => ({
    readyToShip: true,
    commitCount: 99,
    planCompliance: [
      { criterion: "a.txt greets", status: "met", evidence: "cat a.txt" },
      { criterion: "b.txt greets", status: "met", evidence: "cat b.txt" },
    ],
    verificationRun: "cat a.txt b.txt",
    summary: "Both criteria are met.",
    prTitle: "Add a greeting",
    prBody: "## Summary\n\nAdds a greeting to `a.txt` and `b.txt`.",
    residualRisks: [],
  }),
  change: (c) => {
    if (sh(c.cwd, "status", "--porcelain") !== "") {
      return { commits: [commit(c.cwd, "finish what was left in the worktree")], summary: "Committed what was left in the worktree.", verificationRun: "cat a.txt b.txt" };
    }
    if (c.prompt.startsWith("The person chose to push")) {
      return { commits: [], summary: "The commit made in the thread is what they asked for there.", verificationRun: "cat a.txt b.txt" };
    }
    append(c.cwd, "b.txt", "changed as asked\n");
    return { commits: [commit(c.cwd, "change as asked")], summary: "Changed b.txt as asked.", verificationRun: "cat b.txt" };
  },
  ship: (c) => {
    const push = /`(git push origin ([0-9a-f]{40}):refs\/heads\/[^`]+)`/.exec(c.prompt);
    const upstream = /`(git branch --set-upstream-to=[^`]+)`/.exec(c.prompt);
    if (!push || !upstream) throw new Error("the ship brief does not carry the push commands");
    execFileSync("bash", ["-c", push[1]], { cwd: c.cwd, stdio: "pipe" });
    execFileSync("bash", ["-c", upstream[1]], { cwd: c.cwd, stdio: "pipe" });
    return c.wantsPr
      ? { headSha: push[2], prUrl: "https://example.invalid/pr/1", notes: "Pushed and opened the PR." }
      : { headSha: push[2], notes: "Pushed." };
  },
};

const turns = new Map();
const scenarioByProject = new Map();
const scenarioByThread = new Map();
let threadSeq = 0;

const agents = {
  start: (input) =>
    Effect.try({
      try: () => {
        const known = turns.get(input.key);
        if (known !== undefined) return { threadId: known.threadId, turnId: input.key };
        const sc =
          input.thread === undefined
            ? scenarioByProject.get(input.project)
            : scenarioByThread.get(input.thread);
        if (sc === undefined) throw new Error(`no scenario for ${input.key}`);
        let threadId = input.thread;
        if (threadId === undefined) {
          threadId = `thread-${++threadSeq}`;
          scenarioByThread.set(threadId, sc);
          sc.threads.set(threadId, launch(sc, input));
        }
        const step = input.origin.step;
        const c = {
          sc,
          key: input.key,
          workflow: input.origin.workflow,
          step,
          prompt: input.prompt,
          threadId,
          cwd: sc.threads.get(threadId),
          continued: input.thread !== undefined,
          model: input.model,
          launch: input.launch,
          wantsPr: input.outputSchema?.properties?.prUrl !== undefined,
        };
        sc.calls.push(c);
        if (input.key.includes("/correct/")) {
          sc.failures.push(`${step} was asked to correct its output: ${input.prompt.slice(0, 400)}`);
        }
        const local = step.replace(/^change\/\d+\//, "");
        const family = local.split("/")[0];
        const handler =
          sc.script[step] ?? sc.script[local] ?? sc.script[family] ?? defaults[local] ?? defaults[family];
        if (handler === undefined) throw new Error(`no agent is scripted for step ${step}`);
        const output = handler(c);
        turns.set(input.key, {
          threadId,
          result: { ending: "completed", detail: "", reply: "done", output },
        });
        return { threadId, turnId: input.key };
      },
      catch: (cause) => new WorkflowAgentError({ reason: String(cause?.stack ?? cause) }),
    }),
  result: (turn) => Effect.sync(() => turns.get(turn.turnId).result),
  interrupt: () => Effect.succeed("ended"),
};

const ended = ["completed", "stopped", "skipped", "cancelled"];

const drive = (workflows, sc, payload) =>
  Effect.gen(function* () {
    scenarioByProject.set(payload.project ?? sc.world.project, sc);
    const { runId } = yield* workflows.start(
      "develop",
      { project: sc.world.project, workItem: "Add a greeting to a.txt and b.txt.", ...payload },
      { idempotencyKey: sc.world.name },
    );
    const deadline = Date.now() + 120_000;
    const answered = new Set();
    for (;;) {
      const detail = yield* workflows.get(runId);
      if (ended.includes(detail.run.status)) return detail;
      const open = detail.questions.filter((question) => !answered.has(question.name));
      if (open.length > 0) {
        const question = open[0];
        sc.questions.push(question);
        const answer = sc.answers[question.name];
        if (answer === undefined) {
          sc.failures.push(`no answer is scripted for ${question.name}`);
          return detail;
        }
        answered.add(question.name);
        yield* workflows.answer(runId, question.name, typeof answer === "function" ? answer(question, sc) : answer);
        continue;
      }
      if (detail.run.status === "paused") {
        if (sc.pauses === "resume" && sc.paused === undefined) {
          sc.paused = detail;
          sc.repair(sc);
          yield* workflows.resume(runId);
          continue;
        }
        if (sc.pauses) yield* workflows.cancel(runId, "dry run over");
        return detail;
      }
      if (Date.now() > deadline) {
        sc.failures.push(`timed out in status ${detail.run.status} (${detail.run.detail})`);
        yield* workflows.cancel(runId, "dry run timed out");
        return detail;
      }
      yield* Effect.sleep("30 millis");
    }
  });

const scenarios = [];
const scenario = (name, about, options) => scenarios.push({ name, about, ...options });

// ---------------------------------------------------------------- scenarios

scenario("s01-approved", "two tasks, approved review, push and PR on a branch with a slash", {
  payload: { branch: "feature/greeting" },
  answers: { "approve-ship": { choice: "push-and-open-pr" } },
  check: (t, sc, run) => {
    const approved = t.step("verify-ready").headSha;
    t.equal("run status", run.status, "completed");
    t.equal("action", run.result?.action, "pushed-and-pr-opened");
    t.equal("branch", run.result?.branch, "feature/greeting");
    t.equal("reported head is the approved commit", run.result?.headSha, approved);
    t.equal("remote branch is at the approved commit", remoteHead(sc.world, "feature/greeting"), approved);
    t.equal("PR URL comes from the agent", run.result?.prUrl, "https://example.invalid/pr/1");
    t.equal("verify-merged finds nothing missing", t.step("verify-merged").missing.length, 0);
    t.equal("no second integration turn", t.calls("integrate-again").length, 0);
    t.equal("review-head/1 is the commit after integration", t.step("review-head/1").headSha, approved);
    t.includes("review brief names the commit", t.call("review/1").prompt, `The commit under review is \`${approved}\``);
    t.excludes("review brief has no dirty note", t.call("review/1").prompt, "uncommitted changes");
    t.equal("commit count is read from git, not the architect's 99", t.step("ship-facts").commitCount, 4);
    t.equal("nothing unreviewed", t.step("ship-facts").unreviewedCount, 0);
    t.equal("target check ran", t.step("target-check").outcome, "done");
    t.equal("target is origin/main, fetched", `${t.step("target-check").value?.ref} ${t.step("target-check").value?.fetched}`, "origin/main true");
    t.equal("target gained nothing", t.step("target-check").value?.behind, 0);
    t.starts("ship question title", t.question("approve-ship").title, 'Ready to ship: "Greeting" (feature/greeting)');
    t.includes("ship body shows the commit", t.question("approve-ship").data.body, `**Commit** \`${approved}\` on \`feature/greeting\`, 4 commit(s)`);
    t.includes("ship body shows the review", t.question("approve-ship").data.body, `**Review** of \`${approved}\`: approved.`);
    t.includes("ship body shows the PR body", t.question("approve-ship").data.body, "Adds a greeting to `a.txt` and `b.txt`.");
    t.includes("ship brief pushes the commit by SHA", t.call("ship").prompt, `git push origin ${approved}:refs/heads/feature/greeting`);
    t.equal("upstream is set", sh(t.integration(), "rev-parse", "--abbrev-ref", "feature/greeting@{upstream}"), "origin/feature/greeting");
    t.includes("final check is read-only", t.call("architect-double-check").prompt, "Do NOT edit files or create commits");
    t.includes("integration runs the checks", t.call("integrate").prompt, "Run the project's relevant verification checks on the combined tree");
    t.excludes("integration brief has no approval note", t.call("integrate").prompt, "The person approved the plan with this note");
    t.equal("implementers still run as develop-implement", t.calls("implement").every((c) => c.workflow === "develop-implement"), true);
  },
});

scenario("s02-unmerged-then-fixed", "the architect skips one branch and one worktree is dirty; a second turn repairs it", {
  script: {
    integrate: (c) => {
      const [first, second] = [...c.sc.impls].sort((a, b) => a.taskId.localeCompare(b.taskId));
      sh(c.cwd, "merge", "-q", "--no-ff", "-m", `merge ${first.branch}`, first.branch);
      write(second.worktreePath, "forgotten.txt", "not committed\n");
      return { worktreePath: c.cwd, mergedBranches: [first.branch, second.branch], conflictNotes: [], summary: "Merged both (it says)." };
    },
  },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    const missing = t.step("verify-merged").missing;
    t.equal("run status", run.status, "completed");
    t.equal("one task is reported missing", missing.map((m) => m.taskId).join(","), "t2");
    t.includes("the miss names the unmerged head", missing[0]?.problem ?? "", "is not contained in the integration head");
    t.includes("the miss names the dirty tree", missing[0]?.problem ?? "", "it has uncommitted changes");
    t.equal("the architect gets one more turn", t.calls("integrate-again").length, 1);
    t.equal("that turn continues the architect thread", t.call("integrate-again").threadId, t.call("plan/1").threadId);
    t.includes("its brief carries the finding", t.call("integrate-again").prompt, "Task t2");
    t.equal("the second check passes", t.step("verify-merged-again").missing.length, 0);
    t.includes("reviewer sees both integration summaries", t.call("review/1").prompt, "Second integration pass: Merged what was missing.");
    t.equal("action", run.result?.action, "kept-local");
    t.equal("no head-at-ship step when keeping local", t.hasStep("head-at-ship"), false);
  },
});

scenario("s03-still-unmerged", "the second integration turn changes nothing, so the run pauses", {
  pauses: true,
  script: {
    integrate: (c) => ({ worktreePath: c.cwd, mergedBranches: [], conflictNotes: [], summary: "Did nothing." }),
    "integrate-again": (c) => ({ worktreePath: c.cwd, mergedBranches: [], conflictNotes: [], summary: "Still nothing." }),
  },
  answers: {},
  check: (t, sc, run, detail) => {
    t.equal("both tasks are reported missing", t.step("verify-merged").missing.length, 2);
    t.equal("the run paused", detail.pausedAs, "paused");
    t.includes("the pause says what is missing", detail.pausedDetail ?? "", "still misses implementer work after a second pass");
    t.equal("no review ran", t.calls("review/1").length, 0);
  },
});

scenario("s16-pause-then-resume", "the same pause, then someone merges by hand and resumes the run", {
  pauses: "resume",
  script: {
    integrate: (c) => ({ worktreePath: c.cwd, mergedBranches: [], conflictNotes: [], summary: "Did nothing." }),
    "integrate-again": (c) => ({ worktreePath: c.cwd, mergedBranches: [], conflictNotes: [], summary: "Still nothing." }),
  },
  repair: (sc) => {
    const integration = sc.calls.find((call) => call.step === "plan/1").cwd;
    for (const impl of sc.impls) sh(integration, "merge", "-q", "--no-ff", "-m", `merge ${impl.branch} by hand`, impl.branch);
  },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run, detail) => {
    t.equal("the run paused first", detail.pausedAs, "paused");
    t.equal("after the repair and a resume it completes", run.status, "completed");
    t.equal("the architect was not asked a third time", t.calls("integrate-again").length, 1);
    t.equal("the check passed on its second try", t.stepRecord("verify-merged-again").status, "completed");
    t.equal("the review then ran once", t.calls("review/1").length, 1);
    t.equal("all four commits are in what was kept", t.step("ship-facts").commitCount, 4);
  },
});

scenario("s04-commit-after-review", "the architect commits in its final check, against its brief", {
  script: {
    "architect-double-check": (c) => {
      append(c.cwd, "a.txt", "tiny cleanup\n");
      commit(c.cwd, "tiny final cleanup");
      return defaults["architect-double-check"](c);
    },
  },
  answers: { "approve-ship": { choice: "cancel" } },
  check: (t, sc, run) => {
    const reviewed = t.step("review-head/1").headSha;
    const facts = t.step("ship-facts");
    t.equal("run status", run.status, "stopped");
    t.equal("HEAD moved past the reviewed commit", t.step("verify-ready").headSha !== reviewed, true);
    t.equal("one unreviewed commit", facts.unreviewedCount, 1);
    t.equal("it descends from the reviewed commit", facts.reviewedIsAncestor, true);
    t.includes("the commit is listed", facts.unreviewedCommits.join("|"), "tiny final cleanup");
    t.includes("the stat is read", facts.unreviewedStat, "1 file changed");
    t.starts("title names it", t.question("approve-ship").title, "NOT ready to ship (1 commit(s) not reviewed)");
    t.includes("body names it", t.question("approve-ship").data.body, "**Not reviewed**: 1 commit(s) after the reviewed one");
    t.includes("body says where the review stands", t.question("approve-ship").data.body, `**Review** of \`${reviewed}\`: approved.`);
    t.equal("nothing was pushed", sh(sc.world.project, "ls-remote", sc.world.origin).includes("t3/"), false);
  },
});

scenario("s05-head-moves-after-question", "someone commits in the worktree while the ship question is open, then the person says push", {
  answers: {
    "approve-ship": (question, sc) => {
      append(question.request.data.worktreePath, "b.txt", "late edit\n");
      sc.late = commit(question.request.data.worktreePath, "commit made while the question was open");
      return { choice: "push-branch" };
    },
    "change/1/approve-ship": { choice: "push-branch" },
  },
  check: (t, sc, run) => {
    const shown = t.step("verify-ready").headSha;
    t.equal("run status", run.status, "completed");
    t.equal("head-at-ship saw the late commit", t.step("head-at-ship").headSha, sc.late);
    t.includes("the architect is told what happened", t.call("change/1").prompt, "The person chose to push, but the worktree changed while the ship question was open, so nothing was pushed.");
    t.includes("with both commits", t.call("change/1").prompt, `HEAD moved from the commit they were shown, \`${shown}\`, to \`${sc.late}\`.`);
    t.includes("and what to do with it", t.call("change/1").prompt, "If the person asked you for this in this thread, finish it. If nobody asked for it, take it out again. (Change round 1 of at most 5.)");
    t.equal("the review read the late commit", t.step("change/1/review-head/1").headSha, sc.late);
    t.includes("its brief says what happened", t.call("change/1/review/1").prompt, "What happened:\nThe person chose to push");
    t.includes("the second question shows the round", t.question("change/1/approve-ship").data.body, "**Change round 1**. The commit made in the thread is what they asked for there.");
    t.includes("and where the request came from", t.question("change/1/approve-ship").data.body, "1. Asked for in the architect's thread while the ship question was open, not through the question. The architect's account: The commit made in the thread is what they asked for there.");
    t.equal("one ship turn, after the second answer", t.calls("ship").length, 1);
    t.includes("which pushes the late commit", t.call("ship").prompt, `git push origin ${sc.late}:refs/heads/`);
    t.equal("the remote branch is at the reviewed late commit", remoteHead(sc.world, run.result?.branch), sc.late);
    t.equal("result head", run.result?.headSha, sc.late);
  },
});

scenario("s06-target-conflict", "the target branch gains a conflicting commit before the ship question", {
  script: {
    "architect-double-check": (c) => {
      append(c.sc.world.project, "a.txt", "main went another way\n");
      commit(c.sc.world.project, "main edits a.txt");
      sh(c.sc.world.project, "push", "-q", "origin", "main");
      return defaults["architect-double-check"](c);
    },
  },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    const target = t.step("target-check");
    t.equal("run status", run.status, "completed");
    t.equal("target check ran", target.outcome, "done");
    t.equal("target is one commit ahead", target.value?.behind, 1);
    t.equal("the merge is not clean", target.value?.mergesCleanly, false);
    t.equal("the file in conflict is named", target.value?.conflicts.join(","), "a.txt");
    t.equal("target sha is the pushed commit", target.value?.targetSha, head(sc.world.project));
    t.starts("title names it", t.question("approve-ship").title, "NOT ready to ship (conflicts with origin/main)");
    t.includes("body names the file", t.question("approve-ship").data.body, "a trial merge conflicts in: `a.txt`");
    t.equal("the integration worktree is untouched", sh(t.integration(), "status", "--porcelain"), "");
    t.equal("the integration head did not move", head(t.integration()), t.step("verify-ready").headSha);
  },
});

scenario("s07-agent-pushes-something-else", "the ship agent commits and pushes the branch, not the approved commit", {
  script: {
    ship: (c) => {
      append(c.cwd, "a.txt", "one more thing\n");
      commit(c.cwd, "one more thing before the push");
      const branch = sh(c.cwd, "symbolic-ref", "--short", "HEAD");
      sh(c.cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      return { headSha: head(c.cwd), notes: "Pushed, with one small extra." };
    },
  },
  answers: { "approve-ship": { choice: "push-branch" } },
  check: (t, sc, run) => {
    const approved = t.step("verify-ready").headSha;
    t.equal("run status", run.status, "stopped");
    t.equal("the remote is not at the approved commit", t.step("verify-pushed").remoteSha !== approved, true);
    t.includes("the stop names both commits", run.detail ?? "", `not at the approved ${approved}`);
    t.includes("the stop carries the agent's notes", run.detail ?? "", "one small extra");
  },
});

scenario("s08-fix-round", "review blocks once on a dirty tree, the fixer commits, the second review approves", {
  script: {
    integrate: (c) => {
      const result = defaults.integrate(c);
      write(c.cwd, "stray.txt", "left behind\n");
      return result;
    },
    "review/1": () => ({ approved: false, summary: "The greeting is wrong.", issues: [blocking("Greets the wrong way.")] }),
    "fix/1": (c) => {
      fs.rmSync(path.join(c.cwd, "stray.txt"));
      return defaults.fix(c);
    },
  },
  answers: { "approve-ship": { choice: "push-branch" } },
  check: (t, sc, run) => {
    const first = t.step("review-head/1");
    const second = t.step("review-head/2");
    t.equal("run status", run.status, "completed");
    t.equal("first review saw a dirty tree", first.dirty, true);
    t.includes("its brief says so", t.call("review/1").prompt, "report them as a blocking issue");
    t.equal("second review saw a clean tree", second.dirty, false);
    t.equal("the reviewed commit moved with the fix", first.headSha !== second.headSha, true);
    t.includes("second brief names the new commit", t.call("review/2").prompt, `The commit under review is \`${second.headSha}\``);
    t.excludes("second brief has no dirty note", t.call("review/2").prompt, "report them as a blocking issue");
    t.equal("second review continues the reviewer thread", t.call("review/2").threadId, t.call("review/1").threadId);
    t.includes("final check is told the reviewed commit", t.call("architect-double-check").prompt, `The review covered commit \`${second.headSha}\``);
    t.starts("title", t.question("approve-ship").title, "Ready to ship");
    t.equal("action", run.result?.action, "pushed-branch");
    t.equal("PR URL is null without a PR", run.result?.prUrl, null);
    t.includes("ship brief says no PR", t.call("ship").prompt, "Do NOT open a pull request");
    t.equal("remote branch is at the approved commit", remoteHead(sc.world, run.result?.branch), second.headSha);
  },
});

scenario("s09-target-unreachable", "the remote cannot be reached when the target is checked", {
  script: {
    "architect-double-check": (c) => {
      sh(c.sc.world.project, "remote", "set-url", "origin", path.join(c.sc.world.home, "gone.git"));
      return defaults["architect-double-check"](c);
    },
  },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("the check failed as data", t.step("target-check").outcome, "failed");
    t.starts("the question is still asked, without a false alarm", t.question("approve-ship").title, "Ready to ship");
    t.includes("body says it could not be checked", t.question("approve-ship").data.body, "**Target**: could not be checked: git fetch --no-tags origin main failed");
    t.equal("data carries the reason", typeof t.question("approve-ship").data.target.failed, "string");
  },
});

scenario("s10-escalation-guided", "three failed reviews, then a guided fix that the reviewer approves", {
  script: {
    review: () => ({ approved: false, summary: "Still wrong.", issues: [blocking("Still greets the wrong way.")] }),
    "review/guided": () => ({ approved: true, summary: "Now right.", issues: [] }),
  },
  answers: {
    "review-unresolved": { choice: "fix-with-guidance", reason: "Use the formal greeting." },
    "approve-ship": { choice: "cancel" },
  },
  check: (t, sc, run) => {
    const heads = ["1", "2", "final", "guided"].map((label) => t.step(`review-head/${label}`).headSha);
    t.equal("run status", run.status, "stopped");
    t.equal("four reviews, each with its own commit read from git", new Set(heads).size, 4);
    t.includes("escalation body lists the issue with its suggested fix", t.question("review-unresolved").data.body, "1. `a.txt`: Still greets the wrong way.\n   Suggested fix: Say hello properly.");
    t.includes("escalation body names the reviewed commit", t.question("review-unresolved").data.body, `last reviewed at \`${heads[2]}\``);
    t.includes("guided review names its commit", t.call("review/guided").prompt, `The commit under review is \`${heads[3]}\``);
    t.starts("ship title", t.question("approve-ship").title, "Ready to ship");
    t.includes("ship body carries the escalation note", t.question("approve-ship").data.body, "User-guided fix applied");
    t.includes("ship body shows the guided review's commit", t.question("approve-ship").data.body, `**Review** of \`${heads[3]}\`: approved. User-guided fix applied`);
  },
});

scenario("s11-escalation-continue", "three failed reviews, and the developer goes on anyway", {
  script: {
    review: () => ({ approved: false, summary: "Still wrong.", issues: [blocking("Still greets the wrong way.")] }),
    "architect-double-check": (c) => ({ ...defaults["architect-double-check"](c), readyToShip: false, planCompliance: [{ criterion: "a.txt greets", status: "unmet", evidence: "greets the wrong way" }, { criterion: "b.txt greets", status: "met", evidence: "cat b.txt" }], residualRisks: ["The greeting is wrong."] }),
  },
  answers: {
    "review-unresolved": { choice: "continue-to-architect" },
    "approve-ship": { choice: "cancel" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.starts("title lists both problems", t.question("approve-ship").title, "NOT ready to ship (architect says not ready; review not approved, 1 blocking)");
    t.includes("body says the review is not approved", t.question("approve-ship").data.body, "NOT approved, 1 blocking issue(s) open. User approved continuing past unresolved review issues.");
    t.includes("body lists the open issue", t.question("approve-ship").data.body, "1. `a.txt`: Still greets the wrong way.");
    t.includes("body counts the criteria", t.question("approve-ship").data.body, "**Acceptance criteria**: 1 of 2 met.");
    t.includes("body names the unmet one", t.question("approve-ship").data.body, "- unmet: a.txt greets (greets the wrong way)");
    t.includes("body lists the risk", t.question("approve-ship").data.body, "**Residual risks**\n- The greeting is wrong.");
    t.equal("data carries the open issues", t.question("approve-ship").data.remainingBlocking.length, 1);
  },
});

scenario("s12-clarification-single-task", "the architect asks first, then plans one task that fast-forwards", {
  script: {
    "plan/1": (c) => ({ ...defaults.plan(c), status: "needs_clarification", tasks: [], questions: [
      { id: "q1", question: "Formal or casual greeting?", context: "Both are used in the repo.", suggestedDefault: "Casual." },
      { id: "q2", question: "Greet in both files?", context: "The work item names two.", suggestedDefault: "Yes." },
    ] }),
    "plan/2": (c) => ({ ...defaults.plan(c), tasks: [task("t1", "a.txt")] }),
  },
  answers: { "clarify-plan/1": { choice: "use-defaults" }, "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.includes("the question shows the first question", t.question("clarify-plan/1").data.body, "**1. Formal or casual greeting?**");
    t.includes("and the second with its default", t.question("clarify-plan/1").data.body, "**2. Greet in both files?**\n\nThe work item names two.\n\nSuggested default: Yes.");
    t.equal("one implementer ran", t.calls("implement").length, 1);
    t.equal("a fast-forwarded head counts as contained", t.step("verify-merged").missing.length, 0);
    t.equal("commit count from git", t.step("ship-facts").commitCount, 1);
  },
});

scenario("s13-local-base", "a local base branch with no remote in its name, which gained a commit", {
  payload: { baseRef: "main", startFromOrigin: false },
  script: {
    "architect-double-check": (c) => {
      write(c.sc.world.project, "c.txt", "gamma\n");
      commit(c.sc.world.project, "main adds c.txt");
      return defaults["architect-double-check"](c);
    },
  },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    const target = t.step("target-check");
    t.equal("run status", run.status, "completed");
    t.equal("target is the local branch, not fetched", `${target.value?.ref} ${target.value?.fetched}`, "main false");
    t.equal("one commit ahead, clean merge", `${target.value?.behind} ${target.value?.mergesCleanly}`, "1 true");
    t.starts("title", t.question("approve-ship").title, "Ready to ship");
    t.includes("body says it is local", t.question("approve-ship").data.body, "`main` (local, not fetched) is 1 commit(s) ahead of this branch. A trial merge is clean.");
  },
});

scenario("s14-remote-ref-as-target", "the target branch is given with the remote's name, as 'origin/main'", {
  payload: { baseRef: "origin/main", startFromOrigin: false, targetBranch: "origin/main" },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.includes("the plan question shows the target as it was given", t.question("approve-plan/1").data.body, "Base `origin/main`, target `origin/main`.");
    t.equal("the remote's name is taken off before the fetch", `${t.step("target-check").outcome} ${t.step("target-check").value?.ref}`, "done origin/main");
  },
});

scenario("s15-agent-does-not-push", "the ship agent reports success without pushing", {
  script: { ship: (c) => ({ headSha: head(c.cwd), prUrl: "https://example.invalid/pr/2", notes: "All done." }) },
  answers: { "approve-ship": { choice: "push-and-open-pr" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.equal("the remote branch is absent", t.step("verify-pushed").remoteSha, "");
    t.includes("the stop says so, with the PR", run.detail ?? "", "is at (no such branch), not at the approved");
    t.includes("and names the PR the agent reported", run.detail ?? "", "PR: https://example.invalid/pr/2.");
  },
});

scenario("s17-remote-check-fails", "the push works, then the remote cannot be read back", {
  pauses: true,
  script: {
    ship: (c) => {
      const result = defaults.ship(c);
      sh(c.sc.world.project, "remote", "set-url", "origin", path.join(c.sc.world.home, "gone.git"));
      return result;
    },
  },
  answers: { "approve-ship": { choice: "push-branch" } },
  check: (t, sc, run, detail) => {
    t.equal("the run paused instead of reporting success", detail.pausedAs, "paused");
    t.includes("the pause names the failed read", detail.pausedDetail ?? "", "verify-pushed: git ls-remote origin refs/heads/");
    t.equal("the read was tried four times", t.stepRecord("verify-pushed").attempts, 4);
    t.equal("the push itself had worked", remoteHead(sc.world, t.step("verify-ready").branch), t.step("verify-ready").headSha);
  },
});

scenario("s18-wrong-worktree-path", "an implementer reports a worktree path that does not exist", {
  pauses: true,
  script: {
    implement: (c) => {
      const impl = defaults.implement(c);
      return impl.taskId === "t2" ? { ...impl, worktreePath: path.join(c.sc.world.home, "wt", "nowhere") } : impl;
    },
    "integrate-again": (c) => ({ worktreePath: c.cwd, mergedBranches: [], conflictNotes: [], summary: "The path does not exist; the branch was already merged." }),
  },
  answers: {},
  check: (t, sc, run, detail) => {
    const missing = t.step("verify-merged").missing;
    t.equal("only the task with the bad path is reported", missing.map((m) => m.taskId).join(","), "t2");
    t.includes("as unreadable, not as a crash", missing[0]?.problem ?? "", "it could not be read: git rev-parse --show-toplevel failed");
    t.includes("the architect is told", t.call("integrate-again").prompt, "it could not be read");
    t.equal("the run then pauses for a person", detail.pausedAs, "paused");
    t.includes("with the reason", detail.pausedDetail ?? "", "Task t2");
  },
});

// ---------------------------------------------------------------- version 3: the plan question

const lateCommit = (question, text, message) => {
  append(question.request.data.worktreePath, "b.txt", text);
  return commit(question.request.data.worktreePath, message);
};
const shipChoices = (question) => question.choices?.join(",");
const needsNote = (question, value) =>
  question.choiceDetails?.find((detail) => detail.value === value)?.requireReason === true;
const asked = (sc, prefix) => sc.questions.filter((question) => question.name.startsWith(prefix)).map((question) => question.name).join(",");

scenario("s19-plan-stop", "by default the plan goes to a person before any implementer starts", {
  answers: {
    "approve-plan/1": (question, sc) => {
      sc.implementersAtPlanAnswer = sc.calls.filter((call) => call.step === "implement").length;
      return { choice: "go" };
    },
    "approve-ship": { choice: "keep-local" },
  },
  check: (t, sc, run) => {
    const question = t.question("approve-plan/1");
    t.equal("run status", run.status, "completed");
    t.equal("no implementer had started when the plan was put", sc.implementersAtPlanAnswer, 0);
    t.equal("both ran after the go", t.calls("implement").length, 2);
    t.equal("title", question.title, 'Plan ready: "Greeting" (2 tasks)');
    t.equal("choices", shipChoices(question), "go,change,cancel");
    t.equal("a change needs a note", needsNote(question, "change"), true);
    t.equal("a go does not", needsNote(question, "go"), false);
    t.equal("the question is of the plan kind", question.kind, "plan");
    t.includes("body has the summary", question.data.body, "Add a greeting in two files.");
    t.includes("body lists task 1 with what it owns", question.data.body, "**Task 1 of 2: Task t1** (`t1`)\n\nOwns: `a.txt`\n\nAppend a greeting to a.txt.\n\nVerification: cat a.txt");
    t.includes("and task 2", question.data.body, "**Task 2 of 2: Task t2** (`t2`)\n\nOwns: `b.txt`");
    t.includes("body lists the criteria", question.data.body, "**Acceptance criteria**\n- a.txt greets\n- b.txt greets");
    t.includes("body says where", question.data.body, "Base `origin/main`, target `main`. Architect worktree: `");
    t.includes("body points at the thread", question.data.body, "**Talk first?** Open the architect's thread from this run");
    t.excludes("no answers yet", question.data.body, "Answers and changes so far");
    t.equal("data carries the tasks", question.data.tasks?.length, 2);
    t.equal("one plan turn", sc.calls.filter((call) => call.step.startsWith("plan/")).length, 1);
    t.includes("plan brief says a person may write", t.call("plan/1").prompt, "they may write to you in this thread");
    t.includes("and that it must not start the work", t.call("plan/1").prompt, "do not edit files and do not start the work");
    t.includes("final check brief says a person may write", t.call("architect-double-check").prompt, "They may write to you in this thread meanwhile.");
    t.includes("and that it never pushes there", t.call("architect-double-check").prompt, "Never push or open a PR from that conversation");
    t.equal("result has no change requests", run.result?.changeRequests?.length, 0);
  },
});

scenario("s20-plan-change", "the person asks for a change to the plan, then approves the revised one", {
  payload: { branch: "greeting" },
  script: {
    "plan/2": (c) => ({ ...defaults.plan(c), title: "Formal greeting", summary: "Add a formal greeting in one file.", tasks: [task("t1", "a.txt")], acceptanceCriteria: ["a.txt greets formally"] }),
  },
  answers: {
    "approve-plan/1": { choice: "change", reason: "One file is enough, and make it formal." },
    "approve-plan/2": (question, sc) => {
      sc.implementersAtPlanAnswer = sc.calls.filter((call) => call.step === "implement").length;
      return { choice: "go" };
    },
    "approve-ship": { choice: "keep-local" },
  },
  check: (t, sc, run) => {
    const second = t.question("approve-plan/2");
    t.equal("run status", run.status, "completed");
    t.equal("questions in order", asked(sc, ""), "approve-plan/1,approve-plan/2,approve-ship");
    t.equal("the revision continues the architect thread", t.call("plan/2").threadId, t.call("plan/1").threadId);
    t.includes("its brief carries the note", t.call("plan/2").prompt, "(plan change 1 of at most 5):\nOne file is enough, and make it formal.");
    t.includes("counts the conversation as part of it", t.call("plan/2").prompt, "What you agreed with them there is part of this request.");
    t.includes("and asks for the whole plan", t.call("plan/2").prompt, "Return the whole plan again, not only what changed: `status: \"ready\"`");
    t.includes("with room for a question", t.call("plan/2").prompt, "unless a critical blocker still requires clarification");
    t.equal("second question title", second.title, 'Revised plan 1: "Formal greeting" (1 task)');
    t.equal("it still offers a change", shipChoices(second), "go,change,cancel");
    t.includes("it shows the note", second.data.body, "**Answers and changes so far**\n1. Change to the plan the person asked for: One file is enough, and make it formal.");
    t.includes("and the branch asked for", second.data.body, "Base `origin/main`, target `main`, branch `greeting`.");
    t.includes("it shows the revised task", second.data.body, "**Task 1 of 1: Task t1** (`t1`)");
    t.equal("no implementer started before the second go", sc.implementersAtPlanAnswer, 0);
    t.equal("one implementer ran, on the revised plan", t.calls("implement").length, 1);
    t.includes("the implementer reads the change", t.call("implement").prompt, "1. Change to the plan the person asked for: One file is enough, and make it formal.");
    t.includes("so does the reviewer", t.call("review/1").prompt, "1. Change to the plan the person asked for: One file is enough, and make it formal.");
    t.includes("the reviewer reads the revised criteria", t.call("review/1").prompt, "- a.txt greets formally");
    t.equal("the run is titled after the revised plan", run.title, "Develop: Formal greeting");
  },
});

scenario("s21-plan-cancel", "the person stops the run at the plan", {
  answers: { "approve-plan/1": { choice: "cancel" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.includes("the stop says why and where", run.detail ?? "", "plan not approved: cancelled or timed out (architect worktree: ");
    t.equal("no implementer ran", t.calls("implement").length, 0);
    t.equal("nothing was pinned for a fan-out", t.hasStep("verify-architect-worktree"), false);
  },
});

scenario("s22-handed-off", "approvePlan false: the implementers start without a plan question", {
  payload: { approvePlan: false },
  answers: { "approve-plan/1": undefined, "approve-ship": { choice: "push-branch" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("only the ship question was asked", asked(sc, ""), "approve-ship");
    t.equal("no plan question step", t.hasStep("approve-plan/1"), false);
    t.equal("both implementers ran", t.calls("implement").length, 2);
    t.equal("action", run.result?.action, "pushed-branch");
    t.equal("the ship question still offers a change", shipChoices(t.question("approve-ship")), "push-and-open-pr,push-branch,request-changes,keep-local,cancel");
  },
});

scenario("s23-plan-change-limit", "after five plan changes the question offers no sixth", {
  answers: {
    ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`approve-plan/${n}`, { choice: "change", reason: `Change ${n}.` }])),
    "approve-plan/6": { choice: "go" },
    "approve-ship": { choice: "cancel" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.equal("six plan turns", sc.calls.filter((call) => call.step.startsWith("plan/")).map((call) => call.step).join(","), "plan/1,plan/2,plan/3,plan/4,plan/5,plan/6");
    t.equal("the fifth question still offers a change", shipChoices(t.question("approve-plan/5")), "go,change,cancel");
    t.equal("the sixth does not", shipChoices(t.question("approve-plan/6")), "go,cancel");
    t.includes("and says so", t.question("approve-plan/6").data.body, "No more plan changes: the limit of 5 is reached.");
    t.excludes("and no longer points at a change", t.question("approve-plan/6").data.body, "Talk first?");
    t.equal("sixth title", t.question("approve-plan/6").title, 'Revised plan 5: "Greeting" (2 tasks)');
    t.includes("the fifth note reached the architect", t.call("plan/6").prompt, "(plan change 5 of at most 5):\nChange 5.");
    t.equal("the implementers ran after the sixth answer", t.calls("implement").length, 2);
  },
});

scenario("s24-plan-change-raises-a-question", "a requested plan change makes the architect ask something before it revises", {
  script: {
    "plan/2": (c) => ({ ...defaults.plan(c), status: "needs_clarification", tasks: [], questions: [{ id: "q1", question: "Which language?", context: "You asked for another language.", suggestedDefault: "German." }] }),
    "plan/3": (c) => ({ ...defaults.plan(c), title: "Greeting in German" }),
  },
  answers: {
    "approve-plan/1": { choice: "change", reason: "Greet in another language." },
    "clarify-plan/1": { choice: "answer", reason: "German." },
    "approve-plan/2": { choice: "go" },
    "approve-ship": { choice: "cancel" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.equal("questions in order", asked(sc, ""), "approve-plan/1,clarify-plan/1,approve-plan/2,approve-ship");
    t.includes("the architect's question is shown", t.question("clarify-plan/1").data.body, "**1. Which language?**");
    t.includes("the answer goes back", t.call("plan/3").prompt, "User response to your planning questions (round 1):\nGerman.");
    t.includes("with the usual instruction", t.call("plan/3").prompt, "Update the plan. Return `status: \"ready\"` unless a critical blocker still requires clarification.");
    t.equal("the revised plan is put again", t.question("approve-plan/2").title, 'Revised plan 1: "Greeting in German" (2 tasks)');
    t.includes("with both the change and the answer", t.question("approve-plan/2").data.body, "**Answers and changes so far**\n1. Change to the plan the person asked for: Greet in another language.\n2. German.");
    t.equal("the implementers ran once the plan stood", t.calls("implement").length, 2);
  },
});

scenario("s37-clarification-limit", "the architect still has questions after three rounds of answers", {
  script: {
    plan: (c) => ({ ...defaults.plan(c), status: "needs_clarification", tasks: [], questions: [{ id: "q1", question: "And another thing?", context: "Still unclear.", suggestedDefault: "No." }] }),
  },
  answers: {
    "clarify-plan/1": { choice: "use-defaults" },
    "clarify-plan/2": { choice: "answer", reason: "No." },
    "clarify-plan/3": { choice: "use-defaults" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.equal("three questions, no plan question", asked(sc, ""), "clarify-plan/1,clarify-plan/2,clarify-plan/3");
    t.equal("four plan turns", sc.calls.filter((call) => call.step.startsWith("plan/")).length, 4);
    t.includes("the second turn may still ask", t.call("plan/2").prompt, "Update the plan. Return `status: \"ready\"` unless a critical blocker still requires clarification.");
    t.includes("defaults are passed on in words", t.call("plan/2").prompt, "User response to your planning questions (round 1):\nProceed using your suggested defaults for every open question.");
    t.includes("the last turn must finalize", t.call("plan/4").prompt, "This is the final planning pass. You MUST return `status: \"ready\"`");
    t.includes("the stop says the plan is not actionable", run.detail ?? "", "architect did not produce an actionable plan (status=needs_clarification, tasks=0)");
    t.includes("and names the open question", run.detail ?? "", "Open questions: And another thing?");
    t.equal("no implementer ran", t.calls("implement").length, 0);
  },
});

// ---------------------------------------------------------------- version 3: changes at the ship question

scenario("s25-request-changes", "at the ship question the person asks for a change; it is made, reviewed and checked, then pushed", {
  answers: {
    "approve-ship": { choice: "request-changes", reason: "Also greet in b.txt a second time." },
    "change/1/approve-ship": { choice: "push-branch" },
  },
  check: (t, sc, run) => {
    const first = t.step("verify-ready").headSha;
    const second = t.step("change/1/verify-ready").headSha;
    const again = t.question("change/1/approve-ship");
    t.equal("run status", run.status, "completed");
    t.equal("the first question offers the change", shipChoices(t.question("approve-ship")), "push-and-open-pr,push-branch,request-changes,keep-local,cancel");
    t.equal("which needs a note", needsNote(t.question("approve-ship"), "request-changes"), true);
    t.includes("its body points at the thread", t.question("approve-ship").data.body, "**Questions or changes?** Open the architect's thread from this run");
    t.excludes("and shows no change round yet", t.question("approve-ship").data.body, "**Change round");
    t.equal("nothing was read for a push on the first answer", t.hasStep("head-at-ship"), false);
    t.equal("the change turn continues the architect thread", t.call("change/1").threadId, t.call("plan/1").threadId);
    t.includes("its brief carries the note", t.call("change/1").prompt, "(change round 1 of at most 5):\nAlso greet in b.txt a second time.");
    t.includes("and the commit the person saw", t.call("change/1").prompt, `The person was last shown commit \`${first}\``);
    t.includes("and counts the conversation as part of it", t.call("change/1").prompt, "What you agreed with them there is part of the request.");
    t.includes("and forbids rewriting history", t.call("change/1").prompt, "do not amend, rebase or reset commits that are already there");
    t.includes("and forbids pushing", t.call("change/1").prompt, "Do NOT push or open a PR.");
    t.includes("and wants an answer in the result, not a question", t.call("change/1").prompt, "Do not end this turn with a question to the person");
    t.equal("the merge check ran again and found nothing missing", t.step("change/1/verify-merged").missing?.length, 0);
    t.equal("the head moved", first !== second && second !== undefined, true);
    t.equal("the head after the change is what was reviewed", t.step("change/1/review-head/1").headSha, second);
    t.equal("the review ran in the reviewer's own thread", t.call("change/1/review/1").threadId, t.call("review/1").threadId);
    t.includes("its brief names the new commit", t.call("change/1/review/1").prompt, `The commit under review is \`${second}\``);
    t.includes("and the commit it last read", t.call("change/1/review/1").prompt, `You last reviewed commit \`${first}\`. Check \`git status\` first, read \`git diff ${first} HEAD\``);
    t.includes("and what was asked", t.call("change/1/review/1").prompt, "What the person asked for:\nAlso greet in b.txt a second time.");
    t.includes("and the architect's account as a claim", t.call("change/1/review/1").prompt, "The architect's account of the change (a claim to check, not a fact):\nChanged b.txt as asked.");
    t.equal("the final check ran again in the architect thread", t.call("change/1/architect-double-check").threadId, t.call("plan/1").threadId);
    t.includes("it is told of the request", t.call("change/1/architect-double-check").prompt, "Changes the person asked for after seeing the result (where they differ from the plan, they win):\n1. Also greet in b.txt a second time.");
    t.includes("and which commit the review covered", t.call("change/1/architect-double-check").prompt, `The review covered commit \`${second}\``);
    t.includes("and reads the criteria with the request", t.call("change/1/architect-double-check").prompt, "verify every acceptance criterion from your plan, read together with the changes the person asked for.");
    t.starts("second question title", again.title, 'Ready to ship, change round 1: "Greeting" (');
    t.includes("its body shows the round and the request", again.data.body, "**Change round 1**. Changed b.txt as asked.\nVerification: cat b.txt\n\nAsked for so far:\n1. Also greet in b.txt a second time.");
    t.includes("and the review of the new commit", again.data.body, `**Review** of \`${second}\`: approved.`);
    t.includes("and the new commit with its count", again.data.body, `**Commit** \`${second}\` on \``);
    t.equal("commit count from git", t.step("change/1/ship-facts").commitCount, 5);
    t.equal("nothing unreviewed", t.step("change/1/ship-facts").unreviewedCount, 0);
    t.equal("the target was checked again", t.step("change/1/target-check").outcome, "done");
    t.equal("data carries the round", again.data.changeRound, 1);
    t.equal("the worktree was read before the push", t.step("change/1/head-at-ship").headSha, second);
    t.equal("one ship turn", t.calls("ship").length, 1);
    t.includes("which pushes the second commit", t.call("ship").prompt, `git push origin ${second}:refs/heads/`);
    t.equal("the remote branch is at the second commit", remoteHead(sc.world, run.result?.branch), second);
    t.equal("result head", run.result?.headSha, second);
    t.equal("result lists the request", run.result?.changeRequests?.join("|"), "Also greet in b.txt a second time.");
    t.equal("the change is in the pushed tree", sh(sc.world.project, "show", `${second}:b.txt`).includes("changed as asked"), true);
  },
});

scenario("s26-change-needs-a-fix", "the reviewer blocks the change once; the fixer repairs it inside the change round", {
  script: {
    "change/1/review/1": () => ({ approved: false, summary: "The change greets wrongly.", issues: [blocking("The second greeting is wrong.")] }),
  },
  answers: {
    "approve-ship": { choice: "request-changes", reason: "Greet twice." },
    "change/1/approve-ship": { choice: "keep-local" },
  },
  check: (t, sc, run) => {
    const afterChange = t.step("change/1/review-head/1").headSha;
    const afterFix = t.step("change/1/review-head/2").headSha;
    t.equal("run status", run.status, "completed");
    t.equal("one fix ran in the change round", t.calls("change/1/fix/1").length, 1);
    t.equal("none ran before it", t.calls("fix/1").length, 0);
    t.includes("the fixer, new to the run, gets the context", t.call("change/1/fix/1").prompt, "You are fixing review issues on the combined integration worktree");
    t.includes("with the person's request in it", t.call("change/1/fix/1").prompt, "Changes the person asked for after seeing the result (where they differ from the plan, they win):\n1. Greet twice.");
    t.includes("and the issue", t.call("change/1/fix/1").prompt, "The second greeting is wrong.");
    t.equal("the second review read the fix", afterFix !== afterChange && afterFix !== undefined, true);
    t.includes("its brief names that commit", t.call("change/1/review/2").prompt, `The commit under review is \`${afterFix}\``);
    t.includes("and is the re-review brief", t.call("change/1/review/2").prompt, "after fix round 1");
    t.includes("final check knows the reviewed commit", t.call("change/1/architect-double-check").prompt, `The review covered commit \`${afterFix}\``);
    t.starts("second question title", t.question("change/1/approve-ship").title, "Ready to ship, change round 1");
    t.equal("what is kept is the fixed commit", run.result?.headSha, afterFix);
    t.equal("action", run.result?.action, "kept-local");
    t.equal("commit count: four, the change, the fix", t.step("change/1/ship-facts").commitCount, 6);
  },
});

scenario("s28-dirty-after-question", "uncommitted work appears while the question is open, then the person says push", {
  answers: {
    "approve-ship": (question) => {
      write(question.request.data.worktreePath, "note.txt", "half done\n");
      return { choice: "push-and-open-pr" };
    },
    "change/1/approve-ship": { choice: "push-and-open-pr" },
  },
  check: (t, sc, run) => {
    const shown = t.step("verify-ready").headSha;
    const settled = t.step("change/1/verify-ready").headSha;
    t.equal("run status", run.status, "completed");
    t.equal("the head had not moved", t.step("head-at-ship").headSha, shown);
    t.equal("but the tree was dirty", t.step("head-at-ship").dirty, true);
    t.includes("the architect is told", t.call("change/1").prompt, "`git status` shows uncommitted changes that were not there when they were asked.");
    t.excludes("without a moved head", t.call("change/1").prompt, "HEAD moved from");
    t.equal("it committed what was left", settled !== shown, true);
    t.equal("the tree is clean at the second question", t.step("change/1/verify-ready").dirty, false);
    t.equal("the review read that commit", t.step("change/1/review-head/1").headSha, settled);
    t.equal("one ship turn, after the second answer", t.calls("ship").length, 1);
    t.equal("action", run.result?.action, "pushed-and-pr-opened");
    t.equal("the remote branch is at the settled commit", remoteHead(sc.world, run.result?.branch), settled);
    t.equal("the file is in what was pushed", sh(sc.world.project, "show", `${settled}:note.txt`), "half done");
  },
});

scenario("s29-as-discussed", "the architect commits in its thread while the question is open; the person answers request-changes", {
  script: {
    change: () => ({ commits: [], summary: "The change we agreed is already committed.", verificationRun: "cat b.txt" }),
  },
  answers: {
    "approve-ship": (question, sc) => {
      sc.agreed = lateCommit(question, "agreed in the thread\n", "agreed in the thread");
      return { choice: "request-changes", reason: "As discussed." };
    },
    "change/1/approve-ship": { choice: "push-branch" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.includes("the change brief carries the note", t.call("change/1").prompt, "As discussed.");
    t.includes("and says the work may be there already", t.call("change/1").prompt, "the worktree may already hold part of this work");
    t.equal("the change turn added nothing", t.step("change/1/head").headSha, sc.agreed);
    t.equal("the review read the commit made in the thread", t.step("change/1/review-head/1").headSha, sc.agreed);
    t.includes("with the commit it had seen before", t.call("change/1/review/1").prompt, `You last reviewed commit \`${t.step("verify-ready").headSha}\``);
    t.equal("the final check ran again", t.calls("change/1/architect-double-check").length, 1);
    t.equal("what is pushed is that commit", remoteHead(sc.world, run.result?.branch), sc.agreed);
    t.equal("result lists the request", run.result?.changeRequests?.join("|"), "As discussed.");
  },
});

scenario("s30-nothing-to-change", "the architect answers a change request with a reason and no commit", {
  script: {
    change: () => ({ commits: [], summary: "No change: b.txt already greets, and a second greeting would break its format.", verificationRun: "none needed" }),
  },
  answers: {
    "approve-ship": { choice: "request-changes", reason: "Greet twice in b.txt." },
    "change/1/approve-ship": { choice: "keep-local" },
  },
  check: (t, sc, run) => {
    const first = t.step("verify-ready").headSha;
    const again = t.question("change/1/approve-ship");
    t.equal("run status", run.status, "completed");
    t.equal("the head did not move", t.step("change/1/head").headSha, first);
    t.equal("no review ran again", sc.calls.filter((call) => call.step.startsWith("change/1/review")).length, 0);
    t.equal("no final check ran again", t.calls("change/1/architect-double-check").length, 0);
    t.equal("no review head was read", t.hasStep("change/1/review-head/1"), false);
    t.equal("the worktree, the facts and the target were read again", ["verify-merged", "head", "verify-ready", "ship-facts", "target-check"].every((name) => t.hasStep(`change/1/${name}`)), true);
    t.starts("second question title", again.title, "Ready to ship, change round 1");
    t.includes("its body gives the architect's reason", again.data.body, "**Change round 1**: nothing was changed, so the earlier review and final check stand. No change: b.txt already greets");
    t.includes("and still shows the standing review", again.data.body, `**Review** of \`${first}\`: approved.`);
    t.includes("and the standing final check", again.data.body, "**Architect**: ready to ship. Both criteria are met.");
    t.equal("what is kept is the first commit", run.result?.headSha, first);
    t.equal("result lists the request all the same", run.result?.changeRequests?.join("|"), "Greet twice in b.txt.");
  },
});

const fiveRounds = {
  "approve-ship": { choice: "request-changes", reason: "Change 1." },
  ...Object.fromEntries([1, 2, 3, 4].map((n) => [`change/${n}/approve-ship`, { choice: "request-changes", reason: `Change ${n + 1}.` }])),
};

scenario("s31-change-limit", "after five change rounds the ship question offers no sixth", {
  answers: { ...fiveRounds, "change/5/approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    const last = t.question("change/5/approve-ship");
    t.equal("run status", run.status, "completed");
    t.equal("five change turns", sc.calls.filter((call) => /^change\/\d+$/.test(call.step)).length, 5);
    t.equal("five reviews after them, one thread", new Set(sc.calls.filter((call) => /^change\/\d+\/review\/1$/.test(call.step)).map((call) => call.threadId)).size, 1);
    t.equal("the fourth round still offers a change", shipChoices(t.question("change/4/approve-ship")), "push-and-open-pr,push-branch,request-changes,keep-local,cancel");
    t.equal("the fifth does not", shipChoices(last), "push-and-open-pr,push-branch,keep-local,cancel");
    t.includes("and says so", last.data.body, "No more change rounds: the limit of 5 is reached. Further changes are made by hand in the worktree.");
    t.excludes("and no longer points at a change", last.data.body, "Questions or changes?");
    t.includes("its body lists all five requests", last.data.body, "Asked for so far:\n1. Change 1.\n2. Change 2.\n3. Change 3.\n4. Change 4.\n5. Change 5.");
    t.includes("the fifth brief counts itself", t.call("change/5").prompt, "(change round 5 of at most 5):\nChange 5.");
    t.includes("the fifth review names the fourth reviewed commit", t.call("change/5/review/1").prompt, `You last reviewed commit \`${t.step("change/4/review-head/1").headSha}\``);
    t.includes("the fourth final check may still change things in a conversation", t.call("change/4/architect-double-check").prompt, "If they ask for a change you may make and commit it here");
    t.includes("the fifth may not: no round is left", t.call("change/5/architect-double-check").prompt, "but change nothing: no change round is left");
    t.excludes("and does not point at request-changes", t.call("change/5/architect-double-check").prompt, "request-changes");
    t.includes("from the second round on, the reviewer gets the earlier requests too", t.call("change/2/review/1").prompt, "Changes the person asked for after seeing the result (where they differ from the plan, they win):\n1. Change 1.\n2. Change 2.");
    t.excludes("in the first round the one request is not repeated", t.call("change/1/review/1").prompt, "Changes the person asked for after seeing the result");
    t.equal("result lists five requests", run.result?.changeRequests?.length, 5);
    t.equal("commit count: four and five changes", t.step("change/5/ship-facts").commitCount, 9);
    t.equal("what is kept is the fifth commit", run.result?.headSha, t.step("change/5/verify-ready").headSha);
  },
});

scenario("s32-moved-at-the-limit", "at the limit, a commit made while the question is open stops the run without a push", {
  answers: {
    ...fiveRounds,
    "change/5/approve-ship": (question) => {
      lateCommit(question, "one more\n", "one more, after the limit");
      return { choice: "push-branch" };
    },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.includes("the stop says nothing was pushed", run.detail ?? "", "nothing was pushed");
    t.includes("and why no round follows", run.detail ?? "", "with the limit of 5 change rounds reached");
    t.equal("no sixth change turn", t.calls("change/6").length, 0);
    t.equal("no ship turn", t.calls("ship").length, 0);
    t.equal("the remote has no such branch", remoteHead(sc.world, t.step("verify-ready").branch), "");
  },
});

scenario("s33-change-drops-work", "the change turn resets the branch and loses an implementer's commit", {
  pauses: true,
  script: {
    change: (c) => {
      const first = [...c.sc.impls].sort((a, b) => a.taskId.localeCompare(b.taskId))[0];
      sh(c.cwd, "reset", "-q", "--hard", first.commits[0]);
      return { commits: [], summary: "Dropped task t2 as asked.", verificationRun: "cat a.txt" };
    },
  },
  answers: { "approve-ship": { choice: "request-changes", reason: "Drop the greeting in b.txt." } },
  check: (t, sc, run, detail) => {
    t.equal("the run paused", detail.pausedAs, "paused");
    t.includes("the pause names the step and the round", detail.pausedDetail ?? "", "change/1/verify-merged: The integration at ");
    t.includes("and what is missing", detail.pausedDetail ?? "", "misses implementer work after change round 1. Fix it there, then resume the run.");
    t.includes("and the task", detail.pausedDetail ?? "", "Task t2");
    t.equal("no review ran on the rewritten branch", t.calls("change/1/review/1").length, 0);
    t.equal("no second ship question", asked(sc, "change/"), "");
  },
});

scenario("s34-branch-switched", "the worktree is on another branch when the person says push", {
  answers: {
    "approve-ship": (question) => {
      sh(question.request.data.worktreePath, "switch", "-q", "-c", "elsewhere");
      return { choice: "push-branch" };
    },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.includes("the stop says nothing was pushed", run.detail ?? "", "nothing was pushed");
    t.includes("and names the branch", run.detail ?? "", "the worktree is now on elsewhere at ");
    t.equal("no change turn", t.calls("change/1").length, 0);
    t.equal("no ship turn", t.calls("ship").length, 0);
  },
});

scenario("s35-review-the-late-commit", "the final check committed after the review; the person has that commit reviewed instead of cancelling", {
  script: {
    "architect-double-check": (c) => {
      if (c.step === "architect-double-check") {
        append(c.cwd, "a.txt", "tiny cleanup\n");
        commit(c.cwd, "tiny final cleanup");
      }
      return defaults["architect-double-check"](c);
    },
    change: () => ({ commits: [], summary: "Nothing to add: the cleanup commit is already there.", verificationRun: "cat a.txt" }),
  },
  answers: {
    "approve-ship": { choice: "request-changes", reason: "Have the cleanup commit reviewed." },
    "change/1/approve-ship": { choice: "push-branch" },
  },
  check: (t, sc, run) => {
    const reviewedFirst = t.step("review-head/1").headSha;
    const cleanup = t.step("verify-ready").headSha;
    t.equal("run status", run.status, "completed");
    t.starts("first title names the unreviewed commit", t.question("approve-ship").title, "NOT ready to ship (1 commit(s) not reviewed)");
    t.equal("the change turn added nothing", t.step("change/1/head").headSha, cleanup);
    t.equal("the review ran all the same, on the cleanup commit", t.step("change/1/review-head/1").headSha, cleanup);
    t.includes("told what it had read before", t.call("change/1/review/1").prompt, `You last reviewed commit \`${reviewedFirst}\``);
    t.equal("nothing is unreviewed now", t.step("change/1/ship-facts").unreviewedCount, 0);
    t.starts("second title", t.question("change/1/approve-ship").title, "Ready to ship, change round 1");
    t.equal("the cleanup commit is what is pushed", remoteHead(sc.world, run.result?.branch), cleanup);
  },
});

scenario("s36-change-round-escalates", "the review of a change fails three times; a guided fix settles it inside the round", {
  script: {
    "change/1/review/1": () => ({ approved: false, summary: "Wrong.", issues: [blocking("The change greets wrongly.")] }),
    "change/1/review/2": () => ({ approved: false, summary: "Still wrong.", issues: [blocking("The change greets wrongly.")] }),
    "change/1/review/final": () => ({ approved: false, summary: "Still wrong.", issues: [blocking("The change greets wrongly.")] }),
  },
  answers: {
    "approve-ship": { choice: "request-changes", reason: "Greet twice." },
    "change/1/review-unresolved": { choice: "fix-with-guidance", reason: "Use the formal greeting." },
    "change/1/approve-ship": { choice: "cancel" },
  },
  check: (t, sc, run) => {
    const heads = ["1", "2", "final", "guided"].map((label) => t.step(`change/1/review-head/${label}`).headSha);
    t.equal("run status", run.status, "stopped");
    t.equal("questions in order", asked(sc, ""), "approve-plan/1,approve-ship,change/1/review-unresolved,change/1/approve-ship");
    t.equal("four reviews in the round, each on its own commit", new Set(heads).size, 4);
    t.equal("two fix rounds and a guided one", ["1", "2", "guided"].every((label) => t.calls(`change/1/fix/${label}`).length === 1), true);
    t.equal("the fixes share one thread", new Set(["1", "2", "guided"].map((label) => t.call(`change/1/fix/${label}`).threadId)).size, 1);
    t.includes("the escalation names the reviewed commit", t.question("change/1/review-unresolved").data.body, `last reviewed at \`${heads[2]}\``);
    t.includes("the guided review names its commit", t.call("change/1/review/guided").prompt, `The commit under review is \`${heads[3]}\``);
    t.starts("ship title", t.question("change/1/approve-ship").title, "Ready to ship, change round 1");
    t.includes("ship body shows the guided review", t.question("change/1/approve-ship").data.body, `**Review** of \`${heads[3]}\`: approved. User-guided fix applied`);
    t.equal("the first pass had no escalation", t.hasStep("review-unresolved"), false);
  },
});

scenario("s38-second-fix-in-a-change-round", "the fixer worked in the first pass and is needed again after a change", {
  script: {
    "review/1": () => ({ approved: false, summary: "The greeting is wrong.", issues: [blocking("Greets the wrong way.")] }),
    "change/1/review/1": () => ({ approved: false, summary: "The change greets wrongly.", issues: [blocking("The second greeting is wrong.")] }),
  },
  answers: {
    "approve-ship": { choice: "request-changes", reason: "Greet twice." },
    "change/1/approve-ship": { choice: "keep-local" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("one fix in each pass", `${t.calls("fix/1").length} ${t.calls("change/1/fix/1").length}`, "1 1");
    t.equal("the second continues the fixer's thread", t.call("change/1/fix/1").threadId, t.call("fix/1").threadId);
    t.excludes("so it is not introduced again", t.call("change/1/fix/1").prompt, "You are fixing review issues on the combined integration worktree");
    t.includes("but it learns what the person asked for since", t.call("change/1/fix/1").prompt, "Changes the person asked for after seeing the result (where they differ from the plan, they win):\n1. Greet twice.");
    t.excludes("the first pass's fix had no such list", t.call("fix/1").prompt, "Changes the person asked for after seeing the result");
    t.equal("the reviewer's four turns share one thread", new Set(["review/1", "review/2", "change/1/review/1", "change/1/review/2"].map((step) => t.call(step).threadId)).size, 1);
    t.starts("second question title", t.question("change/1/approve-ship").title, "Ready to ship, change round 1");
  },
});

scenario("s39-go-with-a-note", "the person approves the plan and adds a note", {
  answers: {
    "approve-plan/1": { choice: "go", reason: "Keep the greeting short." },
    "approve-ship": { choice: "cancel" },
  },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "stopped");
    t.equal("no second plan turn", sc.calls.filter((call) => call.step.startsWith("plan/")).length, 1);
    t.includes("the go says what a note does", t.question("approve-plan/1").choiceDetails?.find((detail) => detail.value === "go")?.description ?? "", "A note is passed on to them as it is.");
    t.equal("both implementers get the note", t.calls("implement").filter((call) => call.prompt.includes("1. Note the person gave when approving the plan: Keep the greeting short.")).length, 2);
    t.includes("the architect gets it at integration", t.call("integrate").prompt, "The person approved the plan with this note, which the implementers were given as well:\nKeep the greeting short.");
    t.includes("the reviewer gets it", t.call("review/1").prompt, "1. Note the person gave when approving the plan: Keep the greeting short.");
  },
});

// ---------------------------------------------------------------- version 4: where the base lives

// It decides two defaults: whether the architect's worktree starts from a fetch, and which branch
// the work is to land on.
const startOf = (t) => {
  const workspace = t.call("plan/1").launch?.workspace;
  return `${workspace?.baseRef} ${workspace?.startFromOrigin}`;
};
const baseOf = (t) => JSON.stringify(t.step("resolve-base"));
const targetOf = (t) => {
  const target = t.step("target-check");
  return `${target.outcome} ${target.value?.ref} ${target.value?.fetched}`;
};

scenario("s40-local-base-with-slash", "a local base branch with a slash in its name, ahead of the remote, and no other base input", {
  setup: (world) => {
    sh(world.project, "checkout", "-q", "-b", "feat/planner");
    write(world.project, "plan.txt", "not pushed\n");
    world.notPushed = commit(world.project, "a commit the remote does not have");
    sh(world.project, "checkout", "-q", "main");
  },
  payload: { baseRef: "feat/planner" },
  answers: { "approve-ship": { choice: "push-and-open-pr" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("git says the base is a local branch", baseOf(t), '{"remote":null,"branch":"feat/planner"}');
    t.equal("the architect's worktree starts from it without a fetch", startOf(t), "feat/planner false");
    t.equal("and holds the commit the remote does not have", contains(t.integration(), sc.world.notPushed), true);
    t.includes("the plan question names the whole branch as the target", t.question("approve-plan/1").data.body, "Base `feat/planner`, target `feat/planner`.");
    t.equal("the target is checked as a local branch", targetOf(t), "done feat/planner false");
    t.includes("the ship choice names it", t.question("approve-ship").choiceDetails?.find((detail) => detail.value === "push-and-open-pr")?.description ?? "", "open a PR targeting feat/planner.");
    t.includes("and so does the ship brief", t.call("ship").prompt, "targeting `feat/planner`.");
  },
});

scenario("s41-default-base", "no base in the input: origin/main, fetched first, target main", {
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("git says the base is a branch of the remote", baseOf(t), '{"remote":"origin","branch":"main"}');
    t.equal("the architect's worktree starts from a fetch", startOf(t), "origin/main true");
    t.includes("the plan question names the target without the remote", t.question("approve-plan/1").data.body, "Base `origin/main`, target `main`.");
    t.equal("the target is fetched from the remote", targetOf(t), "done origin/main true");
  },
});

scenario("s42-remote-base-with-slash", "a branch of the remote with a slash in its name, and no local branch of that name", {
  setup: (world) => {
    sh(world.project, "checkout", "-q", "-b", "release/1.2");
    write(world.project, "release.txt", "1.2\n");
    commit(world.project, "start the release branch");
    sh(world.project, "push", "-q", "origin", "release/1.2");
    sh(world.project, "checkout", "-q", "main");
    sh(world.project, "branch", "-q", "-D", "release/1.2");
  },
  payload: { baseRef: "origin/release/1.2" },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("only the remote's name is taken off", baseOf(t), '{"remote":"origin","branch":"release/1.2"}');
    t.equal("the architect's worktree starts from a fetch", startOf(t), "origin/release/1.2 true");
    t.includes("the plan question", t.question("approve-plan/1").data.body, "Base `origin/release/1.2`, target `release/1.2`.");
    t.equal("the target is fetched from the remote", targetOf(t), "done origin/release/1.2 true");
  },
});

scenario("s43-local-branch-beside-a-remote-of-that-name", "a local branch feat/planner in a repository that also has a remote named feat", {
  setup: (world) => {
    sh(world.project, "remote", "add", "feat", world.origin);
    sh(world.project, "branch", "-q", "feat/planner");
  },
  payload: { baseRef: "feat/planner" },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("the local branch wins, as it does for git", baseOf(t), '{"remote":null,"branch":"feat/planner"}');
    t.equal("no fetch at the start", startOf(t), "feat/planner false");
    t.equal("the target is checked as a local branch", targetOf(t), "done feat/planner false");
  },
});

scenario("s44-remote-other-than-origin", "the base is a branch of a remote that is not called origin", {
  setup: (world) => {
    sh(world.project, "remote", "add", "fork", world.origin);
    sh(world.project, "fetch", "-q", "fork");
  },
  payload: { baseRef: "fork/main" },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("git knows the remote", baseOf(t), '{"remote":"fork","branch":"main"}');
    t.equal("the architect's worktree starts from a fetch", startOf(t), "fork/main true");
    t.includes("the plan question", t.question("approve-plan/1").data.body, "Base `fork/main`, target `main`.");
    t.equal("the target is fetched from that remote", targetOf(t), "done fork/main true");
  },
});

scenario("s45-base-is-a-tag-with-a-slash", "the base is neither a local branch nor a branch of a remote", {
  setup: (world) => sh(world.project, "tag", "rel/v1"),
  payload: { baseRef: "rel/v1" },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("the name is kept whole", baseOf(t), '{"remote":null,"branch":"rel/v1"}');
    t.equal("no fetch at the start", startOf(t), "rel/v1 false");
    t.includes("the plan question shows what the target would be, so a person can correct it", t.question("approve-plan/1").data.body, "Base `rel/v1`, target `rel/v1`.");
    t.equal("the target resolves in the repository", targetOf(t), "done rel/v1 false");
  },
});

scenario("s46-project-given-as-an-id", "the project is an id, so there is no folder to ask git in before the first agent starts", {
  payload: { project: "project-s46" },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("no git step before the plan", t.hasStep("resolve-base"), false);
    t.equal("the base is read by its name", startOf(t), "origin/main true");
    t.includes("the plan question", t.question("approve-plan/1").data.body, "Base `origin/main`, target `main`.");
    t.equal("the target check asks git in the worktree", targetOf(t), "done origin/main true");
  },
});

scenario("s47-project-is-no-repository", "the project folder is not a git repository", {
  pauses: true,
  payload: (world) => ({ project: path.join(world.home, "wt") }),
  check: (t, sc, run, detail) => {
    t.equal("the run pauses", detail.pausedAs, "paused");
    t.equal("before any agent starts", sc.calls.length, 0);
    t.includes("the pause names the step and the command", detail.pausedDetail ?? "", "resolve-base: git for-each-ref");
    t.includes("and the folder", detail.pausedDetail ?? "", path.join(sc.world.home, "wt"));
  },
});

scenario("s48-remote-base-not-fetched", "baseRef origin/main with startFromOrigin false: no fetch at the start, and the target is still main", {
  payload: { baseRef: "origin/main", startFromOrigin: false },
  answers: { "approve-ship": { choice: "keep-local" } },
  check: (t, sc, run) => {
    t.equal("run status", run.status, "completed");
    t.equal("the input decides the fetch", startOf(t), "origin/main false");
    t.includes("git decides the target", t.question("approve-plan/1").data.body, "Base `origin/main`, target `main`.");
    t.equal("the target is fetched from the remote", targetOf(t), "done origin/main true");
  },
});

// ---------------------------------------------------------------- runner

const program = Effect.gen(function* () {
  const home = path.join(workDir, "engine");
  fs.rmSync(home, { recursive: true, force: true });
  const directory = path.join(home, "workflows");
  fs.mkdirSync(directory, { recursive: true });
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    migrations.reduce((all, next) => Effect.andThen(all, next)),
    database,
  );
  const made = WorkflowRuntime.make(
    Effect.succeed((definitions) =>
      WorkflowEngine.layer(definitions).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, agents)),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    directory,
    Effect.succeed(true),
  );
  let failed = 0;
  yield* Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
    // The engine's own check of a file before it runs it, as the app's editor uses it.
    const saved = yield* definitions.save("develop.ts", fs.readFileSync(workflowFile, "utf8"));
    console.log(`load: changed=${saved.changed} problems=${JSON.stringify(saved.problems)}`);
    if (!saved.changed || saved.problems.length > 0) {
      failed++;
      return;
    }
    const files = yield* definitions.read;
    console.log(`definitions: ${JSON.stringify(files).slice(0, 600)}`);
    for (const spec of scenarios) {
      if (filter !== "" && filter !== "all" && !spec.name.includes(filter)) continue;
      const sc = {
        world: makeWorld(spec.name),
        script: spec.script ?? {},
        answers: { "approve-plan/1": { choice: "go" }, ...spec.answers },
        pauses: spec.pauses ?? false,
        repair: spec.repair,
        threads: new Map(),
        impls: [],
        calls: [],
        questions: [],
        failures: [],
      };
      const started = Date.now();
      spec.setup?.(sc.world);
      const payload = typeof spec.payload === "function" ? spec.payload(sc.world) : (spec.payload ?? {});
      const detail = yield* drive(workflows, sc, payload);
      const after = sc.pauses ? yield* workflows.get(detail.run.runId) : detail;
      const steps = new Map(after.steps.map((step) => [step.name, step]));
      const lines = [];
      const record = (ok, label, got, want) => {
        lines.push(`  ${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `\n         got:  ${JSON.stringify(got)}\n         want: ${JSON.stringify(want)}`}`);
        if (!ok) sc.failures.push(label);
      };
      const t = {
        equal: (label, got, want) => record(got === want, label, got, want),
        includes: (label, got, want) => record(typeof got === "string" && got.includes(want), label, got, `…${want}…`),
        excludes: (label, got, want) => record(typeof got === "string" && !got.includes(want), label, got, `not …${want}…`),
        starts: (label, got, want) => record(typeof got === "string" && got.startsWith(want), label, got, `${want}…`),
        hasStep: (name) => steps.has(name),
        step: (name) => steps.get(name)?.result ?? {},
        stepRecord: (name) => steps.get(name) ?? {},
        calls: (step) => sc.calls.filter((call) => call.step === step),
        call: (step) => sc.calls.find((call) => call.step === step) ?? { prompt: "", threadId: undefined },
        question: (name) => sc.questions.find((question) => question.name === name)?.request ?? { title: "", data: { body: "" } },
        integration: () => sc.calls.find((call) => call.step === "plan/1")?.cwd,
      };
      const pausedAt = sc.paused ?? detail;
      const pausedDetail = pausedAt.run.status === "paused" ? pausedAt.run.detail : undefined;
      try {
        spec.check(t, sc, after.run, { pausedAs: pausedAt.run.status, pausedDetail });
      } catch (cause) {
        sc.failures.push(`the check threw: ${cause?.stack ?? cause}`);
      }
      const failedSteps = after.steps.filter((step) => step.status === "failed" && sc.pauses !== true);
      for (const step of failedSteps) sc.failures.push(`step ${step.name} failed: ${step.detail}`);
      console.log(`\n${sc.failures.length === 0 ? "PASS" : "FAIL"} ${spec.name}: ${spec.about} (${Date.now() - started} ms)`);
      console.log(`  run: ${detail.run.status}${detail.run.detail ? ` (${String(detail.run.detail).slice(0, 260)})` : ""}`);
      console.log(`  steps: ${detail.steps.map((step) => `${step.name}${step.status === "completed" ? "" : `[${step.status}]`}`).join(", ")}`);
      console.log(lines.join("\n"));
      for (const failure of sc.failures) console.log(`  !! ${failure}`);
      if (show !== "" && (show === "--show" || spec.name.includes(show))) {
        for (const question of sc.questions) {
          console.log(`\n  ---- question ${question.name}: ${question.request.title}\n${question.request.data?.body}\n  ---- choices: ${JSON.stringify(question.request.choiceDetails ?? question.request.choices)}`);
        }
        for (const call of sc.calls.filter((call) => /^(plan\/\d+|integrate|integrate-again|change\/\d+|(change\/\d+\/)?(review\/1|architect-double-check)|ship)$/.test(call.step))) {
          console.log(`\n  ---- brief ${call.step}:\n${call.prompt}`);
        }
      }
      if (sc.failures.length > 0) failed++;
    }
  }).pipe(Effect.provide(Layer.effectContext(made)), Effect.scoped);
  return failed;
});

const failed = await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer), Effect.scoped));
console.log(`\n${failed === 0 ? "ALL SCENARIOS PASSED" : `${failed} SCENARIO(S) FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
