import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { SessionInfo, SessionMode } from "./protocol.js";
import { assertNodeWritesEnabled, instancesPath } from "./paths.js";

let writeQueue: Promise<void> = Promise.resolve();

/** Read the persisted session snapshot without silently discarding malformed rows. */
export async function listSessions(): Promise<SessionInfo[]> {
	let content: string;
	try {
		content = await readFile(instancesPath, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return [];
		throw error;
	}
	const parsed: unknown = JSON.parse(content);
	if (!Array.isArray(parsed)) throw new Error("instances.json must contain a session array");
	// `*` is the legacy daemon's broadcast channel, not a persisted user session.
	return parsed
		.filter((item) => !(item && typeof item === "object" && !Array.isArray(item)
			&& (item as { sessionId?: unknown }).sessionId === "*"))
		.map((item, index) => parseSessionInfo(item, index));
}

export type CreateSessionOptions = {
	cwd: string;
	mode?: SessionMode;
	model?: string;
	name?: string;
	inMemory?: boolean;
	ephemeral?: boolean;
};

/** Detect ephemeral subagent sessions (including legacy swarm workers created before `ephemeral` existed). */
export function isEphemeralSwarmSession(
	session: Pick<SessionInfo, "ephemeral" | "name" | "cwd">,
): boolean {
	if (session.ephemeral) return true;
	if (typeof session.name === "string" && session.name.startsWith("swarm · ")) return true;
	const normalizedCwd = session.cwd.replaceAll("\\", "/");
	return normalizedCwd.includes("/swarm/worktrees/");
}

export async function createSession(options: CreateSessionOptions): Promise<SessionInfo> {
	assertNodeWritesEnabled();
	const cwd = await validateWorkspace(options.cwd);
	const mode = options.mode ?? "chat";
	if (mode !== "chat" && mode !== "code") throw new Error("invalid session mode");
	const now = new Date().toISOString();
	const session: SessionInfo = {
		sessionId: randomUUID(),
		cwd,
		mode,
		...(cleanOptional(options.name) ? { name: cleanOptional(options.name) } : {}),
		...(cleanOptional(options.model) ? { model: cleanOptional(options.model) } : {}),
		...(options.inMemory !== undefined ? { inMemory: options.inMemory } : {}),
		...(options.ephemeral ? { ephemeral: true } : {}),
		running: false,
		dispatching: false,
		createdAt: now,
		updatedAt: now,
	};
	await updateSessions((sessions) => {
		if (sessions.some((existing) => existing.sessionId === session.sessionId)) {
			throw new Error("generated duplicate session id");
		}
		return [...sessions, session];
	});
	return session;
}

export async function renameSession(sessionId: string, name: string): Promise<SessionInfo> {
	assertNodeWritesEnabled();
	validateSessionId(sessionId);
	const cleanName = cleanOptional(name);
	if (!cleanName) throw new Error("session name cannot be empty");
	return updateSession(sessionId, (session) => ({ ...session, name: cleanName }));
}

export function deriveSessionTitleFromPrompt(prompt: string): string | undefined {
	// Extract referenced session title if present before stripping XML tags
	const refTitleMatch = /<aether-session-refs>[\s\S]*?<session\b[^>]*\btitle="([^"]+)"/i.exec(prompt);
	const stripped = prompt
		.replace(/<ambient_desktop_context>[\s\S]*?<\/ambient_desktop_context>/gi, " ")
		.replace(/<aether-vision-context[\s\S]*?<\/aether-vision-context>/gi, " ")
		.replace(/<aether-attachments>[\s\S]*?<\/aether-attachments>/gi, " ")
		.replace(/<aether-session-refs>[\s\S]*?<\/aether-session-refs>/gi, " ")
		.replace(/@会话「([^」]{1,120})」\s*\(sessionId:[A-Za-z0-9._-]+\)/gi, "延续：$1")
		.replace(/\[attached\s+[^\]]+\]/gi, " ")
		.replace(/^\s*\/(?:swarm|协同|search|搜索|web|fetch|抓取|code|代码搜索|kb|知识库|browser|浏览器|github|仓库)\b[\s:：-]*/i, "")
		.replace(/^[/@#*\s]+/, "")
		.replace(/\s+/g, " ")
		.trim();
	if (refTitleMatch?.[1]?.trim() && (!stripped || stripped.startsWith("请先读取我引用的历史会话"))) {
		const decoded = refTitleMatch[1]
			.replace(/&(amp|quot|lt|gt);/g, (_, e: string) => ({ amp: "&", quot: '"', lt: "<", gt: ">" })[e] ?? _)
			.trim();
		if (decoded) return `延续：${decoded}`.slice(0, 32);
	}
	if (!stripped) return undefined;
	if (/ephemeral\s*subagent/i.test(stripped) || stripped.startsWith("【Ephemeral")) {
		const objMatch = stripped.match(/(?:Objective|目标)[:：]\s*([^\n\r.]+)/i);
		if (objMatch?.[1]?.trim()) return `审计: ${objMatch[1].trim().slice(0, 20)}`;
		const roleMatch = stripped.match(/(?:Role|角色)[:：]\s*([^\n\r]+)/i);
		if (roleMatch?.[1]?.trim()) return `子任务: ${roleMatch[1].trim().slice(0, 20)}`;
		return "后台审计任务";
	}
	return stripped.slice(0, 32);
}

/** Update session activity timestamp and optionally set its initial title if still unnamed. */
export async function touchSession(
	sessionId: string,
	options: { name?: string; onlyIfUnnamed?: boolean } = {},
): Promise<{ session: SessionInfo; renamed: boolean }> {
	assertNodeWritesEnabled();
	validateSessionId(sessionId);
	const candidateName = cleanOptional(options.name);
	let renamed = false;
	const session = await updateSession(sessionId, (current) => {
		const currentName = cleanOptional(current.name);
		const isUnnamed = !currentName || currentName === "新对话";
		const shouldName = Boolean(candidateName && (!options.onlyIfUnnamed || isUnnamed));
		if (shouldName && candidateName !== currentName) {
			renamed = true;
			return { ...current, name: candidateName };
		}
		return current;
	});
	return { session, renamed };
}

/** Remove stale ephemeral swarm sessions persisted in instances.json. */
export async function pruneStaleEphemeralSessions(
	activeSessionIds: ReadonlySet<string> = new Set(),
): Promise<number> {
	assertNodeWritesEnabled();
	let pruned = 0;
	await updateSessions((sessions) => {
		const kept = sessions.filter((session) => {
			if (!isEphemeralSwarmSession(session)) return true;
			if (activeSessionIds.has(session.sessionId)) return true;
			pruned += 1;
			return false;
		});
		return pruned > 0 ? kept : sessions;
	});
	return pruned;
}

/** Hydrate missing titles and stale updatedAt timestamps for existing user sessions from journals. */
export async function backfillUnnamedSessionTitles(
	readSeed: (sessionId: string) => Promise<{ firstUserPrompt?: string; updatedAt?: string } | undefined>,
): Promise<number> {
	assertNodeWritesEnabled();
	const currentSessions = await listSessions();
	const updates = new Map<string, { name?: string; updatedAt?: string }>();
	for (const session of currentSessions) {
		if (isEphemeralSwarmSession(session)) continue;
		const currentName = cleanOptional(session.name);
		const needsTitle = !currentName || currentName === "新对话";
		const maybeStaleTime = session.updatedAt === session.createdAt;
		if (!needsTitle && !maybeStaleTime) continue;
		const seed = await readSeed(session.sessionId).catch(() => undefined);
		if (!seed) continue;
		const derived = needsTitle && seed.firstUserPrompt ? deriveSessionTitleFromPrompt(seed.firstUserPrompt) : undefined;
		const newerUpdatedAt = seed.updatedAt && seed.updatedAt > session.updatedAt ? seed.updatedAt : undefined;
		if (derived || newerUpdatedAt) {
			updates.set(session.sessionId, { ...(derived ? { name: derived } : {}), ...(newerUpdatedAt ? { updatedAt: newerUpdatedAt } : {}) });
		}
	}
	if (updates.size === 0) return 0;
	let hydrated = 0;
	await updateSessions((sessions) =>
		sessions.map((session) => {
			const patch = updates.get(session.sessionId);
			if (!patch) return session;
			const currentName = cleanOptional(session.name);
			const nextName = (!currentName || currentName === "新对话") && patch.name ? patch.name : session.name;
			const nextUpdatedAt = patch.updatedAt && patch.updatedAt > session.updatedAt ? patch.updatedAt : session.updatedAt;
			if (nextName === session.name && nextUpdatedAt === session.updatedAt) return session;
			hydrated += 1;
			return {
				...session,
				...(nextName ? { name: nextName } : {}),
				updatedAt: nextUpdatedAt,
			};
		}),
	);
	return hydrated;
}

export async function updateSessionWorkspace(sessionId: string, cwd: string): Promise<SessionInfo> {
	assertNodeWritesEnabled();
	validateSessionId(sessionId);
	const safeCwd = await validateWorkspace(cwd);
	return updateSession(sessionId, (session) => ({ ...session, cwd: safeCwd }));
}

export async function updateSessionModel(sessionId: string, model: string): Promise<SessionInfo> {
	assertNodeWritesEnabled();
	validateSessionId(sessionId);
	if (!model.trim()) throw new Error("model cannot be empty");
	return updateSession(sessionId, (session) => ({ ...session, model }));
}

export async function updateSessionThinkingLevel(sessionId: string, thinkingLevel: string): Promise<SessionInfo> {
	assertNodeWritesEnabled();
	validateSessionId(sessionId);
	return updateSession(sessionId, (session) => ({ ...session, thinkingLevel }));
}

/** Caller must reject deletion while the session has an active turn. */
export async function deleteSession(sessionId: string): Promise<boolean> {
	assertNodeWritesEnabled();
	validateSessionId(sessionId);
	let removed = false;
	await updateSessions((sessions) => {
		const next = sessions.filter((session) => session.sessionId !== sessionId);
		removed = next.length !== sessions.length;
		return next;
	});
	return removed;
}

export function validateSessionId(sessionId: string): void {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) throw new Error("invalid session id");
}

async function updateSession(
	sessionId: string,
	update: (session: SessionInfo) => SessionInfo,
): Promise<SessionInfo> {
	let updated: SessionInfo | undefined;
	await updateSessions((sessions) => sessions.map((session) => {
		if (session.sessionId !== sessionId) return session;
		updated = { ...update(session), updatedAt: new Date().toISOString() };
		return updated;
	}));
	if (!updated) throw new Error(`unknown session: ${sessionId}`);
	return updated;
}

async function updateSessions(update: (sessions: SessionInfo[]) => SessionInfo[]): Promise<void> {
	const operation = writeQueue.then(async () => {
		const sessions = update(await listSessions());
		const directory = dirname(instancesPath);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const temporaryPath = join(directory, `instances.${process.pid}.${randomUUID()}.tmp`);
		try {
			await writeFile(temporaryPath, `${JSON.stringify(sessions, null, 2)}\n`, {
				encoding: "utf8",
				mode: 0o600,
			});
			await rename(temporaryPath, instancesPath);
		} catch (error) {
			await rm(temporaryPath, { force: true }).catch(() => undefined);
			throw error;
		}
	});
	writeQueue = operation.then(() => undefined, () => undefined);
	return operation;
}

async function validateWorkspace(input: string): Promise<string> {
	if (!input.trim()) throw new Error("session cwd cannot be empty");
	const path = await realpath(resolve(input));
	if (!(await stat(path)).isDirectory()) throw new Error("session cwd must be a directory");
	return path;
}

function parseSessionInfo(value: unknown, index: number): SessionInfo {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`invalid session row at index ${index}`);
	}
	const row = value as Partial<SessionInfo>;
	validateSessionId(typeof row.sessionId === "string" ? row.sessionId : "");
	if (typeof row.cwd !== "string" || typeof row.createdAt !== "string" || typeof row.updatedAt !== "string") {
		throw new Error(`invalid session metadata at index ${index}`);
	}
	if (row.mode !== "chat" && row.mode !== "code") throw new Error(`invalid session mode at index ${index}`);
	return {
		sessionId: row.sessionId!,
		cwd: row.cwd,
		mode: row.mode,
		...(typeof row.name === "string" ? { name: row.name } : {}),
		...(typeof row.model === "string" ? { model: row.model } : {}),
		...(typeof row.thinkingLevel === "string" ? { thinkingLevel: row.thinkingLevel } : {}),
		...(typeof row.inMemory === "boolean" ? { inMemory: row.inMemory } : {}),
		...(row.ephemeral === true ? { ephemeral: true } : {}),
		running: row.running === true,
		dispatching: row.dispatching === true,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

function cleanOptional(value: string | undefined): string | undefined {
	const cleaned = value?.trim();
	return cleaned ? cleaned : undefined;
}

function isMissingFile(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
