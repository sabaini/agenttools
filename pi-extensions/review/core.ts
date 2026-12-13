import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The review engine lives in the `reviewskill` skill: its Python scripts gather
 * the review input, load the rubrics, build the packet, and render reports.
 * This module only maps pi's UI and tool parameters onto those scripts.
 */

export const REVIEW_PREFIX = "review-";
export const MAIN_BRANCH = "main";
export const PI_REVIEW_DIR = path.join(".pi", "reviews");
export const REVIEW_SKILL_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../skills/reviewskill",
);
export const PREPARE_REVIEW_SCRIPT = path.join(REVIEW_SKILL_DIR, "scripts", "prepare_review.py");
export const PRESENT_REVIEW_SCRIPT = path.join(REVIEW_SKILL_DIR, "scripts", "present_review.py");

const PYTHON = "python3";

export interface ReviewType {
	id: string;
	label: string;
	path: string;
}

export interface ReviewSelectionState {
	selectedIds: string[];
}

export type SelectionEntry = {
	type: string;
	customType?: string;
	data?: unknown;
};

export interface PrInfo {
	number: number;
	title: string;
	author: string;
	headRefName: string;
	baseRefName: string;
	url: string;
	body: string;
	state: string;
}

export type ReviewScope =
	| {
		kind: "working-tree";
	}
	| {
		kind: "branch";
		/** A base ref, or a range/revision expression when `head` is omitted. */
		base: string;
		head?: string;
	}
	| {
		kind: "repository";
	}
	| {
		kind: "pull-request";
		prRef: string;
	};

export interface PrepareReviewRequestOptions {
	scope: ReviewScope;
	/** Rubric ids to apply; all available rubrics when omitted or empty. */
	reviewIds?: string[];
	/** Explicit report path; otherwise a timestamped file under `.pi/reviews`. */
	outputPath?: string;
	/** Tool the reviewing agent should call to present the finished report. */
	presentationToolName?: string;
	/** Directory inside the target repository; pi's working directory by default. */
	cwd?: string;
}

export interface PreparedReviewRequest {
	branch: string;
	reviewIds: string[];
	reviewInputLabel: string;
	reviewInputTitle: string;
	/** Report path as the reviewing agent should use it, relative to its cwd. */
	outputPath: string;
	prompt: string;
}

export type ReviewPresentationUnavailableReason = "no-ui" | "no-gui" | "open-failed";

export type PresentReviewResult =
	| {
		presented: true;
		markdownPath: string;
		htmlPath: string;
		message: string;
	}
	| {
		presented: false;
		reason: ReviewPresentationUnavailableReason;
		markdownPath: string;
		htmlPath?: string;
		message: string;
	};

type PrepareReviewSummary = {
	packet_path: string;
	review_output_display_path: string;
	branch: string;
	review_input_label: string;
	review_input_title: string;
	rubrics: string[];
};

type PresentReviewSummary = {
	markdown_path: string;
	html_path: string;
	opened: boolean;
	reason: string | null;
	message: string;
};

/** Run a reviewskill script and return its stdout, or throw its error message. */
async function runReviewScript(
	pi: ExtensionAPI,
	script: string,
	args: string[],
	cwd?: string,
): Promise<string> {
	let result: { code: number; stdout: string; stderr: string };
	try {
		result = await pi.exec(PYTHON, [script, ...args], cwd ? { cwd } : undefined);
	} catch (error) {
		throw new Error(`Could not run ${path.basename(script)} with ${PYTHON}: ${formatErrorMessage(error)}`);
	}
	if (result.code !== 0) {
		const detail = (result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`).replace(
			/^\w+\.py: error: /,
			"",
		);
		throw new Error(detail);
	}
	return result.stdout;
}

function parseScriptJson<T>(script: string, stdout: string): T {
	try {
		return JSON.parse(stdout) as T;
	} catch {
		throw new Error(`Could not parse JSON output from ${path.basename(script)}.`);
	}
}

/**
 * Directories of `review-*` prompt templates known to pi (user or project
 * prompts). They are offered to the engine as extra rubric directories so local
 * rubrics add to, or override, the ones bundled with the skill.
 */
export function getExtraRubricDirs(pi: ExtensionAPI): string[] {
	const dirs = new Set<string>();
	for (const command of pi.getCommands()) {
		if (command.source !== "prompt" || !command.name.startsWith(REVIEW_PREFIX)) continue;
		const templatePath =
			(command as { sourceInfo?: { path?: string } }).sourceInfo?.path ??
			(command as { path?: string }).path;
		if (templatePath) dirs.add(path.dirname(path.resolve(templatePath)));
	}
	return Array.from(dirs).sort();
}

function rubricDirArgs(pi: ExtensionAPI): string[] {
	return getExtraRubricDirs(pi).flatMap((dir) => ["--rubric-dir", dir]);
}

export async function loadReviewTypes(pi: ExtensionAPI): Promise<ReviewType[]> {
	const stdout = await runReviewScript(pi, PREPARE_REVIEW_SCRIPT, [
		"--list-rubrics",
		"--json",
		...rubricDirArgs(pi),
	]);
	return parseScriptJson<ReviewType[]>(PREPARE_REVIEW_SCRIPT, stdout);
}

export function restoreSelection(reviewTypes: ReviewType[], entries: SelectionEntry[]): Set<string> {
	const byId = new Set(reviewTypes.map((review) => review.id));
	let selectedIds: string[] | undefined;

	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === "review-config") {
			const data = entry.data as ReviewSelectionState | undefined;
			if (data?.selectedIds) {
				selectedIds = data.selectedIds;
			}
		}
	}

	return new Set(selectedIds?.filter((id) => byId.has(id)) ?? Array.from(byId));
}

export async function getCurrentBranch(pi: ExtensionAPI): Promise<string> {
	const result = await pi.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (result.code !== 0) return "HEAD";
	return result.stdout.trim() || "HEAD";
}

/** Translate a review scope into `prepare_review.py` arguments. */
export function scopeArgs(scope: ReviewScope): string[] {
	switch (scope.kind) {
		case "working-tree":
			return ["--scope", "working-tree"];
		case "repository":
			return ["--scope", "repository"];
		case "branch": {
			const base = scope.base.trim();
			if (!base) {
				throw new Error("Branch review requires a base ref.");
			}
			const head = scope.head?.trim();
			return ["--scope", "branch", "--base", base, ...(head ? ["--head", head] : [])];
		}
		case "pull-request": {
			const prRef = scope.prRef.trim();
			if (!prRef) {
				throw new Error("Pull-request review requires a PR ref.");
			}
			return ["--scope", "pull-request", "--pr", prRef];
		}
	}
}

export async function prepareReviewRequest(
	pi: ExtensionAPI,
	options: PrepareReviewRequestOptions,
): Promise<PreparedReviewRequest> {
	const reviewIds = (options.reviewIds ?? []).map((id) => id.trim()).filter(Boolean);
	const outputPath = options.outputPath?.trim();

	// The packet is handed to the agent inline, so it only needs a scratch file.
	const packetDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-review-packet-"));
	try {
		const stdout = await runReviewScript(
			pi,
			PREPARE_REVIEW_SCRIPT,
			[
				...scopeArgs(options.scope),
				...rubricDirArgs(pi),
				...(reviewIds.length > 0 ? ["--rubrics", reviewIds.join(",")] : []),
				...(outputPath ? ["--review-output", outputPath] : ["--review-dir", PI_REVIEW_DIR]),
				"--packet-path",
				path.join(packetDir, "packet.md"),
				...(options.cwd ? ["--cwd", options.cwd] : []),
				"--json",
			],
			options.cwd,
		);
		const summary = parseScriptJson<PrepareReviewSummary>(PREPARE_REVIEW_SCRIPT, stdout);
		const packet = await fs.readFile(summary.packet_path, "utf8");

		const presentationToolName = options.presentationToolName?.trim();
		const presentation = presentationToolName
			? `After writing the Markdown report, call \`${presentationToolName}\` with ` +
				`\`${summary.review_output_display_path}\` to present it in a browser when available. ` +
				"If presentation is unavailable, continue normally.\n\n"
			: "";

		return {
			branch: summary.branch,
			reviewIds: summary.rubrics,
			reviewInputLabel: summary.review_input_label,
			reviewInputTitle: summary.review_input_title,
			outputPath: summary.review_output_display_path,
			prompt: `Please perform the code review described in the packet below.\n\n${presentation}${packet}`,
		};
	} finally {
		await fs.rm(packetDir, { recursive: true, force: true });
	}
}

/**
 * Render the review Markdown to a sibling HTML file and open it in a browser
 * when the session has a UI and a graphical environment.
 */
export async function presentReviewMarkdown(
	pi: ExtensionAPI,
	options: {
		reviewPath: string;
		cwd?: string;
		hasUI?: boolean;
	},
): Promise<PresentReviewResult> {
	const trimmed = options.reviewPath.trim();
	if (!trimmed) {
		throw new Error("Review Markdown path is required.");
	}
	const markdownPath = path.resolve(options.cwd ?? process.cwd(), trimmed);

	if (options.hasUI === false) {
		return {
			presented: false,
			reason: "no-ui",
			markdownPath,
			message: "Review presentation skipped because this session has no interactive UI.",
		};
	}

	const stdout = await runReviewScript(pi, PRESENT_REVIEW_SCRIPT, [markdownPath, "--json"], options.cwd);
	const summary = parseScriptJson<PresentReviewSummary>(PRESENT_REVIEW_SCRIPT, stdout);
	if (summary.opened) {
		return {
			presented: true,
			markdownPath: summary.markdown_path,
			htmlPath: summary.html_path,
			message: `Opened review HTML in browser: ${summary.html_path}`,
		};
	}
	return {
		presented: false,
		reason: summary.reason === "no-gui" ? "no-gui" : "open-failed",
		markdownPath: summary.markdown_path,
		htmlPath: summary.html_path,
		message: `Review HTML was written, but the browser was not opened: ${summary.message}`,
	};
}

function formatErrorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

export async function checkGhAuth(pi: ExtensionAPI): Promise<boolean> {
	const result = await pi.exec("gh", ["auth", "status"]);
	return result.code === 0;
}

export async function listOpenPrs(pi: ExtensionAPI, limit = 30): Promise<PrInfo[]> {
	const result = await pi.exec("gh", [
		"pr",
		"list",
		"--state",
		"open",
		"--limit",
		String(limit),
		"--json",
		"number,title,author,headRefName,baseRefName,url,body,state",
	]);
	if (result.code !== 0) {
		throw new Error(result.stderr.trim() || "Failed to list pull requests");
	}
	const raw = JSON.parse(result.stdout) as Array<Omit<PrInfo, "author"> & { author: { login: string } }>;
	return raw.map((pr) => ({ ...pr, author: pr.author.login }));
}
