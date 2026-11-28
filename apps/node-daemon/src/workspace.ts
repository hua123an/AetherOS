import { existsSync, mkdirSync } from "node:fs";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { execFile, spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { dataDir } from "./paths.js";

const ignoredDirectories = new Set([".git", "node_modules", "target", "dist", "build", ".next", ".turbo"]);
const MAX_FILES = 1500;
const MAX_SYMBOL_FILE_BYTES = 1024 * 1024;
const codeTextIndexes = new Map<string, Array<{ path: string; line: number; text: string }>>();

export async function indexWorkspaceCode(cwd: string, maxFiles = 1500): Promise<Record<string, unknown>> {
	const started = Date.now();
	const root = await realpath(resolve(cwd));
	const summary = await getWorkspaceSummary(root);
	const limit = Math.max(1, Math.min(MAX_FILES, Math.trunc(maxFiles)));
	const index: Array<{ path: string; line: number; text: string }> = [];
	let filesIndexed = 0;
	for (const path of summary.files.slice(0, limit)) {
		try {
			const target = join(root, path);
			if ((await stat(target)).size > MAX_SYMBOL_FILE_BYTES) continue;
			const lines = (await readFile(target, "utf8")).split(/\r?\n/);
			filesIndexed += 1;
			for (let i = 0; i < lines.length; i += 1) index.push({ path, line: i + 1, text: lines[i]!.slice(0, 2000) });
		} catch { /* skip generated, binary, and unreadable files */ }
	}
	codeTextIndexes.set(root, index);
	return { indexed: true, files: filesIndexed, chunks: index.length, duration_ms: Date.now() - started, truncated: summary.truncated || summary.files.length > limit };
}

export async function searchWorkspaceCode(cwd: string, query: string, limit = 5): Promise<Record<string, unknown>> {
	const root = await realpath(resolve(cwd));
	if (!query.trim()) return { query, hits: [] };
	let index = codeTextIndexes.get(root);
	if (!index) { await indexWorkspaceCode(root); index = codeTextIndexes.get(root) ?? []; }
	const needle = query.toLocaleLowerCase();
	const cap = Math.max(1, Math.min(100, Math.trunc(limit)));
	const hits: Array<{ path: string; line: number; text: string; score: number }> = [];
	for (const entry of index) {
		const at = entry.text.toLocaleLowerCase().indexOf(needle);
		if (at < 0) continue;
		hits.push({ path: entry.path, line: entry.line, text: entry.text.slice(Math.max(0, at - 100), Math.min(entry.text.length, at + needle.length + 180)), score: Math.max(1, entry.text.toLocaleLowerCase().split(needle).length - 1) });
		if (hits.length >= cap) break;
	}
	return { query, hits };
}

export async function getRepositoryMap(cwd: string, maxDepth = 4, maxChars = 5000): Promise<Record<string, unknown>> {
	const summary = await getWorkspaceSummary(cwd);
	const depth = Math.max(1, Math.min(12, Math.trunc(maxDepth)));
	const cap = Math.max(200, Math.min(50_000, Math.trunc(maxChars)));
	const lines: string[] = [];
	for (const path of summary.files) {
		const parts = path.split(/[\\/]/).slice(0, depth);
		const line = "  ".repeat(Math.max(0, parts.length - 1)) + parts.at(-1);
		if (lines.join("\n").length + line.length + 1 > cap) break;
		lines.push(line);
	}
	return { repo_map: lines.join("\n"), files: summary.fileCount, truncated: summary.truncated || lines.length < summary.files.length };
}

/**
 * Dedicated neutral workspace for general (non-project) chat conversations.
 * Ensures normal chats never accidentally inherit or modify an unrelated user project.
 */
export function defaultChatWorkspacePath(): string {
	const dir = join(dataDir, "workspace");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/** Resolve the default workspace without inheriting Electron's package cwd. */
export function defaultWorkspacePath(): string {
	const configured = process.env.AETHER_WORKSPACE?.trim();
	if (configured && existsSync(configured)) return resolve(configured);
	let candidate = resolve(process.cwd());
	for (;;) {
		if (existsSync(join(candidate, ".git")) || (existsSync(join(candidate, "AGENTS.md")) && existsSync(join(candidate, "package.json")))) return candidate;
		const parent = dirname(candidate);
		if (parent === candidate) break;
		candidate = parent;
	}
	return homedir();
}

export async function getWorkspaceSummary(input: string): Promise<{ fileCount: number; files: string[]; truncated: boolean }> {
	const root = resolve(input);
	const files: string[] = [];
	let truncated = false;
	const visit = async (directory: string): Promise<void> => {
		if (truncated) return;
		let entries;
		try { entries = await readdir(directory, { withFileTypes: true }); }
		catch { return; }
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!ignoredDirectories.has(entry.name) && !entry.name.startsWith(".")) await visit(resolve(directory, entry.name));
			} else if (entry.isFile()) {
				files.push(relative(root, resolve(directory, entry.name)));
				if (files.length >= MAX_FILES) { truncated = true; break; }
			}
		}
	};
	await visit(root);
	files.sort((a, b) => a.localeCompare(b));
	return { fileCount: files.length, files, truncated };
}

export function getGitStatus(cwd: string): Record<string, unknown> {
	const result = spawnSync("git", ["status", "--porcelain=v1", "--branch"], {
		cwd: resolve(cwd), encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024,
	});
	if (result.error || result.status !== 0) return { isRepo: false, branch: "", ahead: 0, behind: 0, files: [] };
	return parseGitStatus(result.stdout);
}

const execGit = promisify(execFile);

export async function getGitStatusAsync(cwd: string): Promise<Record<string, unknown>> {
	try {
		const { stdout } = await execGit("git", ["status", "--porcelain=v1", "--branch"], { cwd: resolve(cwd), encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
		return parseGitStatus(stdout);
	} catch {
		return { isRepo: false, branch: "", ahead: 0, behind: 0, files: [] };
	}
}

function parseGitStatus(stdout: string): Record<string, unknown> {
	const lines = stdout.split(/\r?\n/).filter(Boolean);
	const header = lines.shift() ?? "";
	const branchMatch = /^## ([^ .]+|HEAD)(?:\.\.\.(\S+))?(?: \[ahead (\d+)(?:, behind (\d+))?\])?/.exec(header);
	const files = lines.map((line) => {
		const x = line[0] ?? " ", y = line[1] ?? " ";
		const rawPath = line.slice(3);
		const status = x === "?" ? "untracked" : x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D") ? "conflicted"
			: x === "R" || y === "R" ? "renamed" : x === "D" || y === "D" ? "deleted" : x === "A" || y === "A" ? "added" : "modified";
		return { path: rawPath.includes(" -> ") ? rawPath.split(" -> ").at(-1) : rawPath, status, staged: x !== " " && x !== "?", ...(rawPath.includes(" -> ") ? { oldPath: rawPath.split(" -> ")[0] } : {}) };
	});
	return { isRepo: true, branch: branchMatch?.[1] ?? "", ...(branchMatch?.[2] ? { upstream: branchMatch[2] } : {}), ahead: Number(branchMatch?.[3] ?? 0), behind: Number(branchMatch?.[4] ?? 0), files };
}

function git(cwd: string, args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", args, { cwd: resolve(cwd), encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 });
	return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
}

function safeGitPaths(value: unknown): string[] {
	const paths = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
	if (paths.length === 0) throw new Error("No paths selected");
	for (const path of paths) {
		if (!path.trim() || path === "." || path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === ".." || part === "")) {
			throw new Error(`Invalid Git path: ${path}`);
		}
	}
	return paths;
}

export function gitOperation(name: string, input: Record<string, unknown>): Record<string, unknown> {
	const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : defaultWorkspacePath();
	const paths = () => safeGitPaths(input.paths ?? (typeof input.path === "string" ? [input.path] : []));
	const result = (args: string[], timeout?: number) => git(cwd, args, timeout);
	switch (name) {
		case "git_diff": {
			const file = typeof input.path === "string" ? safeGitPaths([input.path]) : [];
			const out = result(["--literal-pathspecs", "diff", ...(input.staged === true ? ["--cached"] : []), "--", ...file]);
			return { diff: out.stdout, ...(!out.ok ? { error: out.stderr } : {}) };
		}
		case "git_stage": {
		const selected = input.all === true || !Array.isArray(input.paths) && typeof input.path !== "string" ? ["."] : paths();
			const out = result(["--literal-pathspecs", "add", "--", ...selected]);
			return { ok: out.ok, ...(!out.ok ? { error: out.stderr } : {}) };
		}
		case "git_unstage": {
			const selected = input.all === true || !Array.isArray(input.paths) && typeof input.path !== "string" ? ["."] : paths();
			const out = result(["--literal-pathspecs", "restore", "--staged", "--", ...selected]);
			return { ok: out.ok, ...(!out.ok ? { error: out.stderr } : {}) };
		}
		case "git_discard": {
			const selected = paths();
			for (const path of selected) {
				const tracked = result(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path]);
				const discarded = tracked.ok
					? result(["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", path])
					: result(["--literal-pathspecs", "clean", "-fd", "--", path]);
				if (!discarded.ok) return { ok: false, success: false, error: discarded.stderr };
			}
			return { ok: true, success: true };
		}
		case "git_commit": {
			const message = typeof input.message === "string" ? input.message.trim() : "";
			if (!message) return { ok: false, error: "Commit message is required" };
			if (input.stageAll === true) {
				const staged = result(["add", "-A"]);
				if (!staged.ok) return { ok: false, error: staged.stderr };
			}
			const out = result(["commit", "-m", message], 120_000);
			return { ok: out.ok, output: out.stdout, ...(!out.ok ? { error: out.stderr } : {}) };
		}
		case "git_branches": {
			const out = result(["branch", "--format=%(HEAD)%09%(refname:short)"]);
			if (!out.ok) return { current: "", branches: [], error: out.stderr };
			const branches = out.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
				const [head, branch] = line.split("\t");
				return { name: branch ?? "", current: head === "*" };
			});
			return { current: branches.find((branch) => branch.current)?.name ?? "", branches };
		}
		case "git_checkout": {
			const branch = typeof input.branch === "string" ? input.branch.trim() : "";
			if (!branch || branch.startsWith("-") || branch.includes("..") || branch.startsWith("/") || branch.endsWith("/")) throw new Error("Invalid branch name");
			const out = result(["switch", ...(input.create === true ? ["-c"] : []), branch]);
			return { ok: out.ok, ...(out.ok ? { currentBranch: branch } : { error: out.stderr }) };
		}
		case "git_sync": {
			const action = input.action;
			const commands = action === "pull" ? [["pull"]] : action === "push" ? [["push"]] : action === "sync" ? [["pull"], ["push"]] : [];
			if (!commands.length) throw new Error("Unsupported Git sync action");
			const outputs: string[] = [];
			for (const args of commands) { const out = result(args, 120_000); outputs.push(out.stdout); if (!out.ok) return { ok: false, output: outputs.join("\n"), error: out.stderr }; }
			return { ok: true, output: outputs.join("\n") };
		}
		case "git_init": {
			const out = result(["init"]);
			return { ok: out.ok, output: out.stdout, ...(!out.ok ? { error: out.stderr } : {}) };
		}
		case "git_resolve_conflict": {
			const [path] = safeGitPaths(typeof input.path === "string" ? [input.path] : []);
			if (input.strategy !== "ours" && input.strategy !== "theirs") throw new Error("Invalid conflict strategy");
			const out = result(["checkout", `--${input.strategy}`, "--", path]);
			if (!out.ok) return { ok: false, error: out.stderr };
			const added = result(["add", "--", path]);
			return added.ok ? { ok: true, status: getGitStatus(cwd) } : { ok: false, error: added.stderr };
		}
		default: throw new Error(`Unsupported Git operation: ${name}`);
	}
}

/**
 * Safely resolve a file path inside `root`, normalizing accidental `#L...` line anchors
 * and a duplicated leading workspace-folder prefix (e.g. `workspace/foo/index.html` when
 * `root` already ends with `/workspace`), while strictly enforcing `realpath` containment.
 */
async function resolveTargetInsideRoot(root: string, inputPath: string): Promise<string> {
	const cleaned = inputPath
		.trim()
		.replace(/^file:\/\//i, "")
		.replace(/#L?\d+(?:-L?\d+)?$/i, "")
		.replace(/^\.\//, "");
	if (!cleaned) throw new Error("文件路径为空");

	const candidates: string[] = [resolve(root, cleaned)];
	if (!isAbsolute(cleaned)) {
		const rootBase = basename(root);
		const normalizedRel = cleaned.replace(/\\/g, "/");
		if (rootBase && normalizedRel.startsWith(`${rootBase}/`)) {
			candidates.push(resolve(root, normalizedRel.slice(rootBase.length + 1)));
		}
	}

	let lastErr: unknown;
	for (const candidate of candidates) {
		try {
			const realTarget = await realpath(candidate);
			if (realTarget !== root && !realTarget.startsWith(`${root}${sep}`)) {
				throw new Error("workspace file path escapes the workspace");
			}
			return realTarget;
		} catch (err) {
			if (err instanceof Error && err.message.includes("escapes the workspace")) throw err;
			lastErr = err;
		}
	}
	if ((lastErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		throw new Error(`未找到文件：${cleaned}`);
	}
	throw lastErr instanceof Error ? lastErr : new Error(`无法读取文件：${cleaned}`);
}

export async function readWorkspaceFile(cwd: string, inputPath: string): Promise<{ path: string; text: string }> {
	const root = await realpath(resolve(cwd));
	const target = await resolveTargetInsideRoot(root, inputPath);
	const info = await stat(target);
	if (!info.isFile()) throw new Error("workspace path is not a file");
	if (info.size > 8 * 1024 * 1024) throw new Error("workspace file exceeds the 8 MB read limit");
	return { path: relative(root, target), text: await readFile(target, "utf8") };
}

export async function applyDiffHunks(cwd: string, filename: string, inputHunks: unknown): Promise<{ success: boolean; appliedCount: number; error?: string }> {
	if (!filename.trim() || isAbsolute(filename) || filename.split(/[\\/]/).some((part) => part === "..")) return { success: false, appliedCount: 0, error: "Invalid workspace path" };
	if (!Array.isArray(inputHunks)) return { success: false, appliedCount: 0, error: "Invalid diff hunks" };
	const root = await realpath(resolve(cwd));
	const target = await realpath(resolve(root, filename));
	const rel = relative(root, target);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) return { success: false, appliedCount: 0, error: "Workspace path escapes the selected project" };
	const info = await stat(target);
	if (!info.isFile() || info.size > 8 * 1024 * 1024) return { success: false, appliedCount: 0, error: "Target must be a regular file smaller than 8 MB" };
	const original = await readFile(target, "utf8");
	const newline = original.includes("\r\n") ? "\r\n" : "\n";
	const hasFinalNewline = original.endsWith("\n");
	const lines = original.split(/\r?\n/);
	if (hasFinalNewline) lines.pop();
	const hunks = inputHunks.map((value) => value && typeof value === "object" ? value as Record<string, unknown> : {});
	const accepted = hunks.filter((hunk) => hunk.status === "accepted").sort((a, b) => Number(a.oldStart ?? 0) - Number(b.oldStart ?? 0));
	let offset = 0; let appliedCount = 0;
	for (const hunk of accepted) {
		if (!Array.isArray(hunk.lines)) return { success: false, appliedCount, error: "A hunk has no line data" };
		const oldLines = (hunk.lines as Array<Record<string, unknown>>).filter((line) => line?.type === "ctx" || line?.type === "del").map((line) => String(line.content ?? ""));
		const newLines = Array.isArray(hunk.editedLines)
			? hunk.editedLines.filter((line): line is string => typeof line === "string")
			: (hunk.lines as Array<Record<string, unknown>>).filter((line) => line?.type === "ctx" || line?.type === "add").map((line) => String(line.content ?? ""));
		const oldStart = Number(hunk.oldStart);
		if (!Number.isInteger(oldStart) || oldStart < 0) return { success: false, appliedCount, error: "Invalid hunk line number" };
		const index = Math.max(0, oldStart - 1) + offset;
		const actual = lines.slice(index, index + oldLines.length);
		if (actual.length !== oldLines.length || actual.some((line, i) => line !== oldLines[i])) return { success: false, appliedCount, error: `File changed since the diff was created near line ${oldStart}` };
		lines.splice(index, oldLines.length, ...newLines);
		offset += newLines.length - oldLines.length;
		appliedCount += 1;
	}
	if (appliedCount) await writeFile(target, `${lines.join(newline)}${hasFinalNewline ? newline : ""}`, "utf8");
	return { success: true, appliedCount };
}

type CodeSymbol = { name: string; kind: string; filePath: string; line: number; signature?: string; exportScope?: string };

function declarations(line: string, language: string): Array<{ name: string; kind: string; signature: string; exported: boolean }> {
	const patterns: Array<[RegExp, string]> = language === "rs"
		? [[/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(?:r#)?([\w$]+)/, "function"], [/^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([\w$]+)/, "struct"], [/^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([\w$]+)/, "enum"], [/^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([\w$]+)/, "trait"], [/^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([\w$]+)/, "type"]]
		: language === "go"
			? [[/^\s*func\s+(?:\([^)]*\)\s*)?([\w$]+)/, "function"], [/^\s*type\s+([\w$]+)\s+(?:struct|interface)/, "struct"]]
			: [[/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)/, "function"], [/^\s*(?:export\s+)?(?:abstract\s+)?class\s+([\w$]+)/, "class"], [/^\s*(?:export\s+)?interface\s+([\w$]+)/, "interface"], [/^\s*(?:export\s+)?type\s+([\w$]+)/, "type"], [/^\s*(?:export\s+)?enum\s+([\w$]+)/, "enum"], [/^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)/, "variable"]];
	for (const [pattern, kind] of patterns) {
		const match = pattern.exec(line);
		if (match?.[1]) return [{ name: match[1], kind, signature: line.trim().slice(0, 240), exported: /^\s*export\b/.test(line) || language === "rs" && /^\s*pub\b/.test(line) || language === "go" && /^[A-Z]/.test(match[1]) }];
	}
	return [];
}

const languageForExtension: Record<string, string> = { ts: "ts", tsx: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts", rs: "rs", go: "go" };

export async function searchCodeSymbols(cwd: string, query: string, kind?: string, limit = 50): Promise<Record<string, unknown>> {
	const root = await realpath(resolve(cwd));
	const files = await getWorkspaceSummary(root);
	const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
	const normalizedQuery = query.trim().toLocaleLowerCase();
	const symbols: CodeSymbol[] = []; let total = 0; let totalIndexed = 0; let indexed = 0;
	for (const filePath of files.files) {
		const extension = filePath.split(".").pop()?.toLowerCase() ?? "";
		const language = languageForExtension[extension]; if (!language) continue;
		try {
			const absolute = join(root, filePath); const info = await stat(absolute);
			if (info.size > MAX_SYMBOL_FILE_BYTES) continue;
			const source = await readFile(absolute, "utf8"); indexed += 1;
			for (const [index, line] of source.split(/\r?\n/).entries()) for (const symbol of declarations(line, language)) {
				totalIndexed += 1;
				if (normalizedQuery && !symbol.name.toLocaleLowerCase().includes(normalizedQuery)) continue;
				if (kind && kind !== symbol.kind && !(kind === "struct" && symbol.kind === "class")) continue;
				total += 1;
				if (symbols.length < boundedLimit) symbols.push({ name: symbol.name, kind: symbol.kind, filePath, line: index + 1, signature: symbol.signature, exportScope: symbol.exported ? "exported" : "local" });
			}
		} catch { /* Ignore unreadable or generated files. */ }
	}
	return { symbols, totalCount: total, totalIndexed, filesIndexed: indexed };
}

export async function getSymbolReferences(cwd: string, name: string, limit = 60): Promise<Record<string, unknown>> {
	const root = await realpath(resolve(cwd));
	const files = await getWorkspaceSummary(root); const references: Array<{ filePath: string; line: number; lineContent: string }> = [];
	if (!name.trim()) return { symbol: name, references, count: 0 };
	const pattern = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
	for (const filePath of files.files) {
		if (references.length >= limit) break;
		try {
			const absolute = join(root, filePath); if ((await stat(absolute)).size > MAX_SYMBOL_FILE_BYTES) continue;
			const lines = (await readFile(absolute, "utf8")).split(/\r?\n/);
			for (const [index, line] of lines.entries()) if (pattern.test(line)) { references.push({ filePath, line: index + 1, lineContent: line.slice(0, 300) }); if (references.length >= limit) break; }
		} catch { /* Ignore unreadable files. */ }
	}
	return { symbol: name, references, count: references.length };
}
