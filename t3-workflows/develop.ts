import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const { workflow, step, agent, invoke, ask, within, title, tags, subject, stop } = T3;

const MODELS = {
  architect: {
    instanceId: "claudeAgent",
    model: "claude-fable-5-2",
    options: [{ id: "effort", value: "xhigh" }],
  },
  implementer: {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  reviewer: {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "xhigh" }],
  },
};

const DevelopInput = Schema.Struct({
  project: Schema.String,
  workItem: Schema.String,
  baseRef: Schema.optional(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  targetBranch: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  prBaseRepo: Schema.optional(Schema.String),
  issueUrl: Schema.optional(Schema.String),
  // False hands the run off: the implementers start on the architect's plan without a person approving it.
  approvePlan: Schema.optional(Schema.Boolean),
});

const TaskSpec = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  ownedFiles: Schema.Array(Schema.String),
  instructions: Schema.String,
  verification: Schema.String,
});

const PlanQuestion = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  context: Schema.String,
  suggestedDefault: Schema.String,
});

const PlanOutcome = Schema.Struct({
  status: Schema.Literals(["needs_clarification", "ready"]),
  title: Schema.String,
  summary: Schema.String,
  questions: Schema.Array(PlanQuestion),
  acceptanceCriteria: Schema.Array(Schema.String),
  integrationWorktreePath: Schema.String,
  tasks: Schema.Array(TaskSpec),
});

const VerifiedWorktree = Schema.Struct({
  worktreePath: Schema.String,
  branch: Schema.String,
  headSha: Schema.String,
  dirty: Schema.Boolean,
});

// What git says about the implementer worktrees, set against the integration head.
const MergedCheck = Schema.Struct({
  integrationHead: Schema.String,
  missing: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      worktreePath: Schema.String,
      problem: Schema.String,
    }),
  ),
});

// What git says about the commit the ship question is about.
const ShipFacts = Schema.Struct({
  commitCount: Schema.Number,
  reviewedIsAncestor: Schema.Boolean,
  unreviewedCount: Schema.Number,
  unreviewedCommits: Schema.Array(Schema.String),
  unreviewedStat: Schema.String,
});

// Where the base ref lives, as git says.
const BaseRef = Schema.Struct({
  // The remote the base is a branch of, or null for a base that is local to the repository.
  remote: Schema.NullOr(Schema.String),
  // The base without the remote's name.
  branch: Schema.String,
});

// The commit to ship, set against the branch it will land on.
const TargetCheck = Schema.Struct({
  ref: Schema.String,
  fetched: Schema.Boolean,
  targetSha: Schema.String,
  behind: Schema.Number,
  mergesCleanly: Schema.Boolean,
  conflicts: Schema.Array(Schema.String),
});

const PushedRef = Schema.Struct({
  remoteSha: Schema.String,
});

const ImplResult = Schema.Struct({
  taskId: Schema.String,
  title: Schema.String,
  branch: Schema.String,
  worktreePath: Schema.String,
  commits: Schema.Array(Schema.String),
  filesChanged: Schema.Array(Schema.String),
  summary: Schema.String,
  verificationRun: Schema.String,
});

const IntegrationResult = Schema.Struct({
  worktreePath: Schema.String,
  mergedBranches: Schema.Array(Schema.String),
  conflictNotes: Schema.Array(Schema.String),
  summary: Schema.String,
});

const ReviewIssue = Schema.Struct({
  severity: Schema.Literals(["blocking", "suggestion"]),
  file: Schema.String,
  description: Schema.String,
  suggestedFix: Schema.String,
});

const ReviewVerdict = Schema.Struct({
  approved: Schema.Boolean,
  summary: Schema.String,
  issues: Schema.Array(ReviewIssue),
});

const FixResult = Schema.Struct({
  commits: Schema.Array(Schema.String),
  summary: Schema.String,
  verificationRun: Schema.String,
});

const ComplianceItem = Schema.Struct({
  criterion: Schema.String,
  status: Schema.Literals(["met", "partial", "unmet"]),
  evidence: Schema.String,
});

const VerificationReport = Schema.Struct({
  readyToShip: Schema.Boolean,
  commitCount: Schema.Number,
  planCompliance: Schema.Array(ComplianceItem),
  verificationRun: Schema.String,
  summary: Schema.String,
  prTitle: Schema.String,
  prBody: Schema.String,
  residualRisks: Schema.Array(Schema.String),
});

const ShipBranchResult = Schema.Struct({
  headSha: Schema.String,
  notes: Schema.String,
});

const ShipPrResult = Schema.Struct({
  headSha: Schema.String,
  prUrl: Schema.String,
  notes: Schema.String,
});

const WorktreeRef = Schema.Struct({
  role: Schema.String,
  branch: Schema.String,
  worktreePath: Schema.String,
});

const FinalReport = Schema.Struct({
  action: Schema.Literals(["pushed-and-pr-opened", "pushed-branch", "kept-local"]),
  branch: Schema.String,
  worktreePath: Schema.String,
  headSha: Schema.String,
  prUrl: Schema.NullOr(Schema.String),
  summary: Schema.String,
  planCompliance: Schema.Array(ComplianceItem),
  verificationRun: Schema.String,
  residualRisks: Schema.Array(Schema.String),
  changeRequests: Schema.Array(Schema.String),
  worktrees: Schema.Array(WorktreeRef),
});

const truncate = (value: string, maxChars: number) =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n... [truncated ${value.length - maxChars} chars]`;

const boundedJson = (value: unknown, maxChars: number) => truncate(JSON.stringify(value, null, 2), maxChars);

const sanitizeStepSegment = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "task";

const formatClarifications = (entries: ReadonlyArray<string>) =>
  entries.length === 0
    ? "None."
    : entries.map((entry, index) => `${index + 1}. ${entry}`).join("\n");

// A question shows its title and the Markdown in `data.body`. The other `data` fields are for tools.
const listIssues = (issues: ReadonlyArray<typeof ReviewIssue.Type>) =>
  issues
    .map(
      (issue, index) =>
        `${index + 1}. \`${issue.file}\`: ${truncate(issue.description, 1500)}\n   Suggested fix: ${truncate(issue.suggestedFix, 600)}`,
    )
    .join("\n");

// Without a folder to ask git in, the name is all there is: one with a slash reads as `<remote>/<branch>`.
const baseByName = (baseRef: string): typeof BaseRef.Type => {
  const slash = baseRef.indexOf("/");
  return slash > 0 && slash < baseRef.length - 1
    ? { remote: baseRef.slice(0, slash), branch: baseRef.slice(slash + 1) }
    : { remote: null, branch: baseRef };
};

const isValidHttpUrl = (value: string) => {
  const parsed = URL.parse(value);
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:");
};

const safeRealpath = (target: string) => {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
};

const gitFailure = (cwd: string, args: ReadonlyArray<string>, cause: unknown) =>
  new Error(`git ${args.join(" ")} failed in ${cwd}: ${cause instanceof Error ? cause.message : String(cause)}`);

// For commands that talk to a remote from a step, where nobody can answer a prompt: git fails
// instead of asking for a password, and gives up on a dead connection.
const REMOTE_GIT = {
  timeout: 120_000,
  env: {
    ...process.env,
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
  },
};

const git = (cwd: string, args: ReadonlyArray<string>, remote = false) =>
  Effect.tryPromise({
    try: async () => {
      const { stdout } = await execFileAsync("git", [...args], {
        cwd,
        maxBuffer: 1024 * 1024,
        ...(remote ? REMOTE_GIT : {}),
      });
      return stdout.trim();
    },
    catch: (cause) => gitFailure(cwd, args, cause),
  });

// For `merge-base --is-ancestor` and `merge-tree`, where exit code 1 is the answer "no" and not a failure.
const gitAnswer = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      try {
        const { stdout } = await execFileAsync("git", [...args], { cwd, maxBuffer: 1024 * 1024 });
        return { yes: true, stdout: stdout.trim() };
      } catch (cause) {
        const failed = cause as { code?: unknown; stdout?: unknown };
        if (failed.code !== 1) throw cause;
        return { yes: false, stdout: String(failed.stdout ?? "").trim() };
      }
    },
    catch: (cause) => gitFailure(cwd, args, cause),
  });

// A slash does not tell a branch of a remote from a local one: `origin/main` is the first, and
// `feat/planner` can be either. So git is asked, by the rule T3 Code follows when it starts a
// worktree: a name that is a local branch is local, and any other name is `<remote>/<branch>` if it
// begins with the name of one of the repository's remotes.
const readBase = (cwd: string, baseRef: string) =>
  Effect.gen(function* () {
    const local: typeof BaseRef.Type = { remote: null, branch: baseRef };
    const head = `refs/heads/${baseRef}`;
    // The pattern also lists the branches below that name, so look for the name itself.
    const heads = yield* git(cwd, ["for-each-ref", "--format=%(refname)", head]);
    if (heads.split("\n").includes(head)) return local;
    const remotes = (yield* git(cwd, ["remote"])).split("\n").filter((name) => name !== "");
    // The longest name first: the name of a remote can hold a slash as well.
    const remote = remotes
      .sort((left, right) => right.length - left.length)
      .find((name) => baseRef.length > name.length + 1 && baseRef.startsWith(`${name}/`));
    return remote === undefined ? local : { remote, branch: baseRef.slice(remote.length + 1) };
  });

const verifyLinkedWorktree = (candidatePath: string, projectInput: string) =>
  Effect.gen(function* () {
    const resolvedCandidate = candidatePath.trim();
    if (!path.isAbsolute(resolvedCandidate)) {
      return yield* Effect.fail(
        new Error(`Reported worktree path is not absolute: ${candidatePath}`),
      );
    }

    const toplevel = safeRealpath(yield* git(resolvedCandidate, ["rev-parse", "--show-toplevel"]));
    const porcelain = yield* git(toplevel, ["worktree", "list", "--porcelain"]);
    const listed = porcelain
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => safeRealpath(line.slice("worktree ".length).trim()));

    if (listed.length === 0) {
      return yield* Effect.fail(new Error(`Could not list git worktrees for ${toplevel}`));
    }

    const mainWorktree = listed[0]!;
    if (!listed.includes(toplevel)) {
      return yield* Effect.fail(
        new Error(`Worktree ${toplevel} is not registered in git worktree list.`),
      );
    }
    if (toplevel === mainWorktree) {
      return yield* Effect.fail(
        new Error(`Refusing to target the main checkout (${mainWorktree}) as a linked worktree.`),
      );
    }

    if (path.isAbsolute(projectInput)) {
      const projectTop = safeRealpath(yield* git(projectInput, ["rev-parse", "--show-toplevel"]));
      if (projectTop !== mainWorktree && !listed.includes(projectTop)) {
        return yield* Effect.fail(
          new Error(
            `Worktree ${toplevel} belongs to ${mainWorktree}, not project repo ${projectTop}.`,
          ),
        );
      }
    }

    const branch = yield* git(toplevel, ["symbolic-ref", "--short", "HEAD"]);
    const headSha = yield* git(toplevel, ["rev-parse", "HEAD"]);
    const status = yield* git(toplevel, ["status", "--porcelain"]);

    return {
      worktreePath: toplevel,
      branch,
      headSha,
      dirty: status.length > 0,
    };
  });

// Every implementer worktree must be clean and its head contained in the integration head.
const checkMerged = (
  implemented: ReadonlyArray<typeof ImplResult.Type>,
  integrationWorktreePath: string,
  projectInput: string,
) =>
  Effect.gen(function* () {
    const integrationHead = yield* git(integrationWorktreePath, ["rev-parse", "HEAD"]);
    const missing: Array<{ taskId: string; worktreePath: string; problem: string }> = [];
    for (const item of implemented) {
      const problem = yield* verifyLinkedWorktree(item.worktreePath, projectInput).pipe(
        Effect.flatMap((tree) =>
          Effect.map(
            gitAnswer(integrationWorktreePath, [
              "merge-base",
              "--is-ancestor",
              tree.headSha,
              integrationHead,
            ]),
            (contained) =>
              [
                ...(contained.yes
                  ? []
                  : [
                      `its head ${tree.headSha} (branch ${tree.branch}) is not contained in the integration head ${integrationHead}`,
                    ]),
                ...(tree.dirty ? ["it has uncommitted changes (see `git status` there)"] : []),
              ].join(", and "),
          ),
        ),
        Effect.catch((error) => Effect.succeed(`it could not be read: ${error.message}`)),
      );
      if (problem !== "") {
        missing.push({ taskId: item.taskId, worktreePath: item.worktreePath, problem });
      }
    }
    return { integrationHead, missing };
  });

const describeMissing = (missing: typeof MergedCheck.Type["missing"]) =>
  missing.map((item) => `- Task ${item.taskId} (\`${item.worktreePath}\`): ${item.problem}.`).join("\n");

// The same check where a miss needs a person: after the architect's second pass, and after a change round.
const requireMerged = (
  implemented: ReadonlyArray<typeof ImplResult.Type>,
  integrationWorktreePath: string,
  projectInput: string,
  situation: string,
) =>
  Effect.flatMap(checkMerged(implemented, integrationWorktreePath, projectInput), (check) =>
    check.missing.length === 0
      ? Effect.succeed(check)
      : Effect.fail(
          new Error(
            `The integration at ${integrationWorktreePath} ${situation}. Fix it there, then resume the run. ${check.missing
              .map((item) => `Task ${item.taskId} (${item.worktreePath}): ${item.problem}.`)
              .join(" ")}`,
          ),
        ),
  );

// How far the commit to ship is from the commit the reviewer saw, and from the plan's base.
const readShipFacts = (cwd: string, diffBase: string, reviewedSha: string, headSha: string) =>
  Effect.gen(function* () {
    const commitCount = Number(yield* git(cwd, ["rev-list", "--count", `${diffBase}..${headSha}`]));
    if (headSha === reviewedSha) {
      return {
        commitCount,
        reviewedIsAncestor: true,
        unreviewedCount: 0,
        unreviewedCommits: [],
        unreviewedStat: "",
      };
    }
    const reviewed = yield* gitAnswer(cwd, ["merge-base", "--is-ancestor", reviewedSha, headSha]);
    const range = `${reviewedSha}..${headSha}`;
    const unreviewedCount = Number(yield* git(cwd, ["rev-list", "--count", range]));
    const log = yield* git(cwd, ["rev-list", "--oneline", "-n", "30", range]);
    const unreviewedStat = yield* git(cwd, ["diff", "--shortstat", reviewedSha, headSha]);
    return {
      commitCount,
      reviewedIsAncestor: reviewed.yes,
      unreviewedCount,
      unreviewedCommits: log === "" ? [] : log.split("\n"),
      unreviewedStat,
    };
  });

// Fetches the branch the work will land on, counts what it gained, and tries the merge without touching a worktree.
const checkTarget = (cwd: string, baseRef: string, targetBranch: string, headSha: string) =>
  Effect.gen(function* () {
    // The target is a branch of the base's remote, or a local branch when the base is local.
    const { remote } = yield* readBase(cwd, baseRef);
    const branch =
      remote !== null && targetBranch.startsWith(`${remote}/`)
        ? targetBranch.slice(remote.length + 1)
        : targetBranch;
    let targetSha = "";
    if (remote === null) {
      targetSha = yield* git(cwd, ["rev-parse", "--verify", `${branch}^{commit}`]);
    } else {
      yield* git(cwd, ["fetch", "--no-tags", remote, branch], true);
      targetSha = yield* git(cwd, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    }
    const behind = Number(yield* git(cwd, ["rev-list", "--count", `${headSha}..${targetSha}`]));
    let mergesCleanly = true;
    let conflicts: Array<string> = [];
    if (behind > 0) {
      const trial = yield* gitAnswer(cwd, [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        targetSha,
        headSha,
      ]);
      mergesCleanly = trial.yes;
      // On a conflict the first line is the tree, the rest are the files in conflict.
      if (!trial.yes) conflicts = trial.stdout.split("\n").slice(1).filter((line) => line !== "");
    }
    return {
      ref: remote === null ? branch : `${remote}/${branch}`,
      fetched: remote !== null,
      targetSha,
      behind,
      mergesCleanly,
      conflicts,
    };
  });

const summarizeImplsForBrief = (implemented: ReadonlyArray<typeof ImplResult.Type>) =>
  boundedJson(
    implemented.map((item) => ({
      taskId: item.taskId,
      title: item.title,
      branch: item.branch,
      worktreePath: item.worktreePath,
      commits: item.commits.slice(0, 20),
      filesChangedCount: item.filesChanged.length,
      filesChangedSample: item.filesChanged.slice(0, 40),
      summary: truncate(item.summary, 3000),
      verificationRun: truncate(item.verificationRun, 2000),
    })),
    30_000,
  );

// The plan as the question to a person shows it: every task with what it owns and how it is checked.
const describePlan = (plan: typeof PlanOutcome.Type) => [
  truncate(plan.summary, 4000),
  ...plan.tasks.map((task, index) =>
    [
      `**Task ${index + 1} of ${plan.tasks.length}: ${task.title}** (\`${task.id}\`)`,
      `Owns: ${task.ownedFiles.map((file) => `\`${file}\``).join(", ") || "(nothing named)"}`,
      truncate(task.instructions, 1800),
      `Verification: ${truncate(task.verification, 600)}`,
    ].join("\n\n"),
  ),
  `**Acceptance criteria**\n${plan.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n")}`,
];

// A step's thread is an ordinary chat, so a person can write to the architect while a question of
// the workflow is open. These tell it what such a conversation may and may not do.
const PLAN_TALK = [
  "While the workflow waits for a person's answer about your questions or your plan, they may write to you in this thread.",
  "Answer them and talk it through, but do not edit files and do not start the work.",
  "When they have answered, the workflow tells you what they decided and asks you for the plan again if it should change.",
].join(" ");

const shipTalk = (changeRoundLeft: boolean) =>
  [
    "After you return, the workflow puts the result to a person and waits for their answer. They may write to you in this thread meanwhile.",
    changeRoundLeft
      ? "Answer their questions about the work. If they ask for a change you may make and commit it here; then tell them to answer the workflow's question with `request-changes`, which puts the new commit through the review and this check again."
      : "Answer their questions about the work, but change nothing: no change round is left, and a worktree that differs from what they were shown stops the run without a push.",
    "Never push or open a PR from that conversation: the workflow does both, after the answer.",
  ].join(" ");

const developImplement = workflow(
  "develop-implement",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      baseBranch: Schema.String,
      planTitle: Schema.String,
      planSummary: Schema.String,
      acceptanceCriteria: Schema.Array(Schema.String),
      clarifications: Schema.Array(Schema.String),
      task: TaskSpec,
    }),
    returns: ImplResult,
  },
  Effect.fn(function* (input) {
    yield* title(`Implement: ${input.task.title}`);
    yield* tags(["develop", "implement"]);

    const impl = yield* within(
      "develop-implementers",
      { limit: 3 },
      agent("implement", {
        project: input.project,
        title: `Implement (${input.task.id}): ${input.task.title}`,
        model: MODELS.implementer,
        // Pin to the architect's verified base branch without re-fetching so all parallel tasks share the exact same base commit.
        workspace: { type: "worktree", baseRef: input.baseBranch, startFromOrigin: false },
        timeout: "45 minutes",
        returns: ImplResult,
        brief: [
          `You are an implementer working on one parallel task of "${input.planTitle}".`,
          `Overall plan summary:\n${truncate(input.planSummary, 4000)}`,
          `Relevant planning clarifications:\n${truncate(formatClarifications(input.clarifications), 4000)}`,
          `Overall acceptance criteria:\n${input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
          `Your task (${input.task.id}): ${input.task.title}`,
          `Owned files / areas (stay within this scope to avoid conflicts with parallel tasks):\n${input.task.ownedFiles.map((f) => `- ${f}`).join("\n")}`,
          `Instructions:\n${input.task.instructions}`,
          `Verification to run:\n${input.task.verification}`,
          [
            "Completion rules:",
            "- Check `git status` first; work only in your assigned git worktree.",
            "- Run the requested verification checks and fix any failures.",
            "- Commit all of your changes on your worktree branch with clear commit message(s); leave `git status` clean.",
            "- Do NOT push or open a PR.",
            "- Return your exact `taskId`, current git `branch`, absolute `worktreePath` (`pwd`), commit SHAs, `filesChanged` (capped to key paths if huge), `summary`, and `verificationRun`.",
          ].join("\n"),
        ].join("\n\n"),
      }),
    );

    return impl.value;
  }),
);

workflow(
  "develop",
  {
    version: 4,
    payload: DevelopInput,
    returns: FinalReport,
    asks: {
      clarification: "Planning clarification needed",
      plan: "Approve the plan",
      escalation: "Review unresolved after 2 rounds",
      merge: "Approve push / PR",
    },
  },
  Effect.fn(function* (input) {
    const baseRef = input.baseRef ?? "origin/main";
    // A person approves the plan before the implementers start, unless the run is handed off.
    const approvePlan = input.approvePlan ?? true;
    yield* tags(["develop"]);

    if (input.issueUrl !== undefined) {
      if (!isValidHttpUrl(input.issueUrl)) {
        return yield* stop(`invalid issueUrl (expected http or https URL): ${input.issueUrl}`);
      }
      yield* subject(input.issueUrl);
    }

    // Whether the base is a branch of a remote decides two defaults: fetching it before the
    // architect starts, and the branch the work is to land on. A project given as an id leaves no
    // folder to ask git in before the first agent has a worktree, so there the name decides.
    const base = path.isAbsolute(input.project)
      ? yield* step("resolve-base", { returns: BaseRef }, readBase(input.project, baseRef))
      : baseByName(baseRef);
    const startFromOrigin = input.startFromOrigin ?? (base.remote !== null);
    const targetBranch = input.targetBranch ?? base.branch;

    const clarifications: Array<string> = [];
    const maxClarificationRounds = 3;
    const maxPlanChanges = 5;
    const maxChangeRounds = 5;

    // Do not pass input.branch at launch: a died/timed-out retry starts a fresh worktree and would fail on an existing branch name.
    const initialPlan = yield* agent("plan/1", {
      project: input.project,
      title: "Architect: Plan & Integrate",
      model: MODELS.architect,
      workspace: {
        type: "worktree",
        baseRef,
        startFromOrigin,
      },
      ...(input.issueUrl === undefined
        ? {}
        : { issue: { project: input.project, url: input.issueUrl } }),
      timeout: "25 minutes",
      returns: PlanOutcome,
      brief: [
        `You are the architect/planner for this work item. Inspect the codebase thoroughly, but do NOT edit any files yet.`,
        `Work item:\n${truncate(input.workItem, 20_000)}`,
        [
          "What to decide:",
          "1. If any requirement is genuinely ambiguous and a wrong assumption would materially change the architecture or behavior, return `status: \"needs_clarification\"` with concise `questions` (each with a `suggestedDefault`) and empty `tasks`.",
          "2. Otherwise return `status: \"ready\"` with a crisp `title`, `summary`, concrete `acceptanceCriteria`, and 1–4 implementation `tasks`.",
          "3. Partition `tasks` into disjoint `ownedFiles`/areas so parallel implementers do not collide on the same files. If the work is tightly coupled or small, use a single task rather than forcing artificial parallelism.",
          "4. Always include your exact absolute worktree path (`integrationWorktreePath` via `pwd`).",
        ].join("\n"),
        PLAN_TALK,
      ].join("\n\n"),
    });

    const architectThread = initialPlan.thread;
    let plan = initialPlan.value;
    yield* title(`Develop: ${plan.title}`);

    // Planning ends when the plan stands: the architect's questions are answered, and a person has
    // approved the plan unless the run was handed off. Each answer goes back to the architect.
    let planTurn = 1;
    let clarifyRounds = 0;
    let planChanges = 0;
    let approvalNote = "";
    for (;;) {
      let nextBrief = "";
      if (
        plan.status === "needs_clarification" &&
        plan.questions.length > 0 &&
        clarifyRounds < maxClarificationRounds
      ) {
        clarifyRounds++;
        const answer = yield* ask(`clarify-plan/${clarifyRounds}`, {
          kind: "clarification",
          title: `Clarification needed for plan: ${plan.title}`,
          choices: [
            {
              value: "answer",
              description: "Provide your answers in the note field so the architect can finalize the plan.",
              requireReason: true,
            },
            {
              value: "use-defaults",
              description: "Proceed using the architect's suggested defaults.",
            },
            {
              value: "cancel",
              description: "Stop this develop run.",
            },
          ],
          data: {
            body: [
              truncate(plan.summary, 3000),
              ...plan.questions.map(
                (question, index) =>
                  `**${index + 1}. ${question.question}**\n\n${question.context}\n\nSuggested default: ${question.suggestedDefault}`,
              ),
            ]
              .filter((part) => part.trim() !== "")
              .join("\n\n"),
            summary: plan.summary,
            questions: plan.questions,
          },
        });

        if (Option.isNone(answer) || answer.value.choice === "cancel") {
          return yield* stop(
            `planning clarification cancelled or timed out (architect worktree: ${plan.integrationWorktreePath})`,
          );
        }

        const responseText =
          answer.value.choice === "use-defaults"
            ? "Proceed using your suggested defaults for every open question."
            : (answer.value.reason ?? "").trim();

        clarifications.push(responseText);
        nextBrief = [
          `User response to your planning questions (round ${clarifyRounds}):\n${responseText}`,
          clarifyRounds >= maxClarificationRounds
            ? `This is the final planning pass. You MUST return \`status: "ready"\` with concrete \`acceptanceCriteria\`, \`tasks\`, and \`integrationWorktreePath\`. Do not edit files yet.`
            : `Update the plan. Return \`status: "ready"\` unless a critical blocker still requires clarification. Do not edit files yet.`,
        ].join("\n\n");
      } else if (plan.status === "ready" && plan.tasks.length > 0 && approvePlan) {
        const canChange = planChanges < maxPlanChanges;
        const count = plan.tasks.length;
        const decision = yield* ask(`approve-plan/${planChanges + 1}`, {
          kind: "plan",
          title: `${planChanges === 0 ? "Plan ready" : `Revised plan ${planChanges}`}: "${plan.title}" (${count} task${count === 1 ? "" : "s"})`,
          choices: [
            {
              value: "go",
              description: `Start ${count === 1 ? "the implementer" : `the ${count} implementers`} with this plan. A note is passed on to them as it is.`,
            },
            ...(canChange
              ? [
                  {
                    value: "change",
                    description:
                      "Change the plan: say what in the note field. The architect revises it and you are asked again.",
                    requireReason: true,
                  } as const,
                ]
              : []),
            {
              value: "cancel",
              description: "Stop this develop run.",
            },
          ],
          data: {
            body: [
              ...describePlan(plan),
              ...(clarifications.length === 0
                ? []
                : [
                    `**Answers and changes so far**\n${truncate(formatClarifications(clarifications), 4000)}`,
                  ]),
              `Base \`${baseRef}\`, target \`${targetBranch}\`${
                input.branch === undefined ? "" : `, branch \`${input.branch}\``
              }. Architect worktree: \`${plan.integrationWorktreePath}\`.`,
              canChange
                ? '**Talk first?** Open the architect\'s thread from this run and write to it there. Then answer here: `change` with a note such as "as discussed" has the architect put what you agreed into the plan.'
                : `No more plan changes: the limit of ${maxPlanChanges} is reached.`,
            ].join("\n\n"),
            round: planChanges + 1,
            summary: plan.summary,
            tasks: plan.tasks,
            acceptanceCriteria: plan.acceptanceCriteria,
            worktreePath: plan.integrationWorktreePath,
          },
        });

        if (Option.isNone(decision) || decision.value.choice === "cancel") {
          return yield* stop(
            `plan not approved: cancelled or timed out (architect worktree: ${plan.integrationWorktreePath})`,
          );
        }
        if (decision.value.choice !== "change") {
          // A note given with the go changes no plan, but it is not dropped either.
          approvalNote = (decision.value.reason ?? "").trim();
          if (approvalNote !== "") {
            clarifications.push(`Note the person gave when approving the plan: ${approvalNote}`);
          }
          break;
        }

        planChanges++;
        const note = (decision.value.reason ?? "").trim();
        clarifications.push(`Change to the plan the person asked for: ${note}`);
        nextBrief = [
          `The person read your plan and asked for a change (plan change ${planChanges} of at most ${maxPlanChanges}):\n${truncate(note, 8000)}`,
          "They may have talked with you in this thread since you returned the plan. What you agreed with them there is part of this request.",
          clarifyRounds >= maxClarificationRounds
            ? `Return the whole plan again, not only what changed. You MUST return \`status: "ready"\` with concrete \`acceptanceCriteria\`, \`tasks\`, and \`integrationWorktreePath\`: no clarification round is left. Do not edit files yet.`
            : `Return the whole plan again, not only what changed: \`status: "ready"\` with \`title\`, \`summary\`, \`acceptanceCriteria\`, \`tasks\`, and \`integrationWorktreePath\`, unless a critical blocker still requires clarification. Do not edit files yet.`,
        ].join("\n\n");
      } else {
        break;
      }

      planTurn++;
      const nextPlan = yield* agent(`plan/${planTurn}`, {
        thread: architectThread,
        timeout: "20 minutes",
        returns: PlanOutcome,
        brief: nextBrief,
      });

      plan = nextPlan.value;
      yield* title(`Develop: ${plan.title}`);
    }

    if (plan.status !== "ready" || plan.tasks.length === 0) {
      const openQuestions = plan.questions.map((q) => q.question).join("; ");
      return yield* stop(
        `architect did not produce an actionable plan (status=${plan.status}, tasks=${plan.tasks.length}). Summary: ${truncate(plan.summary, 400)}${
          openQuestions === "" ? "" : ` Open questions: ${truncate(openQuestions, 400)}`
        } (worktree: ${plan.integrationWorktreePath})`,
      );
    }

    // Verify the architect's worktree path and pin the exact base branch & commit SHA before fanning out.
    const architectBase = yield* step(
      "verify-architect-worktree",
      { returns: VerifiedWorktree },
      verifyLinkedWorktree(plan.integrationWorktreePath, input.project),
    );
    const diffBase = architectBase.headSha;

    // Fan out parallel implementer child workflows (outside the implementer pool to avoid deadlock).
    const taskRuns = yield* Effect.all(
      plan.tasks.map((task, idx) => {
        const segment = `${idx + 1}-${sanitizeStepSegment(task.id)}`;
        return invoke(`task/${segment}`, developImplement, {
          project: input.project,
          baseBranch: architectBase.branch,
          planTitle: plan.title,
          planSummary: plan.summary,
          acceptanceCriteria: plan.acceptanceCriteria,
          clarifications,
          task,
        });
      }),
      { concurrency: "unbounded" },
    );

    const implemented: Array<typeof ImplResult.Type> = [];
    const failedTasks: Array<string> = [];
    for (let idx = 0; idx < taskRuns.length; idx++) {
      const ended = taskRuns[idx];
      const task = plan.tasks[idx];
      if (ended === undefined || ended.outcome !== "completed") {
        failedTasks.push(
          `${task?.id ?? idx}: ${ended?.outcome ?? "failed"} (${ended?.reason ?? "unknown"})`,
        );
      } else {
        implemented.push(ended.value);
      }
    }
    if (failedTasks.length > 0) {
      const completedSummary = implemented
        .map((item) => `${item.taskId}@${item.branch} (${item.worktreePath})`)
        .join(", ");
      return yield* stop(
        `implementer task(s) did not complete: ${failedTasks.join("; ")}.${
          completedSummary === "" ? "" : ` Completed worktrees: ${completedSummary}.`
        } Architect worktree: ${architectBase.worktreePath}`,
      );
    }

    // Merge all implementer branches into the architect's integration worktree for combined review.
    const integrated = yield* agent("integrate", {
      thread: architectThread,
      // Longer than a merge alone needs: this turn now also runs the project's checks.
      timeout: "40 minutes",
      returns: IntegrationResult,
      brief: [
        `All ${implemented.length} implementer task(s) are complete. Merge their branches into your integration worktree (\`${architectBase.worktreePath}\`) so the reviewer can inspect the combined diff.`,
        `Implementer outputs:\n${summarizeImplsForBrief(implemented)}`,
        ...(approvalNote === ""
          ? []
          : [
              `The person approved the plan with this note, which the implementers were given as well:\n${truncate(approvalNote, 4000)}`,
            ]),
        [
          "Instructions:",
          "- Check `git status` first to confirm a clean starting point.",
          ...(input.branch === undefined
            ? []
            : [
                `- Rename your current integration branch to \`${input.branch}\` idempotently (if already on \`${input.branch}\`, keep it; otherwise run \`git branch -M ${input.branch}\`).`,
              ]),
          "- Merge each implementer branch into your current integration branch in order (fast-forward if clean for a single task, or normal merge commits when combining multiple branches). Do not cherry-pick, squash or rebase: after this step the workflow checks in git that every implementer worktree is clean and that its head is an ancestor of yours. If an implementer left uncommitted work, commit it on its branch before you merge.",
          "- Resolve any merge conflicts faithfully against your plan and document every non-trivial resolution in `conflictNotes`.",
          "- Run the project's relevant verification checks on the combined tree (typecheck, lint, tests of the touched areas), fix what fails, and commit the fixes. The review starts from this commit, so name in `summary` what you ran and anything that still fails.",
          "- Leave `git status` clean and do NOT push or open a PR.",
          "- Return your exact absolute `worktreePath` (`pwd`), `mergedBranches`, `conflictNotes`, and `summary`.",
        ].join("\n"),
      ].join("\n\n"),
    });

    // Authoritatively verify the integration worktree path and read the real branch/SHA from git.
    const verifiedIntegration = yield* step(
      "verify-integration",
      { returns: VerifiedWorktree },
      verifyLinkedWorktree(integrated.value.worktreePath, input.project),
    );
    const integrationWorktreePath = verifiedIntegration.worktreePath;
    const integrationBranch = verifiedIntegration.branch;

    // Check the merge in git instead of taking the architect's list of merged branches for it.
    // A miss goes back to the architect once; what is still missing after that pauses the run.
    const merged = yield* step(
      "verify-merged",
      { returns: MergedCheck },
      checkMerged(implemented, integrationWorktreePath, input.project),
    );
    let integrationSummary = integrated.value.summary;
    if (merged.missing.length > 0) {
      const again = yield* agent("integrate-again", {
        thread: architectThread,
        timeout: "40 minutes",
        returns: IntegrationResult,
        brief: [
          `The integration is not complete. A check in git after your last turn found this in the implementer worktrees:`,
          describeMissing(merged.missing),
          [
            "What to do:",
            `- A head that is not contained: merge that branch into \`${integrationBranch}\` in \`${integrationWorktreePath}\` with a real merge, so that \`git merge-base --is-ancestor <head> HEAD\` succeeds. Do not cherry-pick, squash or rebase.`,
            "- Uncommitted changes: inspect them in that worktree. Commit what belongs to the task on its branch and merge it. Remove what does not belong, such as files a setup script left.",
            "- A worktree that could not be read: find the task's branch with `git worktree list` and `git branch`, merge it, and say in `summary` what you found.",
            "- Then run the project's relevant verification checks again, fix what fails, commit, and leave `git status` clean. Do NOT push or open a PR.",
            "- Return your exact absolute `worktreePath` (`pwd`), `mergedBranches`, `conflictNotes`, and `summary`.",
          ].join("\n"),
        ].join("\n\n"),
      });
      integrationSummary = `${integrationSummary}\n\nSecond integration pass: ${again.value.summary}`;
      yield* step(
        "verify-merged-again",
        { returns: MergedCheck },
        requireMerged(
          implemented,
          integrationWorktreePath,
          input.project,
          "still misses implementer work after a second pass",
        ),
      );
    }

    // What the person asked for after seeing a result, in the order asked. The reviewer and the
    // architect read it beside the plan.
    const changeRequests: Array<string> = [];
    const listChangeRequests = () =>
      `Changes the person asked for after seeing the result (where they differ from the plan, they win):\n${changeRequests
        .map((entry, index) => `${index + 1}. ${truncate(entry, 3000)}`)
        .join("\n")}`;

    const sharedContext = () =>
      [
        `Original work item:\n${truncate(input.workItem, 16_000)}`,
        `Planning clarifications:\n${truncate(formatClarifications(clarifications), 4000)}`,
        `Plan summary:\n${truncate(plan.summary, 4000)}`,
        `Acceptance criteria:\n${plan.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
        ...(changeRequests.length === 0 ? [] : [listChangeRequests()]),
        `Integration summary:\n${truncate(integrationSummary, 4000)}`,
        `Combined diff command: \`git diff ${diffBase}...HEAD\``,
      ].join("\n\n");

    let reviewerThread: typeof architectThread | undefined;
    let fixerThread: typeof architectThread | undefined;
    let latestReview: typeof ReviewVerdict.Type | undefined;
    let latestFixSummary = "";

    const runReview = (stepName: string, brief: string) =>
      within(
        "develop-reviewers",
        { limit: 2 },
        reviewerThread === undefined
          ? agent(stepName, {
              project: input.project,
              title: `Reviewer: ${plan.title}`,
              model: MODELS.reviewer,
              // Omit `branch` on existing_worktree so ThreadLaunchService uses the real branch and never renames it.
              workspace: {
                type: "existing_worktree",
                worktreePath: integrationWorktreePath,
              },
              timeout: "20 minutes",
              returns: ReviewVerdict,
              brief,
            })
          : agent(stepName, {
              thread: reviewerThread,
              timeout: "20 minutes",
              returns: ReviewVerdict,
              brief,
            }),
      );

    const runFix = (stepName: string, brief: string) =>
      within(
        "develop-implementers",
        { limit: 3 },
        fixerThread === undefined
          ? agent(stepName, {
              project: input.project,
              title: `Review Fixes: ${plan.title}`,
              model: MODELS.implementer,
              workspace: {
                type: "existing_worktree",
                worktreePath: integrationWorktreePath,
              },
              timeout: "35 minutes",
              returns: FixResult,
              brief,
            })
          : agent(stepName, {
              thread: fixerThread,
              timeout: "35 minutes",
              returns: FixResult,
              brief,
            }),
      );

    const extractBlocking = (verdict: typeof ReviewVerdict.Type) => {
      const blocking = verdict.issues.filter((issue) => issue.severity === "blocking");
      if (!verdict.approved && blocking.length === 0) {
        return [
          {
            severity: "blocking" as const,
            file: "(general)",
            description: `Reviewer set approved=false without listing blocking issues: ${truncate(verdict.summary, 1500)}`,
            suggestedFix: "Address the concerns described in the review summary.",
          },
        ];
      }
      return blocking;
    };

    // A verdict covers one commit, so git is asked which one before every review.
    const readReviewHead = (stepName: string) =>
      step(
        stepName,
        { returns: VerifiedWorktree },
        verifyLinkedWorktree(integrationWorktreePath, input.project),
      );
    const underReview = (head: typeof VerifiedWorktree.Type) =>
      `The commit under review is \`${head.headSha}\`. Your verdict covers that commit and nothing committed after it.${
        head.dirty
          ? " `git status` shows uncommitted changes in the worktree. They are not part of that commit: report them as a blocking issue."
          : ""
      }`;

    // What the last review and the last final check found. A change round that changes nothing
    // leaves them standing; any other pass replaces them.
    let reviewApproved = false;
    let remainingBlocking: Array<typeof ReviewIssue.Type> = [];
    let reviewedSha = "";
    let escalationNote = "";
    let latestReport: typeof VerificationReport.Type | undefined;
    // The worktree as the last ship question showed it, and what came back instead of a go.
    let shown = verifiedIntegration;
    let changeNote = "";
    let changeFromQuestion = true;
    let changeSummary = "";

    // One pass is review, final check and the ship question. The answer either ends the run or asks
    // for a change, and a change is followed by another pass, so nothing is pushed that the review
    // and the final check have not seen.
    for (let pass = 1; ; pass++) {
      // The first pass keeps the plain step names. A change round puts its number in front of its own.
      const changeRound = pass - 1;
      const p = changeRound === 0 ? "" : `change/${changeRound}/`;
      const reviewedBefore = reviewedSha;
      let rechecked = true;

      if (changeRound > 0) {
        const change = yield* agent(`change/${changeRound}`, {
          thread: architectThread,
          timeout: "40 minutes",
          returns: FixResult,
          brief: [
            changeFromQuestion
              ? `The person looked at the result and asked for a change before shipping (change round ${changeRound} of at most ${maxChangeRounds}):\n${truncate(changeNote, 8000)}`
              : `${changeNote} (Change round ${changeRound} of at most ${maxChangeRounds}.)`,
            "They may have talked with you in this thread since your final check, and the worktree may already hold part of this work. What you agreed with them there is part of the request.",
            [
              "What to do:",
              `- Check \`git status\` and \`git log --oneline ${shown.headSha}..HEAD\` first. The person was last shown commit \`${shown.headSha}\` on \`${integrationBranch}\` in \`${integrationWorktreePath}\`.`,
              "- Make the change there and keep to what was asked. Add commits on top: do not amend, rebase or reset commits that are already there, and take earlier work out with `git revert`. The workflow checks in git afterwards that every implementer's head is still contained in yours.",
              "- Run the project's relevant verification checks on the result, fix what fails, commit, and leave `git status` clean. Do NOT push or open a PR.",
              "- If you conclude that nothing should change, change nothing and say why in `summary`.",
              "- Do not end this turn with a question to the person: they are asked again after it, with your `summary` in front of them. If the request is unclear, do the part that is clear, or nothing, and say in `summary` what you need to know.",
              "- Return `commits` (the new commit SHAs, empty if there are none), `summary` (what was asked and what you did) and `verificationRun`.",
            ].join("\n"),
            "After this turn the reviewer reads the new commit, you do your final check again, and the person is asked again.",
          ].join("\n\n"),
        });
        changeSummary = `${change.value.summary}\nVerification: ${change.value.verificationRun}`;
        changeRequests.push(
          changeFromQuestion
            ? changeNote
            : `Asked for in the architect's thread while the ship question was open, not through the question. The architect's account: ${truncate(change.value.summary, 2000)}`,
        );

        // Rewritten history can drop an implementer's work, so git is asked again. A miss pauses the run.
        yield* step(
          `${p}verify-merged`,
          { returns: MergedCheck },
          requireMerged(
            implemented,
            integrationWorktreePath,
            input.project,
            `misses implementer work after change round ${changeRound}`,
          ),
        );
        const afterChange = yield* step(
          `${p}head`,
          { returns: VerifiedWorktree },
          verifyLinkedWorktree(integrationWorktreePath, input.project),
        );
        // The same clean commit that was reviewed and shown: the earlier review and final check still describe it.
        rechecked = !(
          afterChange.headSha === reviewedBefore &&
          afterChange.headSha === shown.headSha &&
          !afterChange.dirty &&
          !shown.dirty
        );
      }

      if (rechecked) {
        reviewApproved = false;
        remainingBlocking = [];
        escalationNote = "";

        // Combined review loop: up to 2 fix handback rounds, then final check.
        for (let round = 1; round <= 3; round++) {
          const label = round <= 2 ? `${round}` : "final";
          const stepName = `${p}review/${label}`;
          const head = yield* readReviewHead(`${p}review-head/${label}`);
          const reviewBrief =
            round > 1
              ? [
                  `Re-review the integration worktree (\`${integrationBranch}\`) after fix round ${round - 1}. Do NOT edit files or create commits.`,
                  `Check \`git status\` first, verify whether all previously flagged blocking issues are resolved, and check for regressions in \`git diff ${diffBase}...HEAD\`.`,
                  underReview(head),
                  `Set \`approved: true\` ONLY when zero blocking issues remain.`,
                  `Implementer fix summary:\n${truncate(latestFixSummary, 6000)}`,
                ].join("\n\n")
              : changeRound === 0
                ? [
                    `You are the code reviewer checking the combined implementation of "${plan.title}" on branch \`${integrationBranch}\`.`,
                    `Do NOT edit files or create commits. Check \`git status\` first (note any dirty state), inspect \`git diff ${diffBase}...HEAD\`, and run read-only checks if helpful.`,
                    underReview(head),
                    sharedContext(),
                    `Flag true bugs, regressions, security/perf problems, and missing acceptance criteria as \`severity: "blocking"\`. Keep style nits or optional improvements as \`severity: "suggestion"\`. Set \`approved: true\` ONLY when \`issues\` contains zero blocking items.`,
                  ].join("\n\n")
                : [
                    `The work on branch \`${integrationBranch}\` changed after your last review (change round ${changeRound}). Review it again. Do NOT edit files or create commits.`,
                    underReview(head),
                    `${changeFromQuestion ? "What the person asked for" : "What happened"}:\n${truncate(changeNote, 6000)}`,
                    `The architect's account of the change (a claim to check, not a fact):\n${truncate(changeSummary, 6000)}`,
                    `You last reviewed commit \`${reviewedBefore}\`. Check \`git status\` first, read \`git diff ${reviewedBefore} HEAD\` to see what changed since then, and check that it does what was asked and nothing else. Then check \`git diff ${diffBase}...HEAD\` for regressions against the acceptance criteria. Where the request and the plan differ, the request wins.`,
                    // The first round's request is the one named above.
                    ...(changeRequests.length > 1 ? [listChangeRequests()] : []),
                    `Flag true bugs, regressions, security/perf problems, and missing acceptance criteria as \`severity: "blocking"\`. Keep style nits or optional improvements as \`severity: "suggestion"\`. Set \`approved: true\` ONLY when \`issues\` contains zero blocking items.`,
                  ].join("\n\n");

          const review = yield* runReview(stepName, reviewBrief);
          reviewerThread = review.thread;
          reviewedSha = head.headSha;
          latestReview = review.value;
          remainingBlocking = extractBlocking(review.value);

          if (review.value.approved && remainingBlocking.length === 0) {
            reviewApproved = true;
            break;
          }

          if (round === 3) {
            break;
          }

          const suggestions = review.value.issues.filter((issue) => issue.severity === "suggestion");
          const fix = yield* runFix(
            `${p}fix/${round}`,
            [
              ...(fixerThread === undefined
                ? [
                    `You are fixing review issues on the combined integration worktree (\`${integrationBranch}\`) for "${plan.title}".`,
                    sharedContext(),
                  ]
                : changeRequests.length === 0
                  ? []
                  : [listChangeRequests()]),
              `Address these blocking code-review issues on branch \`${integrationBranch}\` (handback round ${round} of 2):`,
              boundedJson(remainingBlocking, 25_000),
              ...(suggestions.length === 0
                ? []
                : [
                    `Non-blocking suggestions (apply only if clearly helpful and low-risk):\n${boundedJson(suggestions, 10_000)}`,
                  ]),
              `Check \`git status\` first (in case a prior attempt or setup script left stray files), apply your fixes, run relevant verification checks, commit on \`${integrationBranch}\`, leave \`git status\` clean, and do NOT push.`,
            ].join("\n\n"),
          );

          fixerThread = fix.thread;
          latestFixSummary = `${fix.value.summary}\nVerification: ${fix.value.verificationRun}`;
        }

        if (!reviewApproved && remainingBlocking.length > 0) {
          const escalation = yield* ask(`${p}review-unresolved`, {
            kind: "escalation",
            title: `Review still has ${remainingBlocking.length} blocking issue(s) after 2 rounds: ${plan.title}`,
            choices: [
              {
                value: "continue-to-architect",
                description: "Proceed to architect final check with these issues noted.",
              },
              {
                value: "fix-with-guidance",
                description: "Run one guided fix pass using instructions in the note field, re-review, then continue to architect.",
                requireReason: true,
              },
              {
                value: "stop",
                description: "Stop the run here so you can inspect the worktree directly.",
              },
            ],
            data: {
              body: [
                `Branch \`${integrationBranch}\` in \`${integrationWorktreePath}\`, last reviewed at \`${reviewedSha}\`.`,
                truncate(latestReview?.summary ?? "", 3000),
                `**Open blocking issues**\n${listIssues(remainingBlocking)}`,
              ].join("\n\n"),
              branch: integrationBranch,
              worktreePath: integrationWorktreePath,
              reviewedSha,
              reviewSummary: latestReview?.summary ?? "",
              remainingBlocking,
            },
          });

          if (Option.isNone(escalation) || escalation.value.choice === "stop") {
            return yield* stop(
              `stopped at unresolved review issues after 2 rounds (integration: ${integrationBranch} at ${integrationWorktreePath})`,
            );
          }

          if (escalation.value.choice === "fix-with-guidance") {
            const guidance = (escalation.value.reason ?? "").trim();
            const guidedFix = yield* runFix(
              `${p}fix/guided`,
              [
                `Apply the user's guidance to resolve the remaining review issues on branch \`${integrationBranch}\`:`,
                `User guidance:\n${truncate(guidance, 8000)}`,
                `Remaining blocking issues:\n${boundedJson(remainingBlocking, 20_000)}`,
                `Check \`git status\` first, run verification, commit cleanly on \`${integrationBranch}\`, and do NOT push.`,
              ].join("\n\n"),
            );
            fixerThread = guidedFix.thread;

            const guidedHead = yield* readReviewHead(`${p}review-head/guided`);
            const guidedReview = yield* runReview(
              `${p}review/guided`,
              [
                `Re-review branch \`${integrationBranch}\` after the user-guided fix. Do NOT edit files or create commits.`,
                underReview(guidedHead),
                `User guidance that was applied:\n${truncate(guidance, 4000)}`,
                `Fix summary:\n${truncate(guidedFix.value.summary, 4000)}\nVerification: ${truncate(guidedFix.value.verificationRun, 2000)}`,
                `Inspect \`git diff ${diffBase}...HEAD\` and report whether any blocking issues remain.`,
              ].join("\n\n"),
            );
            reviewedSha = guidedHead.headSha;
            latestReview = guidedReview.value;
            remainingBlocking = extractBlocking(guidedReview.value);
            reviewApproved = guidedReview.value.approved && remainingBlocking.length === 0;
            escalationNote = `User-guided fix applied (${guidedFix.value.summary}); post-fix review ${
              reviewApproved ? "approved" : `still flagged ${remainingBlocking.length} blocking issue(s)`
            }.`;
          } else {
            escalationNote = `User approved continuing past unresolved review issues${
              escalation.value.reason ? `: ${escalation.value.reason}` : "."
            }`;
          }
        }

        // Architect double-checks the combined branch against the plan before asking to push / open PR.
        const verification = yield* agent(`${p}architect-double-check`, {
          thread: architectThread,
          timeout: "30 minutes",
          returns: VerificationReport,
          brief: [
            changeRound === 0
              ? `Combined review is complete. Perform your final architect double-check on branch \`${integrationBranch}\` in \`${integrationWorktreePath}\`.`
              : `The review after change round ${changeRound} is complete. Perform your final architect double-check again on branch \`${integrationBranch}\` in \`${integrationWorktreePath}\`.`,
            `Review outcome: ${reviewApproved ? "Approved" : "Unresolved issues escalated"}`,
            `Latest review summary: ${truncate(latestReview?.summary ?? "None", 4000)}`,
            ...(remainingBlocking.length > 0
              ? [`Remaining blocking review issues:\n${boundedJson(remainingBlocking, 20_000)}`]
              : []),
            ...(escalationNote === "" ? [] : [escalationNote]),
            ...(changeRequests.length === 0 ? [] : [listChangeRequests()]),
            [
              "What to do:",
              `1. Check \`git status\` first, then inspect the full combined diff (\`git diff ${diffBase}...HEAD\`) and verify every acceptance criterion from your plan${
                changeRequests.length === 0 ? "" : ", read together with the changes the person asked for"
              }.`,
              "2. Run the project's full relevant verification checks (typecheck, lint, tests) to confirm that this commit passes.",
              `3. Do NOT edit files or create commits in this turn. The review covered commit \`${reviewedSha}\`, and a commit made now would not have been reviewed. If something still needs changing, or \`git status\` is not clean, set \`readyToShip: false\` and say what in \`summary\`.`,
              `4. Do NOT push, open a PR, or merge into \`${targetBranch}\` yet — wait for human approval.`,
              "5. Draft a crisp `prTitle`, `prBody` (concise markdown, under 12,000 chars), `summary`, `planCompliance`, and `residualRisks`. Set `readyToShip: false` if any acceptance criterion is unmet or verification failed.",
            ].join("\n"),
            shipTalk(changeRound < maxChangeRounds),
          ].join("\n\n"),
        });
        latestReport = verification.value;
      }

      // Cannot happen: the first pass always runs the final check.
      if (latestReport === undefined) {
        return yield* stop("the architect's final check did not run");
      }
      const report = latestReport;

      const verifiedReady = yield* step(
        `${p}verify-ready`,
        { returns: VerifiedWorktree },
        verifyLinkedWorktree(integrationWorktreePath, input.project),
      );

      const allWorktrees: Array<typeof WorktreeRef.Type> = [
        {
          role: "integration",
          branch: verifiedReady.branch,
          worktreePath: verifiedReady.worktreePath,
        },
        ...implemented.map((item) => ({
          role: `implement:${item.taskId}`,
          branch: item.branch,
          worktreePath: item.worktreePath,
        })),
      ];

      // What git says about the commit the question is about: how far it is from the commit the
      // reviewer saw, and whether it still merges into the branch it will land on.
      const facts = yield* step(
        `${p}ship-facts`,
        { returns: ShipFacts },
        readShipFacts(verifiedReady.worktreePath, diffBase, reviewedSha, verifiedReady.headSha),
      );
      // A remote that cannot be reached must not hold up the question, so a failure here is an answer.
      const target = yield* step.try(
        `${p}target-check`,
        { returns: TargetCheck },
        checkTarget(verifiedReady.worktreePath, baseRef, targetBranch, verifiedReady.headSha),
      );

      const unreviewed = verifiedReady.headSha !== reviewedSha;
      const problems = [
        ...(report.readyToShip ? [] : ["architect says not ready"]),
        ...(reviewApproved ? [] : [`review not approved, ${remainingBlocking.length} blocking`]),
        ...(!unreviewed
          ? []
          : [
              facts.reviewedIsAncestor
                ? `${facts.unreviewedCount} commit(s) not reviewed`
                : "HEAD is not the reviewed commit",
            ]),
        ...(verifiedReady.dirty ? ["uncommitted changes"] : []),
        ...(target.outcome === "done" && !target.value.mergesCleanly
          ? [`conflicts with ${target.value.ref}`]
          : []),
      ];
      const readyPrefix =
        problems.length === 0 ? "Ready to ship" : `NOT ready to ship (${problems.join("; ")})`;

      const shortSha = verifiedReady.headSha.slice(0, 10);
      const targetName =
        target.outcome === "done"
          ? `\`${target.value.ref}\`${target.value.fetched ? "" : " (local, not fetched)"}`
          : "";
      const targetLine =
        target.outcome === "failed"
          ? `could not be checked: ${truncate(target.reason, 600)}`
          : target.value.behind === 0
            ? `${targetName} has nothing this branch lacks.`
            : target.value.mergesCleanly
              ? `${targetName} is ${target.value.behind} commit(s) ahead of this branch. A trial merge is clean.`
              : `${targetName} is ${target.value.behind} commit(s) ahead of this branch, and a trial merge conflicts in: ${target.value.conflicts.map((file) => `\`${file}\``).join(", ")}.`;
      const notMet = report.planCompliance.filter((item) => item.status !== "met");
      const canRequestChanges = changeRound < maxChangeRounds;
      const shipBody = [
        `**Commit** \`${verifiedReady.headSha}\` on \`${verifiedReady.branch}\`, ${facts.commitCount} commit(s) since the plan's base, in \`${verifiedReady.worktreePath}\`.${
          verifiedReady.dirty ? " The worktree also has uncommitted changes, which a push leaves behind." : ""
        }`,
        ...(changeRound === 0
          ? []
          : [
              `**Change round ${changeRound}**${
                rechecked ? "" : ": nothing was changed, so the earlier review and final check stand"
              }. ${truncate(changeSummary, 2500)}\n\nAsked for so far:\n${changeRequests
                .map((entry, index) => `${index + 1}. ${truncate(entry, 800)}`)
                .join("\n")}`,
            ]),
        `**Review** of \`${reviewedSha}\`: ${
          reviewApproved
            ? "approved."
            : `NOT approved, ${remainingBlocking.length} blocking issue(s) open.`
        }${escalationNote === "" ? "" : ` ${escalationNote}`}`,
        ...(remainingBlocking.length === 0 ? [] : [listIssues(remainingBlocking)]),
        ...(!unreviewed
          ? []
          : [
              facts.reviewedIsAncestor
                ? `**Not reviewed**: ${facts.unreviewedCount} commit(s) after the reviewed one (${facts.unreviewedStat || "no file changes"}).\n${facts.unreviewedCommits.map((line) => `- ${line}`).join("\n")}`
                : `**Not reviewed**: this commit does not descend from the reviewed one (${facts.unreviewedStat || "no file changes"} between them).`,
            ]),
        `**Target**: ${targetLine}`,
        `**Architect**: ${report.readyToShip ? "ready to ship" : "NOT ready to ship"}. ${truncate(report.summary, 3000)}`,
        `**Checks run**: ${truncate(report.verificationRun, 2000)}`,
        `**Acceptance criteria**: ${report.planCompliance.length - notMet.length} of ${report.planCompliance.length} met.${
          notMet.length === 0
            ? ""
            : `\n${notMet.map((item) => `- ${item.status}: ${item.criterion} (${truncate(item.evidence, 500)})`).join("\n")}`
        }`,
        ...(report.residualRisks.length === 0
          ? []
          : [`**Residual risks**\n${report.residualRisks.map((risk) => `- ${risk}`).join("\n")}`]),
        `**PR title**: ${truncate(report.prTitle, 250)}`,
        `**PR body**\n\n${truncate(report.prBody, 12_000)}`,
        canRequestChanges
          ? "**Questions or changes?** Open the architect's thread from this run and write to it there. Then answer here: `request-changes` puts whatever was changed through the review and the final check again before you are asked once more."
          : `No more change rounds: the limit of ${maxChangeRounds} is reached. Further changes are made by hand in the worktree.`,
      ].join("\n\n");

      const shipDecision = yield* ask(`${p}approve-ship`, {
        kind: "merge",
        title: `${readyPrefix}${changeRound === 0 ? "" : `, change round ${changeRound}`}: "${plan.title}" (${verifiedReady.branch})`,
        choices: [
          {
            value: "push-and-open-pr",
            description: `Push ${shortSha} as ${verifiedReady.branch} and open a PR targeting ${targetBranch}.`,
          },
          {
            value: "push-branch",
            description: `Push ${shortSha} as ${verifiedReady.branch} to origin without opening a PR.`,
          },
          ...(canRequestChanges
            ? [
                {
                  value: "request-changes",
                  description:
                    "Ask for a change first: say what in the note field. The architect makes it, the review and the final check run again, and you are asked again.",
                  requireReason: true,
                } as const,
              ]
            : []),
          {
            value: "keep-local",
            description: `Keep commits locally on ${verifiedReady.branch} and finish with the summary.`,
          },
          {
            value: "cancel",
            description: "Stop without pushing or opening a PR.",
          },
        ],
        data: {
          body: shipBody,
          readyToShip: report.readyToShip,
          dirty: verifiedReady.dirty,
          branch: verifiedReady.branch,
          worktreePath: verifiedReady.worktreePath,
          headSha: verifiedReady.headSha,
          commitCount: facts.commitCount,
          reviewApproved,
          reviewedSha,
          remainingBlocking,
          unreviewedCount: facts.unreviewedCount,
          unreviewedCommits: facts.unreviewedCommits,
          unreviewedStat: facts.unreviewedStat,
          target: target.outcome === "done" ? target.value : { failed: target.reason },
          summary: report.summary,
          planCompliance: report.planCompliance,
          verificationRun: report.verificationRun,
          residualRisks: report.residualRisks,
          prTitle: report.prTitle,
          prBody: truncate(report.prBody, 12_000),
          changeRound,
          changeRequests,
          worktrees: allWorktrees,
        },
      });
      shown = verifiedReady;

      if (Option.isNone(shipDecision) || shipDecision.value.choice === "cancel") {
        return yield* stop(
          `ship step cancelled or timed out (integration: ${verifiedReady.branch} at ${verifiedReady.worktreePath})`,
        );
      }

      const finished = (
        action: "pushed-and-pr-opened" | "pushed-branch" | "kept-local",
        prUrl: string | null,
      ) => ({
        action,
        branch: verifiedReady.branch,
        worktreePath: verifiedReady.worktreePath,
        headSha: verifiedReady.headSha,
        prUrl,
        summary: report.summary,
        planCompliance: report.planCompliance,
        verificationRun: report.verificationRun,
        residualRisks: report.residualRisks,
        changeRequests,
        worktrees: allWorktrees,
      });

      if (shipDecision.value.choice === "keep-local") {
        return finished("kept-local", null);
      }

      if (shipDecision.value.choice === "request-changes") {
        changeFromQuestion = true;
        changeNote = (shipDecision.value.reason ?? "").trim();
        continue;
      }

      // The answer can take hours, and the person may have had the architect change something in
      // its thread meanwhile. Push only if the worktree still holds what was approved.
      const atShip = yield* step(
        `${p}head-at-ship`,
        { returns: VerifiedWorktree },
        verifyLinkedWorktree(integrationWorktreePath, input.project),
      );
      if (atShip.branch !== verifiedReady.branch) {
        return yield* stop(
          `nothing was pushed: ${verifiedReady.branch} was approved at ${verifiedReady.headSha}, and the worktree is now on ${atShip.branch} at ${atShip.headSha} (${verifiedReady.worktreePath})`,
        );
      }
      const headMoved = atShip.headSha !== verifiedReady.headSha;
      const newlyDirty = atShip.dirty && !verifiedReady.dirty;
      if (headMoved || newlyDirty) {
        if (!canRequestChanges) {
          return yield* stop(
            `nothing was pushed: ${verifiedReady.branch} was approved at ${verifiedReady.headSha}, and the worktree ${
              headMoved ? `is now at ${atShip.headSha}` : "now has uncommitted changes"
            }, with the limit of ${maxChangeRounds} change rounds reached (${verifiedReady.worktreePath})`,
          );
        }
        // What changed has not been reviewed, so it goes through a change round instead of out.
        changeFromQuestion = false;
        changeNote = [
          "The person chose to push, but the worktree changed while the ship question was open, so nothing was pushed.",
          ...(headMoved
            ? [
                `HEAD moved from the commit they were shown, \`${verifiedReady.headSha}\`, to \`${atShip.headSha}\`.`,
              ]
            : []),
          ...(newlyDirty
            ? ["`git status` shows uncommitted changes that were not there when they were asked."]
            : []),
          "If the person asked you for this in this thread, finish it. If nobody asked for it, take it out again.",
        ].join(" ");
        continue;
      }

      const openPr = shipDecision.value.choice === "push-and-open-pr";
      const userShipNote = shipDecision.value.reason?.trim() ?? "";
      // The push names the approved commit, not the branch, so a commit made after the approval stays behind.
      const pushRule = [
        `Push exactly the approved commit \`${verifiedReady.headSha}\` as branch \`${verifiedReady.branch}\`: run \`git push origin ${verifiedReady.headSha}:refs/heads/${verifiedReady.branch}\`, then \`git branch --set-upstream-to=origin/${verifiedReady.branch} ${verifiedReady.branch}\`.`,
        "Do NOT commit, amend or rebase before the push, and do NOT force-push. If the push is rejected, stop there and say why in `notes`. The workflow reads the remote branch afterwards and compares it with the approved commit.",
      ].join(" ");
      const userShipBlock =
        userShipNote === ""
          ? []
          : [
              `Additional user instructions (follow them as far as they fit the push rule above, and say in \`notes\` what you left out):\n${truncate(userShipNote, 4000)}`,
            ];

      let prUrl: string | null = null;
      let shipNotes = "";
      if (openPr) {
        const shipped = yield* agent("ship", {
          thread: architectThread,
          timeout: "15 minutes",
          returns: ShipPrResult,
          brief: [
            pushRule,
            `Then open a pull request from \`${verifiedReady.branch}\` targeting \`${targetBranch}\`.`,
            input.prBaseRepo === undefined
              ? `Check \`git remote -v\` first and target \`origin\`'s repository (not an unintended upstream fork) unless instructed otherwise.`
              : `Target base repository: \`${input.prBaseRepo}\`.`,
            `Idempotency rule: if a pull request for branch \`${verifiedReady.branch}\` already exists, update/reuse it instead of creating a duplicate, and return its URL.`,
            ...userShipBlock,
            `Draft PR title: ${truncate(report.prTitle, 250)}`,
            `Draft PR body:\n${truncate(report.prBody, 12_000)}`,
            `Return \`headSha\` (the commit you pushed), the non-empty \`prUrl\`, and brief \`notes\`.`,
          ].join("\n\n"),
        });
        prUrl = shipped.value.prUrl;
        shipNotes = shipped.value.notes;
      } else {
        const shipped = yield* agent("ship", {
          thread: architectThread,
          timeout: "15 minutes",
          returns: ShipBranchResult,
          brief: [
            `${pushRule} Do NOT open a pull request.`,
            ...userShipBlock,
            `Return \`headSha\` (the commit you pushed) and brief \`notes\`.`,
          ].join("\n\n"),
        });
        shipNotes = shipped.value.notes;
      }

      // Read the remote branch instead of taking the agent's word for what it pushed.
      const pushed = yield* step(
        "verify-pushed",
        { returns: PushedRef, retry: { times: 3, schedule: Schedule.exponential("2 seconds") } },
        Effect.map(
          git(
            verifiedReady.worktreePath,
            ["ls-remote", "origin", `refs/heads/${verifiedReady.branch}`],
            true,
          ),
          (line) => ({ remoteSha: line.split(/\s+/)[0] ?? "" }),
        ),
      );
      if (pushed.remoteSha !== verifiedReady.headSha) {
        return yield* stop(
          `origin/${verifiedReady.branch} is at ${
            pushed.remoteSha === "" ? "(no such branch)" : pushed.remoteSha
          }, not at the approved ${verifiedReady.headSha}.${
            prUrl === null ? "" : ` PR: ${prUrl}.`
          } Ship notes: ${truncate(shipNotes, 1500)} (worktree: ${verifiedReady.worktreePath})`,
        );
      }

      return finished(openPr ? "pushed-and-pr-opened" : "pushed-branch", prUrl);
    }
  }),
);
