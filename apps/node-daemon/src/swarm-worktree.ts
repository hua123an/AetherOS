import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { dataDir } from "./paths.js";

/**
 * Worktree isolation for swarm lanes.
 *
 * A lane used to edit the coordinator's checkout directly, so two workers could race on the same
 * file and the user had no single place to review the result. Every lane now gets its own Git
 * worktree and branch; the diff becomes a reviewable artifact that is adopted or discarded as a
 * whole. Non-Git workspaces keep the old shared-cwd behaviour and say so.
 */

export type SwarmWorktreeInfo = {
	name: string;
	branch: string;
	path: string;
	baseCwd: string;
	startPoint: string;
	shared: boolean;
	dirty: number;
	insertions: number;
	deletions: number;
	ahead: number;
};

/** One accepted lane: the durable answer to "who changed what, and where did it land". */
export type SwarmAdoption = {
	at: string;
	lane: string;
	coordinator: string;
	branch: string;
	baseCwd: string;
	commit: string;
	subject: string;
	files: number;
	insertions: number;
	deletions: number;
};

type WorktreeRecord = {
	name: string;
	branch: string;
	path: string;
	baseCwd: string;
	startPoint: string;
	createdAt: string;
};

const root = (coordinator: string) => join(dataDir, "swarm", "worktrees", coordinator);
const indexPath = (coordinator: string) => join(root(coordinator), "index.json");

function git(cwd: string, args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
	return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
}

function slug(value: string): string {
	return value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "member";
}

async function readIndex(coordinator: string): Promise<Record<string, WorktreeRecord>> {
	try {
		const parsed: unknown = JSON.parse(await readFile(indexPath(coordinator), "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, WorktreeRecord>;
	} catch { /* no lanes isolated yet */ }
	return {};
}

async function writeIndex(coordinator: string, index: Record<string, WorktreeRecord>): Promise<void> {
	await mkdir(root(coordinator), { recursive: true, mode: 0o700 });
	await writeFile(indexPath(coordinator), `${JSON.stringify(index, null, 2)}\n`, "utf8");
}

const adoptionsPath = (coordinator: string) => join(root(coordinator), "adoptions.json");
const MAX_ADOPTIONS = 50;

async function readAdoptions(coordinator: string): Promise<SwarmAdoption[]> {
	try {
		const parsed: unknown = JSON.parse(await readFile(adoptionsPath(coordinator), "utf8"));
		if (Array.isArray(parsed)) return parsed as SwarmAdoption[];
	} catch { /* no adoption has been recorded yet */ }
	return [];
}

async function appendAdoption(coordinator: string, entry: SwarmAdoption): Promise<void> {
	const existing = await readAdoptions(coordinator);
	await writeFile(adoptionsPath(coordinator), `${JSON.stringify([entry, ...existing].slice(0, MAX_ADOPTIONS), null, 2)}\n`, "utf8");
}

function parseShortstat(text: string): { files: number; insertions: number; deletions: number } {
	const files = Number(/(\d+) files? changed/.exec(text)?.[1] ?? 0);
	const insertions = Number(/(\d+) insertions?\(\+\)/.exec(text)?.[1] ?? 0);
	const deletions = Number(/(\d+) deletions?\(-\)/.exec(text)?.[1] ?? 0);
	return { files, insertions, deletions };
}

function isGitWorktree(cwd: string): boolean {
	return git(cwd, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
}

function statusOf(record: WorktreeRecord): Omit<SwarmWorktreeInfo, "name" | "branch" | "path" | "baseCwd" | "startPoint" | "shared"> {
	if (!existsSync(record.path)) return { dirty: 0, insertions: 0, deletions: 0, ahead: 0 };
	const dirty = git(record.path, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).length;
	let insertions = 0;
	let deletions = 0;
	for (const line of git(record.path, ["diff", "--numstat", record.startPoint, "--"]).stdout.split("\n")) {
		const [added, removed] = line.split("\t");
		if (!added || !removed) continue;
		insertions += Number(added) || 0;
		deletions += Number(removed) || 0;
	}
	const ahead = Number(git(record.path, ["rev-list", "--count", `${record.startPoint}..HEAD`]).stdout.trim() || "0");
	return { dirty, insertions, deletions, ahead: Number.isFinite(ahead) ? ahead : 0 };
}

/**
 * Give one lane its own branch. Idempotent: a respawned member reuses the worktree it already has,
 * so its history (and any reviewable diff) survives a daemon restart.
 */
export async function allocateSwarmWorktree(input: {
	coordinator: string;
	name: string;
	baseCwd: string;
}): Promise<{ path: string; branch: string; shared: boolean; reason?: string }> {
	const { coordinator, name, baseCwd } = input;
	if (!existsSync(baseCwd) || !isGitWorktree(baseCwd)) {
		return { path: baseCwd, branch: "", shared: true, reason: "工作区不是 Git 仓库，泳道与原工作区共享目录" };
	}
	const index = await readIndex(coordinator);
	const existing = index[name];
	if (existing && existsSync(existing.path)) return { path: existing.path, branch: existing.branch, shared: false };

	const topLevel = git(baseCwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || baseCwd;
	const branchName = git(topLevel, ["branch", "--show-current"]).stdout.trim();
	const startPoint = branchName || git(topLevel, ["rev-parse", "HEAD"]).stdout.trim();
	if (!startPoint) throw new Error("无法确定工作区的 Git 起点");

	const laneSlug = slug(name);
	const branch = `swarm/${coordinator.slice(0, 8)}-${laneSlug}`;
	const path = join(root(coordinator), laneSlug);
	await mkdir(root(coordinator), { recursive: true, mode: 0o700 });

	const alreadyIsolated = existsSync(join(path, ".git")) && git(path, ["branch", "--show-current"]).stdout.trim() === branch;
	if (!alreadyIsolated) {
		if (existsSync(path)) await rm(path, { recursive: true, force: true });
		const hasBranch = git(topLevel, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
		const created = hasBranch
			? git(topLevel, ["worktree", "add", path, branch], 120_000)
			: git(topLevel, ["worktree", "add", "-b", branch, path, startPoint], 120_000);
		if (!created.ok) throw new Error(`无法创建隔离 worktree：${created.stderr.trim() || created.stdout.trim()}`);
	}

	const record: WorktreeRecord = { name, branch, path, baseCwd: topLevel, startPoint, createdAt: existing?.createdAt ?? new Date().toISOString() };
	index[name] = record;
	await writeIndex(coordinator, index);
	return { path, branch, shared: false };
}

export async function listSwarmWorktrees(coordinator: string): Promise<Record<string, SwarmWorktreeInfo>> {
	const index = await readIndex(coordinator);
	const result: Record<string, SwarmWorktreeInfo> = {};
	for (const [name, record] of Object.entries(index)) {
		result[name] = {
			name,
			branch: record.branch,
			path: record.path,
			baseCwd: record.baseCwd,
			startPoint: record.startPoint,
			shared: false,
			...statusOf(record),
		};
	}
	return result;
}

/** Commit what the lane left uncommitted, so an adopt is always a single reviewable merge. */
function checkpoint(record: WorktreeRecord): void {
	if (!existsSync(record.path)) throw new Error("泳道 worktree 已不存在");
	git(record.path, ["add", "-A"]);
	if (!git(record.path, ["diff", "--cached", "--name-only"]).stdout.trim()) return;
	const commit = git(record.path, [
		"-c", "user.name=AetherOS", "-c", "user.email=aetheros@localhost", "-c", "core.hooksPath=/dev/null",
		"commit", "-m", `swarm: ${record.name} checkpoint`,
	]);
	if (!commit.ok) throw new Error(`无法提交泳道变更：${commit.stderr.trim()}`);
}

/** Merge one lane back into the checkout it was branched from. Conflicts are reported, not forced. */
export async function adoptSwarmWorktree(coordinator: string, name: string): Promise<{ ok: boolean; message: string }> {
	const record = (await readIndex(coordinator))[name];
	if (!record) return { ok: false, message: "这条泳道没有隔离 worktree，改动直接发生在原工作区" };
	try {
		checkpoint(record);
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	// Measure the lane against its fork point *before* merging: once the merge lands, the base
	// branch has moved and that comparison would be empty.
	const stat = parseShortstat(git(record.baseCwd, ["diff", "--shortstat", record.startPoint, record.branch]).stdout.trim());
	const merge = git(record.baseCwd, [
		"-c", "user.name=AetherOS", "-c", "user.email=aetheros@localhost",
		"merge", "--no-ff", "--no-edit", record.branch,
	], 120_000);
	if (!merge.ok) {
		git(record.baseCwd, ["merge", "--abort"]);
		return { ok: false, message: `合并 ${record.branch} 失败（原工作区可能有冲突或未提交的改动）：${merge.stderr.trim() || merge.stdout.trim()}` };
	}
	// The merge is now a fact in the base checkout. Record it once, with the commit it produced:
	// a lane's work must be reviewable after the worktree is gone.
	const commit = git(record.baseCwd, ["rev-parse", "HEAD"]).stdout.trim();
	const subject = git(record.baseCwd, ["log", "-1", "--pretty=%s"]).stdout.trim();
	try {
		await appendAdoption(coordinator, {
			at: new Date().toISOString(),
			lane: record.name,
			coordinator: coordinator.slice(0, 8),
			branch: record.branch,
			baseCwd: record.baseCwd,
			commit,
			subject,
			...stat,
		});
	} catch (error) {
		// Losing the receipt must not turn a successful merge into a failure.
		console.warn(`[swarm] unable to record adoption of ${record.branch}: ${error instanceof Error ? error.message : String(error)}`);
	}
	// Clean up the merged temporary worktree & branch so swarm lanes do not linger on disk.
	try {
		await discardSwarmWorktree(coordinator, name);
	} catch (error) {
		console.warn(`[swarm] merged ${record.branch} but worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	return { ok: true, message: `已合并 ${record.branch} → ${commit.slice(0, 7)} · ${stat.files} 文件 +${stat.insertions} −${stat.deletions}` };
}

/** Throw the lane's work away: the worktree and its branch are both removed. */
export async function discardSwarmWorktree(coordinator: string, name: string): Promise<{ ok: boolean; message: string }> {
	const index = await readIndex(coordinator);
	const record = index[name];
	if (!record) return { ok: false, message: "这条泳道没有隔离 worktree" };
	if (existsSync(record.path)) git(record.baseCwd, ["worktree", "remove", "--force", record.path], 120_000);
	if (existsSync(record.path)) await rm(record.path, { recursive: true, force: true });
	git(record.baseCwd, ["worktree", "prune"]);
	git(record.baseCwd, ["branch", "-D", record.branch]);
	delete index[name];
	await writeIndex(coordinator, index);
	return { ok: true, message: `已丢弃 ${record.branch}` };
}

/** Recent adoptions across every swarm, newest first: what the inbox shows as a receipt. */
export async function listSwarmAdoptions(limit = 20): Promise<{ adoptions: SwarmAdoption[] }> {
	const base = join(dataDir, "swarm", "worktrees");
	let coordinators: string[] = [];
	try {
		coordinators = (await readdir(base, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch { return { adoptions: [] }; }
	const rows = (await Promise.all(coordinators.map((coordinator) => readAdoptions(coordinator)))).flat();
	rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
	return { adoptions: rows.slice(0, Math.max(1, limit)) };
}
