import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
	PREPARE_REVIEW_SCRIPT,
	PRESENT_REVIEW_SCRIPT,
	getExtraRubricDirs,
	loadReviewTypes,
	prepareReviewRequest,
	presentReviewMarkdown,
	restoreSelection,
	scopeArgs,
	type ReviewType,
} from "../review/core.ts";

const execFileAsync = promisify(execFile);

type ExecCall = { command: string; args: string[]; cwd?: string };
type ExecResult = { code: number; stdout: string; stderr: string };
type PromptCommand = { source: string; name: string; path?: string; sourceInfo?: { path?: string } };

async function withTempDir(prefix: string, run: (dir: string) => Promise<void> | void): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	try {
		await run(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** A pi stand-in whose exec() is scripted by the test. */
function fakePi(
	respond: (call: ExecCall) => Promise<ExecResult> | ExecResult,
	commands: PromptCommand[] = [],
) {
	const calls: ExecCall[] = [];
	const pi = {
		getCommands: () => commands,
		async exec(command: string, args: string[], options?: { cwd?: string }) {
			const call = { command, args, cwd: options?.cwd };
			calls.push(call);
			return respond(call);
		},
	};
	return { pi: pi as never, calls };
}

/** A pi stand-in whose exec() really runs the command, without a display. */
function realPi(commands: PromptCommand[] = []) {
	const env = { ...process.env };
	delete env.DISPLAY;
	delete env.WAYLAND_DISPLAY;
	return fakePi(async ({ command, args, cwd }) => {
		try {
			const { stdout, stderr } = await execFileAsync(command, args, { cwd, env });
			return { code: 0, stdout, stderr };
		} catch (error) {
			const failure = error as { code?: number; stdout?: string; stderr?: string };
			return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
		}
	}, commands).pi;
}

function argValue(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index === -1 ? undefined : args[index + 1];
}

/** Respond to prepare_review.py the way the script does: write a packet, print a summary. */
function fakePrepare(packet: string, summary: Record<string, unknown> = {}) {
	return async ({ args }: ExecCall): Promise<ExecResult> => {
		const packetPath = argValue(args, "--packet-path");
		assert.ok(packetPath, "expected --packet-path");
		await fs.writeFile(packetPath, packet, "utf8");
		return {
			code: 0,
			stdout: JSON.stringify({
				packet_path: packetPath,
				review_output_display_path: ".pi/reviews/review-x.md",
				branch: "feat/x",
				review_input_label: "main...feat/x",
				review_input_title: "Diff",
				rubrics: ["review-correctness"],
				...summary,
			}),
			stderr: "",
		};
	};
}

test("scopeArgs maps each review scope onto prepare_review.py arguments", () => {
	assert.deepEqual(scopeArgs({ kind: "working-tree" }), ["--scope", "working-tree"]);
	assert.deepEqual(scopeArgs({ kind: "repository" }), ["--scope", "repository"]);
	assert.deepEqual(scopeArgs({ kind: "branch", base: " main ", head: "feat/x" }), [
		"--scope",
		"branch",
		"--base",
		"main",
		"--head",
		"feat/x",
	]);
	assert.deepEqual(scopeArgs({ kind: "branch", base: "abc123^!" }), ["--scope", "branch", "--base", "abc123^!"]);
	assert.deepEqual(scopeArgs({ kind: "pull-request", prRef: "123" }), ["--scope", "pull-request", "--pr", "123"]);
	assert.throws(() => scopeArgs({ kind: "branch", base: "  " }), /requires a base ref/);
	assert.throws(() => scopeArgs({ kind: "pull-request", prRef: "" }), /requires a PR ref/);
});

test("getExtraRubricDirs collects the directories of review prompt templates", () => {
	const { pi } = fakePi(() => ({ code: 0, stdout: "", stderr: "" }), [
		{ source: "prompt", name: "review-charm", sourceInfo: { path: "/proj/.pi/prompts/review-charm.md" } },
		{ source: "prompt", name: "review-docs", sourceInfo: { path: "/proj/.pi/prompts/review-docs.md" } },
		{ source: "prompt", name: "review-legacy", path: "/home/me/prompts/review-legacy.md" },
		{ source: "prompt", name: "specwriter", path: "/pkg/pi-prompts/specwriter.md" },
		{ source: "extension", name: "review-thing", path: "/ext/review-thing.md" },
		{ source: "prompt", name: "review-pathless" },
	]);

	assert.deepEqual(getExtraRubricDirs(pi), ["/home/me/prompts", "/proj/.pi/prompts"]);
});

test("restoreSelection keeps only known review ids and otherwise defaults to all", () => {
	const reviewTypes: ReviewType[] = [
		{ id: "review-correctness", label: "correctness", path: "/r/review-correctness.md" },
		{ id: "review-security", label: "security", path: "/r/review-security.md" },
	];

	const restored = restoreSelection(reviewTypes, [
		{
			type: "custom",
			customType: "review-config",
			data: {
				selectedIds: ["review-security", "review-missing"],
			},
		},
	]);
	assert.deepEqual(Array.from(restored).sort(), ["review-security"]);

	const defaulted = restoreSelection(reviewTypes, []);
	assert.deepEqual(Array.from(defaulted).sort(), ["review-correctness", "review-security"]);
});

test("prepareReviewRequest delegates to prepare_review.py and inlines the packet", async () => {
	const { pi, calls } = fakePi(fakePrepare("# Code review packet\n\nPACKET BODY\n"), [
		{ source: "prompt", name: "review-charm", path: "/proj/.pi/prompts/review-charm.md" },
	]);

	const prepared = await prepareReviewRequest(pi, {
		scope: { kind: "branch", base: "main", head: "feat/x" },
		reviewIds: ["review-correctness", " "],
		cwd: "/proj/sub",
	});

	assert.equal(calls.length, 1);
	const [{ command, args, cwd }] = calls;
	assert.equal(command, "python3");
	assert.equal(cwd, "/proj/sub");
	assert.equal(args[0], PREPARE_REVIEW_SCRIPT);
	assert.deepEqual(args.slice(1, 7), ["--scope", "branch", "--base", "main", "--head", "feat/x"]);
	assert.equal(argValue(args, "--rubric-dir"), "/proj/.pi/prompts");
	assert.equal(argValue(args, "--rubrics"), "review-correctness");
	assert.equal(argValue(args, "--review-dir"), path.join(".pi", "reviews"));
	assert.equal(argValue(args, "--cwd"), "/proj/sub");
	assert.ok(args.includes("--json"));
	assert.ok(!args.includes("--review-output"));

	assert.equal(prepared.branch, "feat/x");
	assert.deepEqual(prepared.reviewIds, ["review-correctness"]);
	assert.equal(prepared.reviewInputLabel, "main...feat/x");
	assert.equal(prepared.outputPath, ".pi/reviews/review-x.md");
	assert.match(prepared.prompt, /^Please perform the code review described in the packet below\./);
	assert.match(prepared.prompt, /# Code review packet\n\nPACKET BODY/);
	assert.doesNotMatch(prepared.prompt, /present_review/);

	const packetPath = argValue(args, "--packet-path");
	assert.ok(packetPath && !existsSync(path.dirname(packetPath)), "scratch packet directory should be removed");
});

test("prepareReviewRequest defaults to all rubrics and honours an explicit output path", async () => {
	const { pi, calls } = fakePi(fakePrepare("packet", { review_output_display_path: "out/review.md" }));

	const prepared = await prepareReviewRequest(pi, {
		scope: { kind: "working-tree" },
		outputPath: " out/review.md ",
	});

	const { args, cwd } = calls[0];
	assert.equal(cwd, undefined);
	assert.ok(!args.includes("--rubrics"));
	assert.ok(!args.includes("--rubric-dir"));
	assert.ok(!args.includes("--review-dir"));
	assert.ok(!args.includes("--cwd"));
	assert.equal(argValue(args, "--review-output"), "out/review.md");
	assert.equal(prepared.outputPath, "out/review.md");
});

test("prepareReviewRequest adds browser presentation instructions only when requested", async () => {
	const { pi } = fakePi(fakePrepare("packet"));

	const prepared = await prepareReviewRequest(pi, {
		scope: { kind: "working-tree" },
		presentationToolName: "present_review",
	});

	assert.match(
		prepared.prompt,
		/After writing the Markdown report, call `present_review` with `\.pi\/reviews\/review-x\.md`/,
	);
	assert.ok(prepared.prompt.endsWith("\n\npacket"), "the packet should follow the presentation note");
});

test("prepareReviewRequest surfaces script errors without the script prefix", async () => {
	const { pi, calls } = fakePi(() => ({
		code: 1,
		stdout: "",
		stderr: "prepare_review.py: error: Base ref not found: nope\n",
	}));

	await assert.rejects(
		prepareReviewRequest(pi, { scope: { kind: "branch", base: "nope" } }),
		(error: Error) => error.message === "Base ref not found: nope",
	);
	const packetPath = argValue(calls[0].args, "--packet-path");
	assert.ok(packetPath && !existsSync(path.dirname(packetPath)));
});

test("presentReviewMarkdown skips the script entirely without a UI", async () => {
	const { pi, calls } = fakePi(() => {
		throw new Error("exec should not be called");
	});

	const result = await presentReviewMarkdown(pi, { reviewPath: "review.md", cwd: "/proj", hasUI: false });

	assert.equal(calls.length, 0);
	assert.deepEqual(result, {
		presented: false,
		reason: "no-ui",
		markdownPath: "/proj/review.md",
		message: "Review presentation skipped because this session has no interactive UI.",
	});
});

test("presentReviewMarkdown maps present_review.py results", async () => {
	const summary = { markdown_path: "/proj/review.md", html_path: "/proj/review.html" };
	const opened = fakePi(() => ({
		code: 0,
		stdout: JSON.stringify({ ...summary, opened: true, reason: null, message: "Opened review in browser." }),
		stderr: "",
	}));

	const presented = await presentReviewMarkdown(opened.pi, { reviewPath: "review.md", cwd: "/proj" });

	assert.deepEqual(opened.calls[0].args, [PRESENT_REVIEW_SCRIPT, "/proj/review.md", "--json"]);
	assert.equal(presented.presented, true);
	assert.equal(presented.htmlPath, "/proj/review.html");

	const failed = fakePi(() => ({
		code: 0,
		stdout: JSON.stringify({ ...summary, opened: false, reason: "open-failed", message: "Could not open." }),
		stderr: "",
	}));
	const notPresented = await presentReviewMarkdown(failed.pi, { reviewPath: "/proj/review.md" });
	assert.equal(notPresented.presented, false);
	assert.equal(!notPresented.presented && notPresented.reason, "open-failed");
	assert.equal(notPresented.htmlPath, "/proj/review.html");
	assert.match(notPresented.message, /browser was not opened: Could not open\./);

	await assert.rejects(presentReviewMarkdown(opened.pi, { reviewPath: "  " }), /path is required/);
});

// The tests below run the real scripts, so they catch drift between this
// extension and the reviewskill engine it delegates to.

async function git(cwd: string, ...args: string[]): Promise<void> {
	await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd });
}

async function makeRepo(root: string): Promise<void> {
	await git(root, "init", "-q", "-b", "main");
	await fs.writeFile(path.join(root, "app.py"), "value = 1\n", "utf8");
	await git(root, "add", ".");
	await git(root, "commit", "-q", "-m", "initial");
	await git(root, "checkout", "-q", "-b", "feat/change");
	await fs.writeFile(path.join(root, "app.py"), "value = 2\n", "utf8");
	await git(root, "commit", "-q", "-am", "feat: change value");
}

test("loadReviewTypes lists bundled rubrics plus prompt-template rubrics", async () => {
	await withTempDir("review-ext-rubrics-", async (root) => {
		const custom = path.join(root, "review-charm.md");
		await fs.writeFile(custom, "---\ndescription: Charm review\n---\nCheck the charm.\n", "utf8");
		const pi = realPi([{ source: "prompt", name: "review-charm", path: custom }]);

		const reviewTypes = await loadReviewTypes(pi);

		const ids = reviewTypes.map((review) => review.id);
		assert.ok(ids.includes("review-correctness"));
		assert.ok(ids.includes("review-charm"));
		assert.deepEqual(ids, [...ids].sort());
		const charm = reviewTypes.find((review) => review.id === "review-charm");
		assert.equal(charm?.label, "charm");
		assert.equal(charm?.path, await fs.realpath(custom));
	});
});

test("prepareReviewRequest builds a branch review packet with the real engine", async () => {
	await withTempDir("review-ext-repo-", async (root) => {
		await makeRepo(root);

		const prepared = await prepareReviewRequest(realPi(), {
			scope: { kind: "branch", base: "main" },
			reviewIds: ["review-correctness", "review-wiring"],
			presentationToolName: "present_review",
			cwd: root,
		});

		assert.equal(prepared.branch, "feat/change");
		assert.deepEqual(prepared.reviewIds, ["review-correctness", "review-wiring"]);
		assert.equal(prepared.reviewInputLabel, "main...feat/change");
		assert.equal(prepared.reviewInputTitle, "Diff");
		assert.match(prepared.outputPath, /^\.pi\/reviews\/review-.*-feat-change\.md$/);
		assert.match(prepared.prompt, /call `present_review` with `\.pi\/reviews\/review-/);
		assert.match(prepared.prompt, /Active rubrics: review-correctness, review-wiring\n/);
		assert.match(prepared.prompt, /Only the rubrics listed above are active/);
		assert.match(prepared.prompt, /### correctness\n/);
		assert.doesNotMatch(prepared.prompt, /### security\n/);
		assert.match(prepared.prompt, /Review calibration:/);
		assert.match(prepared.prompt, /## Commit log/);
		assert.match(prepared.prompt, /feat: change value/);
		assert.match(prepared.prompt, /## Diff \(main\.\.\.feat\/change\)/);
		assert.match(prepared.prompt, /\+value = 2/);
		assert.ok(existsSync(path.join(root, ".pi", "reviews")), "report directory should exist");
	});
});

test("prepareReviewRequest tolerates diffs that are not valid UTF-8", async () => {
	await withTempDir("review-ext-latin1-", async (root) => {
		await makeRepo(root);
		await fs.writeFile(path.join(root, "legacy.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
		await git(root, "add", ".");
		await git(root, "commit", "-q", "-m", "add latin-1 text");

		const prepared = await prepareReviewRequest(realPi(), {
			scope: { kind: "branch", base: "main" },
			reviewIds: ["review-correctness"],
			cwd: root,
		});

		assert.match(prepared.prompt, /\+caf\ufffd\n/);
	});
});

test("prepareReviewRequest reports unknown refs and rubrics from the real engine", async () => {
	await withTempDir("review-ext-errors-", async (root) => {
		await makeRepo(root);
		const pi = realPi();

		await assert.rejects(
			prepareReviewRequest(pi, { scope: { kind: "branch", base: "no-such-ref" }, cwd: root }),
			/not found: no-such-ref/,
		);
		await assert.rejects(
			prepareReviewRequest(pi, { scope: { kind: "working-tree" }, reviewIds: ["review-nope"], cwd: root }),
			/Unknown rubric 'review-nope'/,
		);
		await assert.rejects(
			prepareReviewRequest(pi, { scope: { kind: "working-tree" }, cwd: root }),
			/No review input detected/,
		);
	});
});

// Linux only: elsewhere the script cannot be told there is no display, and a
// browser would open.
const linuxOnly = { skip: process.platform !== "linux" };

test("presentReviewMarkdown renders html with the real engine and reports the missing display", linuxOnly, async () => {
	await withTempDir("review-ext-present-", async (root) => {
		await fs.writeFile(path.join(root, "review.md"), "# Review: demo\n\n- uses `code` and <b>raw</b>\n", "utf8");

		const result = await presentReviewMarkdown(realPi(), { reviewPath: "review.md", cwd: root });

		assert.equal(result.presented, false);
		assert.equal(!result.presented && result.reason, "no-gui");
		const html = await fs.readFile(path.join(root, "review.html"), "utf8");
		assert.match(html, /<title>Review: demo<\/title>/);
		assert.match(html, /<code>code<\/code>/);
		assert.match(html, /&lt;b&gt;raw&lt;\/b&gt;/);
	});
});
