import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateTail,
	type TruncationResult,
} from "@mariozechner/pi-coding-agent";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const RUN_LIMIT = 20;

// Conclusions a user typically wants to triage. `gh run list --status` accepts
// only a single value, so we query each conclusion and merge results. Querying
// only "failure" silently drops cancelled/timed_out/startup_failure runs that
// are usually worth investigating (e.g. a long run cancelled because it got
// stuck, or a job that timed out).
const FAULT_CONCLUSIONS = [
	"failure",
	"cancelled",
	"timed_out",
	"startup_failure",
] as const;

interface RunSummary {
	databaseId?: number;
	id?: number;
	displayTitle?: string;
	workflowName?: string;
	headBranch?: string;
	event?: string;
	createdAt?: string;
	updatedAt?: string;
	conclusion?: string;
	headSha?: string;
}

interface RunDetails extends RunSummary {
	status?: string;
	url?: string;
	runAttempt?: number;
	runNumber?: number;
	repository?: {
		nameWithOwner?: string;
	};
}

interface JobSummary {
	id?: number;
	name?: string;
	status?: string;
	conclusion?: string;
	startedAt?: string;
	completedAt?: string;
	url?: string;
}

interface ArtifactInfo {
	name: string;
	sizeInBytes?: number;
	expired?: boolean;
}

interface RepoInfo {
	nameWithOwner?: string;
	url?: string;
}

interface LogSummary {
	text: string;
	truncation?: TruncationResult;
	fullLogPath?: string;
}

function getRunId(run: RunSummary): number | null {
	return run.databaseId ?? run.id ?? null;
}

function normalizeRepoName(value?: string): string | null {
	const trimmed = value?.trim();
	if (!trimmed) return null;
	const withoutProtocol = trimmed.replace(/^https?:\/\/github\.com\//, "");
	const withoutHost = withoutProtocol.replace(/^github\.com\//, "");
	const match = withoutHost.match(
		/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
	);
	return match ? `${match[1]}/${match[2]}` : null;
}

function parseGitHubRepoFromRemote(url: string): string | null {
	const trimmed = url.trim();
	const patterns = [
		/^git@github\.com:([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/,
		/^ssh:\/\/git@github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/,
		/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/,
		/^github\.com[:/]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/,
	];
	for (const pattern of patterns) {
		const match = trimmed.match(pattern);
		if (match) return `${match[1]}/${match[2]}`;
	}
	return null;
}

function addUniqueRepo(candidates: string[], repo: string | null): void {
	if (repo && !candidates.includes(repo)) candidates.push(repo);
}

async function getRemoteRepoCandidates(pi: ExtensionAPI, repoPath: string): Promise<string[]> {
	const remotes = await pi.exec("git", ["remote"], { cwd: repoPath });
	if (remotes.code !== 0) return [];

	const remoteNames = remotes.stdout
		.split("\n")
		.map((remote) => remote.trim())
		.filter(Boolean);
	const orderedRemoteNames = [
		...remoteNames.filter((remote) => remote === "upstream"),
		...remoteNames.filter((remote) => remote === "origin"),
		...remoteNames.filter((remote) => remote !== "upstream" && remote !== "origin"),
	];

	const candidates: string[] = [];
	for (const remote of orderedRemoteNames) {
		const url = await pi.exec("git", ["remote", "get-url", remote], { cwd: repoPath });
		if (url.code === 0) addUniqueRepo(candidates, parseGitHubRepoFromRemote(url.stdout));
	}
	return candidates;
}

async function viewRepo(
	pi: ExtensionAPI,
	repoPath: string,
	repoName?: string,
): Promise<{ info: RepoInfo | null; error?: string }> {
	const args = repoName
		? ["repo", "view", repoName, "--json", "nameWithOwner,url"]
		: ["repo", "view", "--json", "nameWithOwner,url"];
	const result = await pi.exec("gh", args, { cwd: repoPath });
	if (result.code !== 0) {
		return { info: null, error: result.stderr.trim() || result.stdout.trim() };
	}
	try {
		return { info: JSON.parse(result.stdout) as RepoInfo };
	} catch (error) {
		return { info: null, error: `Failed to parse gh repo view output: ${String(error)}` };
	}
}

function withRepo(args: string[], repoName: string | undefined): string[] {
	return repoName ? [...args, "--repo", repoName] : args;
}

function getJobId(job: JobSummary): number | null {
	return job.id ?? null;
}

function formatRunLabel(run: RunSummary): string {
	const id = getRunId(run);
	const labelParts = [
		id ? `#${id}` : "",
		run.workflowName ?? "workflow",
		run.displayTitle ? `— ${run.displayTitle}` : "",
		run.headBranch ? `(${run.headBranch})` : "",
		run.conclusion ? `[${run.conclusion}]` : "",
		run.event ? `[${run.event}]` : "",
		run.createdAt ? `@ ${run.createdAt}` : "",
	];
	return labelParts.filter(Boolean).join(" ");
}

function formatJobLabel(job: JobSummary): string {
	const id = getJobId(job);
	const statusParts = [job.status, job.conclusion].filter(Boolean).join("/");
	const labelParts = [
		id ? `#${id}` : "",
		job.name ?? "job",
		statusParts ? `[${statusParts}]` : "",
		job.startedAt ? `@ ${job.startedAt}` : "",
	];
	return labelParts.filter(Boolean).join(" ");
}

function formatArtifacts(artifacts: ArtifactInfo[]): string {
	if (artifacts.length === 0) return "(none)";
	return artifacts
		.map((artifact) => {
			const size =
				artifact.sizeInBytes !== undefined
					? formatSize(artifact.sizeInBytes)
					: "unknown size";
			const expired = artifact.expired ? "expired" : "active";
			return `- ${artifact.name} (${size}, ${expired})`;
		})
		.join("\n");
}

async function ensureRepoPath(
	pi: ExtensionAPI,
	cwd: string,
	inputPath?: string,
): Promise<string | null> {
	if (inputPath?.trim()) {
		const candidate = path.resolve(cwd, inputPath.trim());
		const result = await pi.exec("git", ["-C", candidate, "rev-parse", "--show-toplevel"]);
		if (result.code !== 0) {
			return null;
		}
		return result.stdout.trim() || candidate;
	}

	const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	if (result.code !== 0) return null;
	return result.stdout.trim();
}

async function promptForRepoPath(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<string | null> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const response = await ctx.ui.input("Repository path:", ctx.cwd);
		if (!response) return null;
		const candidate = path.resolve(ctx.cwd, response.trim());
		const result = await pi.exec("git", ["-C", candidate, "rev-parse", "--show-toplevel"]);
		if (result.code === 0) {
			return result.stdout.trim() || candidate;
		}
		ctx.ui.notify("That path is not a git repository.", "error");
	}
	return null;
}

async function ensureGhAuth(pi: ExtensionAPI, repoPath: string): Promise<boolean> {
	try {
		const result = await pi.exec("gh", ["auth", "status", "-h", "github.com"], {
			cwd: repoPath,
		});
		if (result.code !== 0) return false;
		const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
		if (combined.includes("not logged in") || combined.includes("not authenticated")) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

async function getRepoInfo(
	pi: ExtensionAPI,
	repoPath: string,
	requestedRepo?: string | null,
): Promise<RepoInfo | null> {
	if (requestedRepo) {
		// If the user explicitly named a repository, do not silently fall back to a
		// remote. Falling back can make the run picker show failures from a fork,
		// which is very confusing when comparing with `gh run list --repo ...`.
		const { info, error } = await viewRepo(pi, repoPath, requestedRepo);
		if (!info?.nameWithOwner && error) {
			throw new Error(
				`Unable to resolve GitHub repository '${requestedRepo}' with gh: ${error}`,
			);
		}
		return info;
	}

	const candidates: string[] = [];
	addUniqueRepo(candidates, normalizeRepoName(process.env.GH_REPO));
	for (const candidate of await getRemoteRepoCandidates(pi, repoPath)) {
		addUniqueRepo(candidates, candidate);
	}

	for (const candidate of candidates) {
		const { info } = await viewRepo(pi, repoPath, candidate);
		if (info?.nameWithOwner) return info;
	}

	return (await viewRepo(pi, repoPath)).info;
}

async function listFailedRuns(
	pi: ExtensionAPI,
	repoPath: string,
	repoName?: string,
): Promise<RunSummary[]> {
	const jsonFields =
		"databaseId,displayTitle,workflowName,headBranch,event,createdAt,updatedAt,conclusion,headSha";

	// `gh run list --status` only accepts a single conclusion, so fetch each
	// fault conclusion in parallel and merge. Tolerate partial failures so a
	// transient error for one conclusion does not hide the others; only throw if
	// every conclusion failed.
	const settled = await Promise.allSettled(
		FAULT_CONCLUSIONS.map((conclusion) =>
			pi
				.exec(
					"gh",
					withRepo(
						[
							"run",
							"list",
							"--status",
							conclusion,
							"--limit",
							String(RUN_LIMIT),
							"--json",
							jsonFields,
						],
						repoName,
					),
					{ cwd: repoPath },
				)
				.then((result) => {
					if (result.code !== 0) {
						throw new Error(
							result.stderr.trim() ||
								`Failed to list GitHub Actions runs with status ${conclusion}`,
						);
					}
					const data = JSON.parse(result.stdout) as RunSummary[];
					return Array.isArray(data) ? data.filter((run) => getRunId(run) !== null) : [];
				}),
		),
	);

	const errors: string[] = [];
	const seen = new Set<number>();
	const merged: RunSummary[] = [];
	for (const result of settled) {
		if (result.status === "fulfilled") {
			for (const run of result.value) {
				const id = getRunId(run);
				if (id !== null && !seen.has(id)) {
					seen.add(id);
					merged.push(run);
				}
			}
		} else {
			errors.push(String(result.reason));
		}
	}

	if (merged.length === 0 && errors.length > 0) {
		throw new Error(errors[0]);
	}

	merged.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
	return merged.slice(0, RUN_LIMIT);
}

async function getRunDetails(
	pi: ExtensionAPI,
	repoPath: string,
	runId: number,
	repoName?: string,
): Promise<RunDetails | null> {
	const result = await pi.exec(
		"gh",
		withRepo(
			[
				"run",
				"view",
				String(runId),
				"--json",
				"databaseId,displayTitle,workflowName,headBranch,event,createdAt,updatedAt,conclusion,headSha,status,url,runAttempt,runNumber",
			],
			repoName,
		),
		{ cwd: repoPath },
	);
	if (result.code !== 0) return null;
	try {
		return JSON.parse(result.stdout) as RunDetails;
	} catch {
		return null;
	}
}

async function listRunJobs(
	pi: ExtensionAPI,
	repoPath: string,
	repoName: string | undefined,
	runId: number,
): Promise<JobSummary[]> {
	if (!repoName) return [];
	const result = await pi.exec(
		"gh",
		["api", `repos/${repoName}/actions/runs/${runId}/jobs`],
		{ cwd: repoPath },
	);
	if (result.code !== 0) {
		throw new Error(result.stderr.trim() || "Failed to list GitHub Actions jobs");
	}
	try {
		const parsed = JSON.parse(result.stdout) as {
			jobs?: Array<{
				id?: number;
				name?: string;
				status?: string;
				conclusion?: string;
				started_at?: string;
				completed_at?: string;
				html_url?: string;
			}>;
		};
		if (!Array.isArray(parsed.jobs)) return [];
		return parsed.jobs.map((job) => ({
			id: job.id,
			name: job.name,
			status: job.status,
			conclusion: job.conclusion,
			startedAt: job.started_at,
			completedAt: job.completed_at,
			url: job.html_url,
		}));
	} catch {
		throw new Error("Failed to parse GitHub Actions job list");
	}
}

async function getRunLogs(
	pi: ExtensionAPI,
	repoPath: string,
	runId: number,
	jobId?: number,
	repoName?: string,
): Promise<string> {
	if (jobId) {
		const failed = await pi.exec(
			"gh",
			withRepo(["run", "view", "--job", String(jobId), "--log-failed"], repoName),
			{
				cwd: repoPath,
			},
		);
		if (failed.code === 0 && failed.stdout.trim()) {
			return failed.stdout;
		}

		const full = await pi.exec(
			"gh",
			withRepo(["run", "view", "--job", String(jobId), "--log"], repoName),
			{
				cwd: repoPath,
			},
		);
		if (full.code !== 0) {
			throw new Error(full.stderr.trim() || "Failed to fetch GitHub Actions job logs");
		}
		return full.stdout;
	}

	const failed = await pi.exec(
		"gh",
		withRepo(["run", "view", String(runId), "--log-failed"], repoName),
		{
			cwd: repoPath,
		},
	);
	if (failed.code === 0 && failed.stdout.trim()) {
		return failed.stdout;
	}

	const full = await pi.exec(
		"gh",
		withRepo(["run", "view", String(runId), "--log"], repoName),
		{
			cwd: repoPath,
		},
	);
	if (full.code !== 0) {
		throw new Error(full.stderr.trim() || "Failed to fetch GitHub Actions logs");
	}
	return full.stdout;
}

async function getArtifacts(
	pi: ExtensionAPI,
	repoPath: string,
	repoName?: string,
	runId?: number,
): Promise<ArtifactInfo[]> {
	if (!runId) return [];
	const direct = await pi.exec(
		"gh",
		withRepo(["run", "view", String(runId), "--json", "artifacts"], repoName),
		{
			cwd: repoPath,
		},
	);
	if (direct.code === 0) {
		try {
			const data = JSON.parse(direct.stdout) as { artifacts?: ArtifactInfo[] };
			if (Array.isArray(data.artifacts)) return data.artifacts;
		} catch {
			// fall through to API
		}
	}
	if (!repoName) return [];
	const api = await pi.exec(
		"gh",
		["api", `repos/${repoName}/actions/runs/${runId}/artifacts`],
		{ cwd: repoPath },
	);
	if (api.code !== 0) return [];
	try {
		const parsed = JSON.parse(api.stdout) as {
			artifacts?: Array<{ name: string; size_in_bytes?: number; expired?: boolean }>;
		};
		if (!Array.isArray(parsed.artifacts)) return [];
		return parsed.artifacts.map((artifact) => ({
			name: artifact.name,
			sizeInBytes: artifact.size_in_bytes,
			expired: artifact.expired,
		}));
	} catch {
		return [];
	}
}

async function downloadArtifacts(
	pi: ExtensionAPI,
	repoPath: string,
	runId: number,
	artifacts: ArtifactInfo[],
	repoName?: string,
): Promise<{ directory?: string; error?: string }> {
	if (artifacts.length === 0) return {};
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), `pi-gh-faults-${runId}-`));
	const result = await pi.exec(
		"gh",
		withRepo(["run", "download", String(runId), "--dir", dir], repoName),
		{ cwd: repoPath },
	);
	if (result.code !== 0) {
		return { directory: dir, error: result.stderr.trim() || "Failed to download artifacts" };
	}
	return { directory: dir };
}

async function summarizeLogs(runId: number, logs: string): Promise<LogSummary> {
	const truncation = truncateTail(logs, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});

	let text = truncation.content || "(no log output)";
	let fullLogPath: string | undefined;

	if (truncation.truncated) {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `pi-gh-faults-log-${runId}-`));
		fullLogPath = path.join(tempDir, "run.log");
		await fs.writeFile(fullLogPath, logs);
		text +=
			"\n\n[Log truncated: showing " +
			`${truncation.outputLines} of ${truncation.totalLines} lines ` +
			`(${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). ` +
			`Full log saved to: ${fullLogPath}]`;
	}

	return { text, truncation: truncation.truncated ? truncation : undefined, fullLogPath };
}

function buildPrompt(options: {
	repo: RepoInfo | null;
	run: RunSummary;
	details: RunDetails | null;
	job?: JobSummary | null;
	logs: LogSummary;
	artifacts: ArtifactInfo[];
	artifactsDir?: string;
	artifactError?: string;
}): string {
	const runId = getRunId(options.run);
	const details = options.details;
	const repoName = options.repo?.nameWithOwner ?? "unknown repo";
	const workflowName = details?.workflowName ?? options.run.workflowName;
	const displayTitle = details?.displayTitle ?? options.run.displayTitle;
	const conclusion = details?.conclusion ?? options.run.conclusion;
	const event = details?.event ?? options.run.event;
	const headBranch = details?.headBranch ?? options.run.headBranch;
	const headSha = details?.headSha ?? options.run.headSha;
	const createdAt = details?.createdAt ?? options.run.createdAt;
	const updatedAt = details?.updatedAt ?? options.run.updatedAt;
	const job = options.job ?? null;
	const jobId = job ? getJobId(job) : null;
	const jobLabel = job?.name ?? (jobId ? `job #${jobId}` : "selected job");

	const metadata = [
		`Repository: ${repoName}`,
		runId ? `Run ID: ${runId}` : "",
		workflowName ? `Workflow: ${workflowName}` : "",
		displayTitle ? `Title: ${displayTitle}` : "",
		details?.status ? `Status: ${details.status}` : "",
		conclusion ? `Conclusion: ${conclusion}` : "",
		event ? `Event: ${event}` : "",
		headBranch ? `Branch: ${headBranch}` : "",
		headSha ? `SHA: ${headSha}` : "",
		createdAt ? `Created: ${createdAt}` : "",
		updatedAt ? `Updated: ${updatedAt}` : "",
		details?.url ? `Run URL: ${details.url}` : "",
		jobId ? `Job ID: ${jobId}` : "",
		job?.name ? `Job: ${job.name}` : "",
		job?.status ? `Job Status: ${job.status}` : "",
		job?.conclusion ? `Job Conclusion: ${job.conclusion}` : "",
		job?.startedAt ? `Job Started: ${job.startedAt}` : "",
		job?.completedAt ? `Job Completed: ${job.completedAt}` : "",
		job?.url ? `Job URL: ${job.url}` : "",
	].filter(Boolean);

	const artifactSection = [
		"Artifacts:",
		formatArtifacts(options.artifacts),
		options.artifactsDir ? `Artifacts downloaded to: ${options.artifactsDir}` : "",
		options.artifactError ? `Artifact download error: ${options.artifactError}` : "",
	]
		.filter(Boolean)
		.join("\n");

	const logLabel = job
		? `Logs for ${jobLabel} (failed steps where available):`
		: "Logs (failed steps where available):";

	return (
		"Please analyze this GitHub Actions failure. Provide a clear root-cause analysis with evidence, " +
		"then list practical options for fixing (short-term and long-term). " +
		"Do not make changes unless I ask, but it is okay (and often necessary) to run read-only " +
		"inspection commands to retrieve additional evidence such as raw logs and workflow files. " +
		"If more info is needed, say what to gather.\n\n" +
		metadata.join("\n") +
		"\n\n" +
		artifactSection +
		"\n\n" +
		logLabel +
		"\n```text\n" +
		options.logs.text +
		"\n```\n"
	);
}

export default function ghActionFaultsExtension(pi: ExtensionAPI) {
	pi.registerCommand("gh-faults", {
		description: "Inspect failed GitHub Actions runs and summarize root cause",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				return;
			}

			ctx.ui.setStatus("gh-faults", "Checking repository…");
			try {
				let requestedRepo = normalizeRepoName(args);
				let repoPath: string | null;
				if (requestedRepo && args?.trim()) {
					const explicitPath = await ensureRepoPath(pi, ctx.cwd, args);
					if (explicitPath) {
						repoPath = explicitPath;
						requestedRepo = null;
					} else {
						repoPath = await ensureRepoPath(pi, ctx.cwd);
					}
				} else {
					repoPath = await ensureRepoPath(pi, ctx.cwd, args);
				}
				if (!repoPath) {
					repoPath = await promptForRepoPath(pi, ctx);
				}
				if (!repoPath) {
					ctx.ui.setStatus("gh-faults", undefined);
					return;
				}

				const authOk = await ensureGhAuth(pi, repoPath);
				if (!authOk) {
					ctx.ui.setStatus("gh-faults", undefined);
					ctx.ui.notify("GitHub CLI not authenticated. Run 'gh auth login' and retry.", "error");
					return;
				}

				ctx.ui.setStatus("gh-faults", "Loading repository info…");
				const repoInfo = await getRepoInfo(pi, repoPath, requestedRepo);
				if (!repoInfo?.nameWithOwner) {
					ctx.ui.setStatus("gh-faults", undefined);
					ctx.ui.notify("Unable to resolve GitHub repository. Is this a GitHub repo?", "error");
					return;
				}

				ctx.ui.setStatus("gh-faults", "Fetching failed runs…");
				const runs = await listFailedRuns(pi, repoPath, repoInfo.nameWithOwner);
				if (runs.length === 0) {
					ctx.ui.setStatus("gh-faults", undefined);
					ctx.ui.notify("No failed runs found.", "info");
					return;
				}

				const runLabels = runs.map(formatRunLabel);
				ctx.ui.setStatus("gh-faults", undefined);
				const selectedLabel = await ctx.ui.select("Select a failed run:", runLabels);
				if (!selectedLabel) return;

				const runIndex = runLabels.indexOf(selectedLabel);
				const selectedRun = runs[runIndex];
				const runId = selectedRun ? getRunId(selectedRun) : null;
				if (!selectedRun || !runId) {
					ctx.ui.notify("Unable to resolve selected run.", "error");
					return;
				}

				ctx.ui.setStatus("gh-faults", "Fetching run details…");
				const runDetails = await getRunDetails(pi, repoPath, runId, repoInfo.nameWithOwner);

				ctx.ui.setStatus("gh-faults", "Fetching jobs…");
				const jobs = await listRunJobs(pi, repoPath, repoInfo.nameWithOwner, runId);
				if (jobs.length === 0) {
					ctx.ui.setStatus("gh-faults", undefined);
					ctx.ui.notify("No jobs found for the selected run.", "error");
					return;
				}

				const jobLabels = jobs.map(formatJobLabel);
				const runLogOption = "Entire run (all failed steps)";
				ctx.ui.setStatus("gh-faults", undefined);
				const selectedJobLabel = await ctx.ui.select(
					"Select a job to analyze:",
					[runLogOption, ...jobLabels],
				);
				if (!selectedJobLabel) return;

				let selectedJob: JobSummary | null = null;
				let selectedJobId: number | null = null;
				if (selectedJobLabel !== runLogOption) {
					const jobIndex = jobLabels.indexOf(selectedJobLabel);
					selectedJob = jobs[jobIndex];
					selectedJobId = selectedJob ? getJobId(selectedJob) : null;
					if (!selectedJob || !selectedJobId) {
						ctx.ui.notify("Unable to resolve selected job.", "error");
						return;
					}
				}

				ctx.ui.setStatus(
					"gh-faults",
					selectedJob ? "Fetching job logs…" : "Fetching logs…",
				);
				const logs = await getRunLogs(
					pi,
					repoPath,
					runId,
					selectedJobId ?? undefined,
					repoInfo.nameWithOwner,
				);
				const logSummary = await summarizeLogs(selectedJobId ?? runId, logs);

				ctx.ui.setStatus("gh-faults", "Checking artifacts…");
				const artifacts = await getArtifacts(pi, repoPath, repoInfo.nameWithOwner, runId);
				let artifactsDir: string | undefined;
				let artifactError: string | undefined;
				if (artifacts.length > 0) {
					ctx.ui.setStatus("gh-faults", "Downloading artifacts…");
					const download = await downloadArtifacts(
						pi,
						repoPath,
						runId,
						artifacts,
						repoInfo.nameWithOwner,
					);
					artifactsDir = download.directory;
					artifactError = download.error;
				}

				ctx.ui.setStatus("gh-faults", undefined);

				const prompt = buildPrompt({
					repo: repoInfo,
					run: selectedRun,
					details: runDetails,
					job: selectedJob,
					logs: logSummary,
					artifacts,
					artifactsDir,
					artifactError,
				});

				pi.sendUserMessage(prompt);
			} catch (error) {
				ctx.ui.setStatus("gh-faults", undefined);
				ctx.ui.notify(`Failed to inspect GitHub Actions runs: ${String(error)}`, "error");
			}
		},
	});
}
