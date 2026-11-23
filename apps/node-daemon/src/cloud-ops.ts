import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { argon2idAsync } from "@noble/hashes/argon2";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertNodeWritesEnabled, databasePath, dataDir } from "./paths.js";

export type CloudSyncStatus = {
	configured: boolean; signedIn: boolean; authRequired: boolean; lastSyncAt: string | null;
	lastError: string | null; partial?: string; pushed: number; pulled: number; passphraseSet: boolean;
};
type CloudAuth = { url: string; anonKey: string; accessToken: string; expiresAt: number; userId: string };
const profileKeys = new Set(["profile"]);
const partialNotice = "Node cloud sync covers profile, tasks, allowlisted memory and skills, encrypted API keys, registered project memory, and user conversations.";
const FILE_MAX_BYTES = 256 * 1024;
const CONVERSATIONS_TABLE = "cloud_conversations";
const MESSAGES_TABLE = "cloud_messages";
type SyncFile = { rel: string; content: string; mtime: string };
let auth: CloudAuth | null = null;
let state: CloudSyncStatus = { configured: false, signedIn: false, authRequired: false, lastSyncAt: null, lastError: null, pushed: 0, pulled: 0, passphraseSet: false };
let syncPromise: Promise<CloudSyncStatus> | null = null;

function open(write = false): DatabaseSync {
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	if (write) assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath, write ? {} : { readOnly: true });
	db.exec("PRAGMA busy_timeout=5000;");
	if (!write) db.exec("PRAGMA query_only=ON;");
	return db;
}
function getKv(key: string): { value: string; updatedAt: string } | undefined {
	const db = open();
	try { return db.prepare("SELECT value,updated_at AS updatedAt FROM key_values WHERE key=?").get(key) as { value: string; updatedAt: string } | undefined; }
	finally { db.close(); }
}
function setKv(key: string, value: string, updatedAt = new Date().toISOString()): void {
	const db = open(true);
	try { db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(key, value, updatedAt); }
	finally { db.close(); }
}
function hash32(value: string): string {
	let hash = 0x811c9dc5;
	for (const byte of Buffer.from(value, "utf8")) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
	return hash.toString(16).padStart(8, "0");
}
function accountOwner(value: CloudAuth): string { return hash32(`${value.url.replace(/\/+$/, "")}\0${value.userId}`); }
function scopedKey(key: string): string {
	const owner = getKv("cloud:owner")?.value ?? "";
	return `cloud:acct:${hash32(owner)}:${key.replace(/^cloud:/, "")}`;
}
function updatePassphraseStatus(): void { state.passphraseSet = Boolean(getKv(scopedKey("cloud:secret:pass"))?.value); }
function newer(a: string, b: string): boolean {
	if (!a) return false; if (!b) return true;
	const left = Date.parse(a); const right = Date.parse(b);
	return Number.isFinite(left) && Number.isFinite(right) ? left > right : a > b;
}
function nowIso(): string { return new Date().toISOString(); }
function b64(bytes: Uint8Array): string { return Buffer.from(bytes).toString("base64"); }
function unb64(value: string): Buffer { return Buffer.from(value, "base64"); }
async function deriveKey(passphrase: string, salt: string): Promise<Buffer> {
	return Buffer.from(await argon2idAsync(Buffer.from(passphrase, "utf8"), unb64(salt), { t: 2, m: 19_456, p: 1, dkLen: 32, asyncTick: 16 }));
}
function encrypt(key: Buffer, nonce: Buffer, plaintext: Buffer): string {
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString("base64");
}
function decrypt(key: Buffer, nonce: Buffer, ciphertext: string): Buffer {
	const bytes = unb64(ciphertext);
	if (bytes.length < 16) throw new Error("invalid encrypted secret");
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAuthTag(bytes.subarray(bytes.length - 16));
	return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
}
function nullableString(value: unknown): string | null { return typeof value === "string" ? value : null; }
function nullableInteger(value: unknown): number | null { return typeof value === "number" && Number.isInteger(value) ? value : null; }
function baseUrl(value: CloudAuth): string { return value.url.replace(/\/+$/, ""); }
function validateUrl(raw: string): string {
	const url = new URL(raw);
	if (url.username || url.password || url.search || url.hash) throw new Error("Supabase URL must not include credentials, query or fragment");
	const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
	if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("Supabase URL must use HTTPS (HTTP is allowed only for localhost)");
	return url.toString().replace(/\/+$/, "");
}
async function requestJson(url: string, init: RequestInit, timeoutMs = 20_000): Promise<{ response: Response; body: unknown }> {
	const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	const text = await response.text();
	let body: unknown = null;
	if (text) { try { body = JSON.parse(text) as unknown; } catch { body = text.slice(0, 4000); } }
	if (response.status === 401) state.authRequired = true;
	return { response, body };
}
function authHeaders(value: CloudAuth): Record<string, string> {
	return { apikey: value.anonKey, Authorization: `Bearer ${value.accessToken}`, "Content-Type": "application/json" };
}
function allowedFilePath(rel: string): boolean {
	if (!rel || rel.startsWith("/") || rel.split(/[\\/]/).includes("..")) return false;
	return rel.startsWith("memories/") || rel.startsWith("agent/skills/") || ["agent/settings.json", "agent/app_settings.json", "agent/HANDBOOK.md", "agent/MEMORY.md", "agent/profile.json"].includes(rel);
}
const syncedExtensions = new Set([".md", ".json", ".txt", ".py", ".sh", ".js", ".ts", ".toml", ".yaml", ".yml"]);
async function collectFiles(root: string, startDirs: string[]): Promise<SyncFile[]> {
	const result: SyncFile[] = [];
	const walk = async (directory: string): Promise<void> => {
		let entries;
		try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const file = join(directory, entry.name);
			if (entry.isDirectory()) { await walk(file); continue; }
			if (!entry.isFile() || !syncedExtensions.has(extname(entry.name))) continue;
			const rel = relative(root, file).split(sep).join("/");
			if (!allowedFilePath(rel)) continue;
			try {
				const metadata = await lstat(file);
				if (metadata.size < 1 || metadata.size > FILE_MAX_BYTES) continue;
				const content = await readFile(file, "utf8");
				if (content.includes("\0")) continue;
				result.push({ rel, content, mtime: metadata.mtime.toISOString() });
			} catch { /* skip files that change or disappear while being collected */ }
		}
	};
	for (const subdir of startDirs) await walk(join(root, subdir));
	return result;
}
async function safeFilePath(rootPath: string, rel: string): Promise<string | null> {
	if (!allowedFilePath(rel)) return null;
	const root = await realpath(rootPath);
	const target = resolve(root, rel);
	if (!target.startsWith(`${root}${sep}`)) return null;
	let cursor = root;
	for (const part of rel.split(/[\\/]/)) {
		cursor = join(cursor, part);
		try { if ((await lstat(cursor)).isSymbolicLink()) return null; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; }
	}
	return target;
}
function projectKey(root: string): string {
	const git = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 5000, windowsHide: true });
	const remote = !git.error && git.status === 0 ? git.stdout.trim() : "";
	const basis = remote || root;
	const name = (remote ? remote.trimEnd().replace(/\.git$/i, "").split(/[/:]/).at(-1) : root.split(sep).at(-1)) || "project";
	const safe = name.replace(/[^A-Za-z0-9_-]/g, "-");
	return `${safe}-${hash32(basis)}`;
}
async function collectProjectFiles(memoryRoot: string): Promise<SyncFile[]> {
	const files: SyncFile[] = [];
	const walk = async (directory: string): Promise<void> => {
		let entries;
		try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const file = join(directory, entry.name);
			if (entry.isDirectory()) { if (entry.name !== "backups" && entry.name !== "archive") await walk(file); continue; }
			if (!entry.isFile() || !new Set([".md", ".json", ".txt"]).has(extname(entry.name))) continue;
			try {
				const metadata = await lstat(file);
				if (!metadata.size || metadata.size > FILE_MAX_BYTES) continue;
				const content = await readFile(file, "utf8");
				if (content.includes("\0")) continue;
				files.push({ rel: relative(memoryRoot, file).split(sep).join("/"), content, mtime: metadata.mtime.toISOString() });
			} catch { /* skip an unreadable or changing file */ }
		}
	};
	await walk(memoryRoot);
	return files;
}
async function safeProjectPath(projectRoot: string, rel: string): Promise<string | null> {
	if (!rel || rel.startsWith("/") || rel.split(/[\\/]/).includes("..")) return null;
	try {
		const root = await realpath(projectRoot);
		const memory = await realpath(join(root, ".pi", "memory"));
		if (!memory.startsWith(`${root}${sep}`)) return null;
		const target = resolve(memory, rel);
		if (!target.startsWith(`${memory}${sep}`)) return null;
		let cursor = memory;
		for (const part of rel.split(/[\\/]/)) {
			cursor = join(cursor, part);
			try { if ((await lstat(cursor)).isSymbolicLink()) return null; }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; }
		}
		return target;
	} catch { return null; }
}
async function verifyAuth(value: CloudAuth): Promise<string> {
	const { response, body } = await requestJson(`${baseUrl(value)}/auth/v1/user`, { headers: authHeaders(value) });
	if (!response.ok) throw new Error(`auth verification failed: HTTP ${response.status}`);
	const id = body && typeof body === "object" ? (body as Record<string, unknown>).id : undefined;
	if (typeof id !== "string" || !id) throw new Error("auth verification response has no user id");
	return id;
}
async function pushRows(value: CloudAuth, table: string, rows: unknown[]): Promise<number> {
	if (!rows.length) return 0;
	const safe = JSON.parse(JSON.stringify(rows).replaceAll("\\u0000", "")) as unknown;
	const conflict = table === "cloud_files" ? "user_id%2Cpath" : table === MESSAGES_TABLE ? "user_id%2Cconversation_id%2Cmessage_id" : "user_id%2Cid";
	const url = `${baseUrl(value)}/rest/v1/${table}?on_conflict=${conflict}`;
	const { response, body } = await requestJson(url, { method: "POST", headers: { ...authHeaders(value), Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(safe) });
	if (!response.ok) throw new Error(response.status === 401 ? "401 auth_required" : `push ${table} failed: HTTP ${response.status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
	return rows.length;
}
async function selectRows(value: CloudAuth, table: string, query: string): Promise<Record<string, unknown>[]> {
	const { response, body } = await requestJson(`${baseUrl(value)}/rest/v1/${table}?${query}`, { headers: authHeaders(value) });
	if (!response.ok) throw new Error(response.status === 401 ? "401 auth_required" : `pull ${table} failed: HTTP ${response.status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
	if (!Array.isArray(body)) throw new Error(`pull ${table} returned a non-array response`);
	return body as Record<string, unknown>[];
}
async function upsertRows(value: CloudAuth, table: string, conflict: string, rows: unknown[]): Promise<number> {
	if (!rows.length) return 0;
	const { response, body } = await requestJson(`${baseUrl(value)}/rest/v1/${table}?on_conflict=${encodeURIComponent(conflict)}`, {
		method: "POST", headers: { ...authHeaders(value), Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(rows),
	});
	if (!response.ok) throw new Error(response.status === 401 ? "401 auth_required" : `push ${table} failed: HTTP ${response.status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
	return rows.length;
}
async function pullRows(value: CloudAuth, table: string, watermark: string): Promise<Record<string, unknown>[]> {
	const rows: Record<string, unknown>[] = [];
	for (let offset = 0; ; offset += 500) {
		const query = new URLSearchParams({ select: "*", order: "updated_at.asc,id.asc", limit: "500", offset: String(offset) });
		if (watermark) query.set("updated_at", `gte.${watermark}`);
		const { response, body } = await requestJson(`${baseUrl(value)}/rest/v1/${table}?${query.toString()}`, { headers: authHeaders(value) });
		if (!response.ok) throw new Error(response.status === 401 ? "401 auth_required" : `pull ${table} failed: HTTP ${response.status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
		if (!Array.isArray(body)) throw new Error(`pull ${table} returned a non-array response`);
		rows.push(...body as Record<string, unknown>[]);
		if (body.length < 500) break;
	}
	return rows;
}
async function patchDeleted(value: CloudAuth, path: string, timestamp: string): Promise<void> {
	const query = new URLSearchParams({ path: `eq.${path}` });
	const { response, body } = await requestJson(`${baseUrl(value)}/rest/v1/cloud_files?${query.toString()}`, { method: "PATCH", headers: { ...authHeaders(value), Prefer: "return=minimal" }, body: JSON.stringify({ deleted_at: timestamp }) });
	if (!response.ok) throw new Error(response.status === 401 ? "401 auth_required" : `delete cloud_files failed: HTTP ${response.status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
}
function watermark(direction: string, table: string): string { return getKv(scopedKey(`cloud:wm:${direction}:${table}`))?.value ?? ""; }
function setWatermark(direction: string, table: string, value: string): void { setKv(scopedKey(`cloud:wm:${direction}:${table}`), value); }
function taskRows(): Record<string, unknown>[] {
	const db = open();
	try { return db.prepare("SELECT id,title,prompt,cwd,schedule,status,next_run_at AS next_run_at,model,steps,created_at,updated_at FROM tasks ORDER BY updated_at,id").all() as Record<string, unknown>[]; }
	finally { db.close(); }
}
function runTimestamp(row: Record<string, unknown>): string { return String(row.finished_at ?? row.started_at ?? row.created_at ?? ""); }
async function syncTable(value: CloudAuth, table: "cloud_kv" | "cloud_tasks" | "cloud_task_runs"): Promise<{ pushed: number; pulled: number }> {
	const pushedWatermark = watermark("push", table);
	const db = open();
	let localRows: Record<string, unknown>[];
	try {
		if (table === "cloud_kv") localRows = (db.prepare("SELECT key AS id,value,updated_at FROM key_values WHERE key='profile'").all() as Record<string, unknown>[]).filter((row) => profileKeys.has(String(row.id)));
		else if (table === "cloud_tasks") localRows = taskRows();
		else localRows = db.prepare("SELECT id,task_id,status,trigger,created_at,started_at,finished_at,exit_code,result,error,attempt FROM task_runs ORDER BY created_at,id").all() as Record<string, unknown>[];
	} finally { db.close(); }
	const rows = localRows.map((row) => {
		const timestamp = table === "cloud_task_runs" ? runTimestamp(row) : String(row.updated_at ?? "");
		return { ...row, updated_at: timestamp && new Date(timestamp).toISOString() };
	}).filter((row) => newer(String(row.updated_at ?? ""), pushedWatermark)).sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
	const pushed = await pushRows(value, table, rows);
	if (rows.length) setWatermark("push", table, String(rows.at(-1)!.updated_at));
	const pullWatermark = watermark("pull", table);
	const remote = await pullRows(value, table, pullWatermark);
	let pulled = 0; let newest = pullWatermark;
	for (const row of remote) {
		const id = typeof row.id === "string" ? row.id : "";
		const updated = typeof row.updated_at === "string" ? row.updated_at : "";
		if (!id || !newer(updated, pullWatermark)) continue;
		const write = open(true);
		try {
			if (table === "cloud_kv") {
				if (!profileKeys.has(id)) continue;
				const local = getKv(id);
				if (newer(updated, local?.updatedAt ?? "")) {
					write.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(id, String(row.value ?? ""), updated);
					pulled += 1;
				}
			} else if (table === "cloud_tasks") {
				const local = write.prepare("SELECT updated_at FROM tasks WHERE id=?").get(id) as { updated_at?: string } | undefined;
				if (newer(updated, local?.updated_at ?? "")) {
					write.prepare(`INSERT INTO tasks(id,title,prompt,cwd,schedule,status,next_run_at,created_at,updated_at,model,steps) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,prompt=excluded.prompt,cwd=excluded.cwd,schedule=excluded.schedule,status=excluded.status,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at,model=excluded.model,steps=excluded.steps`)
					.run(id, String(row.title ?? ""), String(row.prompt ?? ""), nullableString(row.cwd), typeof row.schedule === "string" ? row.schedule : JSON.stringify(row.schedule ?? {}), String(row.status ?? "active"), nullableString(row.next_run_at), String(row.created_at ?? updated), updated, nullableString(row.model), typeof row.steps === "string" ? row.steps : JSON.stringify(row.steps ?? []));
					pulled += 1;
				}
			} else {
			const local = write.prepare("SELECT created_at,started_at,finished_at FROM task_runs WHERE id=?").get(id) as { created_at?: string; started_at?: string | null; finished_at?: string | null } | undefined;
			const localTimestamp = local ? String(local.finished_at ?? local.started_at ?? local.created_at ?? "") : "";
			if (newer(updated, localTimestamp)) {
					write.prepare(`INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,finished_at,exit_code,result,error,attempt) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,status=excluded.status,trigger=excluded.trigger,created_at=excluded.created_at,started_at=excluded.started_at,finished_at=excluded.finished_at,exit_code=excluded.exit_code,result=excluded.result,error=excluded.error,attempt=excluded.attempt`)
					.run(id, String(row.task_id ?? ""), String(row.status ?? "unknown"), String(row.trigger ?? "cloud"), String(row.created_at ?? updated), nullableString(row.started_at), nullableString(row.finished_at), nullableInteger(row.exit_code), nullableString(row.result), nullableString(row.error), nullableInteger(row.attempt) ?? 1);
					pulled += 1;
				}
			}
		} finally { write.close(); }
		if (newer(updated, newest)) newest = updated;
	}
	if (newest !== pullWatermark) setWatermark("pull", table, newest);
	return { pushed, pulled };
}

async function syncFiles(value: CloudAuth): Promise<{ pushed: number; pulled: number }> {
	const root = dataDir;
	const files = await collectFiles(root, ["memories", "agent"]);
	const current = new Set(files.map((file) => file.rel));
	const manifestKey = scopedKey("cloud:files:manifest");
	let manifest: string[] = [];
	try { const parsed: unknown = JSON.parse(getKv(manifestKey)?.value ?? "[]"); if (Array.isArray(parsed)) manifest = parsed.filter((item): item is string => typeof item === "string"); } catch { /* malformed manifest is ignored */ }
	const deleted = manifest.filter((path) => !current.has(path) && allowedFilePath(path));
	const pushWatermark = watermark("push", "cloud_files");
	const upload = files.filter((file) => newer(file.mtime, pushWatermark)).map((file) => ({ path: file.rel, content: file.content, updated_at: file.mtime }));
	let pushed = await pushRows(value, "cloud_files", upload);
	for (const path of deleted) { await patchDeleted(value, path, nowIso()); pushed += 1; }
	const newest = upload.map((row) => row.updated_at).sort().at(-1);
	if (newest) setWatermark("push", "cloud_files", newest);
	setKv(manifestKey, JSON.stringify([...current].sort()));

	const pullWatermark = watermark("pull", "cloud_files");
	const remote = await pullRows(value, "cloud_files", pullWatermark);
	let pulled = 0; let maxTimestamp = pullWatermark;
	for (const row of remote) {
		const path = typeof row.path === "string" ? row.path : "";
		const updated = typeof row.updated_at === "string" ? row.updated_at : "";
		const target = await safeFilePath(root, path);
		if (!target || !newer(updated, pullWatermark)) continue;
		if (typeof row.deleted_at === "string" && row.deleted_at) {
			try { await rm(target); pulled += 1; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		} else if (typeof row.content === "string" && !row.content.includes("\0")) {
			let localMtime = "";
			try { localMtime = (await stat(target)).mtime.toISOString(); } catch { /* new local file */ }
			if (newer(updated, localMtime)) {
				await mkdir(dirname(target), { recursive: true, mode: 0o700 });
				await writeFile(target, row.content, { mode: 0o600 });
				pulled += 1;
			}
		}
		if (newer(updated, maxTimestamp)) maxTimestamp = updated;
	}
	if (maxTimestamp !== pullWatermark) setWatermark("pull", "cloud_files", maxTimestamp);
	return { pushed, pulled };
}

async function syncProjects(value: CloudAuth): Promise<{ pushed: number; pulled: number }> {
	let roots: string[] = [];
	try { const parsed: unknown = JSON.parse(getKv(scopedKey("cloud:projects"))?.value ?? "[]"); if (Array.isArray(parsed)) roots = parsed.filter((item): item is string => typeof item === "string"); } catch { /* ignore corrupt project list */ }
	if (!roots.length) return { pushed: 0, pulled: 0 };
	const passphrase = getKv(scopedKey("cloud:secret:pass"))?.value ?? "";
	let salt = "";
	if (passphrase) {
		const rows = await selectRows(value, "cloud_secrets", "name=eq.models&select=salt&limit=1");
		salt = typeof rows[0]?.salt === "string" ? rows[0].salt : "";
		if (!salt) throw new Error("project memory encryption key is unavailable; refusing to upload plaintext while a passphrase is set");
	}
	const encryptionKey = passphrase && salt ? await deriveKey(passphrase, salt) : null;
	const projects = new Map<string, string>();
	for (const candidate of roots) {
		try {
			const root = await realpath(candidate);
			if (existsSync(join(root, ".pi", "memory"))) projects.set(projectKey(root), root);
		} catch { /* projects may have moved or been removed */ }
	}
	const pushWatermark = watermark("push-projects", "cloud_files");
	const upload: Array<{ path: string; content: string; updated_at: string }> = [];
	for (const [key, root] of projects) {
		const memory = join(root, ".pi", "memory");
		let files;
		try { files = await collectProjectFiles(await realpath(memory)); } catch { continue; }
		for (const file of files) if (newer(file.mtime, pushWatermark)) {
			let content = file.content;
			if (encryptionKey && salt) {
				const nonce = randomBytes(12);
				content = JSON.stringify({ __enc: { v: 1, salt, nonce: b64(nonce), ct: encrypt(encryptionKey, nonce, Buffer.from(file.content, "utf8")) } });
			}
			upload.push({ path: `projects/${key}/${file.rel}`, content, updated_at: file.mtime });
		}
	}
	const pushed = await pushRows(value, "cloud_files", upload);
	const newest = upload.map((row) => row.updated_at).sort().at(-1);
	if (newest) setWatermark("push-projects", "cloud_files", newest);
	const pullWatermark = watermark("pull-projects", "cloud_files");
	const remote = await pullRows(value, "cloud_files", pullWatermark);
	let pulled = 0; let maxTimestamp = pullWatermark;
	for (const row of remote) {
		const path = typeof row.path === "string" ? row.path : "";
		const match = /^projects\/([^/]+)\/(.+)$/.exec(path);
		const updated = typeof row.updated_at === "string" ? row.updated_at : "";
		if (!match || !newer(updated, pullWatermark)) continue;
		const root = projects.get(match[1]!);
		if (!root) continue;
		const target = await safeProjectPath(root, match[2]!);
		if (!target) continue;
		if (typeof row.deleted_at === "string" && row.deleted_at) {
			try { await rm(target); pulled += 1; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		} else if (typeof row.content === "string" && !row.content.includes("\0")) {
			let content = row.content;
			if (content.trimStart().startsWith('{"__enc"')) {
				if (!passphrase) continue;
				const payload = JSON.parse(content) as { __enc?: { salt?: unknown; nonce?: unknown; ct?: unknown } };
				const encrypted = payload.__enc;
				if (typeof encrypted?.salt !== "string" || typeof encrypted.nonce !== "string" || typeof encrypted.ct !== "string") throw new Error("invalid encrypted project memory payload");
				const keyBytes = encrypted.salt === salt && encryptionKey ? encryptionKey : await deriveKey(passphrase, encrypted.salt);
				content = decrypt(keyBytes, unb64(encrypted.nonce), encrypted.ct).toString("utf8");
			}
			let localMtime = "";
			try { localMtime = (await stat(target)).mtime.toISOString(); } catch { /* not present locally */ }
			if (newer(updated, localMtime)) { await mkdir(dirname(target), { recursive: true, mode: 0o700 }); await writeFile(target, content, { mode: 0o600 }); pulled += 1; }
		}
		if (newer(updated, maxTimestamp)) maxTimestamp = updated;
	}
	if (maxTimestamp !== pullWatermark) setWatermark("pull-projects", "cloud_files", maxTimestamp);
	return { pushed, pulled };
}

function redactTranscript(line: string): string {
	const patterns: Array<[RegExp, string]> = [
		[/\bsk-[a-zA-Z0-9_-]{20,200}\b/gi, "[REDACTED_API_KEY]"],
		[/\b(?:ghp_[a-zA-Z0-9]{30,42}|github_pat_[a-zA-Z0-9_]{50,100})\b/g, "[REDACTED_GITHUB_TOKEN]"],
		[/\b(?:glpat-[a-zA-Z0-9_-]{20,40}|hf_[a-zA-Z0-9]{30,50})\b/g, "[REDACTED_ACCESS_TOKEN]"],
		[/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
		[/(aws_?secret[_a-z]*\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi, "$1[REDACTED_AWS_SECRET]"],
		[/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED_GOOGLE_KEY]"],
		[/\bxox[baprs]-[0-9A-Za-z-]{10,72}\b/g, "[REDACTED_SLACK_TOKEN]"],
		[/\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b/g, "[REDACTED_STRIPE_KEY]"],
		[/\bnpm_[A-Za-z0-9]{36}\b/g, "[REDACTED_NPM_TOKEN]"],
		[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
		[/((?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, "$1[REDACTED]"],
		[/-----BEGIN\s+([A-Z0-9\s]+)PRIVATE KEY-----[\s\S]+?-----END\s+([A-Z0-9\s]+)PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY_BLOCK]"],
		[/(Authorization:\s*Bearer\s+)[a-zA-Z0-9_.-]{20,}/gi, "$1[REDACTED_BEARER_TOKEN]"],
	];
	let result = line;
	for (const [pattern, replacement] of patterns) result = result.replace(pattern, replacement);
	return result;
}

function isoTimestamp(raw: string | undefined): string {
	if (!raw) return nowIso();
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : nowIso();
}

function jsonlLines(content: string): string[] {
	if (!content) return [];
	const lines = content.split(/\r?\n/);
	if (lines.at(-1) === "" && /\r?\n$/.test(content)) lines.pop();
	return lines;
}

function isUserSessionId(sessionId: string): boolean {
	return /^[A-Za-z0-9._-]{1,128}$/.test(sessionId) && !sessionId.startsWith("subagent-") && !sessionId.startsWith("task-session-");
}

async function syncConversations(value: CloudAuth): Promise<{ pushed: number; pulled: number }> {
	const directory = join(dataDir, "sessions");
	try { if (!(await stat(directory)).isDirectory()) return { pushed: 0, pulled: 0 }; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { pushed: 0, pulled: 0 }; throw error; }
	const passphrase = getKv(scopedKey("cloud:secret:pass"))?.value ?? "";
	let salt = "";
	if (passphrase) {
		const secrets = await selectRows(value, "cloud_secrets", "name=eq.models&select=salt&limit=1");
		salt = typeof secrets[0]?.salt === "string" ? secrets[0].salt : "";
		if (!salt) throw new Error("conversation encryption key is unavailable; refusing to upload unencrypted transcripts while a passphrase is set");
	}
	const mode = passphrase && salt ? "enc" : "plain";
	const encryptionKey = mode === "enc" ? await deriveKey(passphrase, salt) : null;
	const keyCache = new Map<string, Buffer>();
	if (encryptionKey) keyCache.set(salt, encryptionKey);
	let pushed = 0; let pulled = 0;
	const entries = await readdir(directory, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".jsonl")) continue;
		const sessionId = entry.name.slice(0, -6);
		if (!isUserSessionId(sessionId)) continue;
		const sessionPath = join(directory, entry.name);
		const content = await readFile(sessionPath, "utf8");
		const watermarkKey = scopedKey(`cloud:conv:wm:${sessionId}:${mode}`);
		const parsedSequence = Number.parseInt(getKv(watermarkKey)?.value ?? "-1", 10);
		const lastSequence = Number.isFinite(parsedSequence) ? parsedSequence : -1;
		const lines = jsonlLines(content);
		let firstUser = ""; let model = ""; let lastTimestamp = "";
		for (const line of lines) {
			try {
				const row = JSON.parse(line) as Record<string, any>;
				if (row.type === "message") {
					const message = row.message as Record<string, any> | undefined;
					if (message?.role === "user" && !firstUser && Array.isArray(message.content)) {
						const text = message.content.find((item: any) => typeof item?.text === "string")?.text;
						if (typeof text === "string") firstUser = [...text].slice(0, 48).join("");
					}
					if (typeof message?.model === "string") model = message.model;
				}
				if (typeof row.timestamp === "string") lastTimestamp = row.timestamp;
			} catch { /* malformed line will still be synced as opaque transcript data */ }
		}
		for (let start = Math.max(0, lastSequence + 1); start < lines.length; start += 200) {
			const rows: Array<Record<string, unknown>> = [];
			for (let seq = start; seq < Math.min(lines.length, start + 200); seq += 1) {
				const line = lines[seq]!;
				let raw: Record<string, unknown>;
				try { raw = JSON.parse(line) as Record<string, unknown>; } catch { raw = { raw: line }; }
				const messageId = typeof raw.id === "string" ? raw.id : `line-${seq}`;
				let payload: unknown;
				if (mode === "enc") {
					const nonce = randomBytes(12);
					payload = { __enc: { v: 1, salt, nonce: b64(nonce), ct: encrypt(encryptionKey!, nonce, Buffer.from(line, "utf8")) } };
				} else {
					const redacted = redactTranscript(line);
					try { payload = JSON.parse(redacted); } catch { payload = { raw: redacted }; }
				}
				rows.push({ conversation_id: sessionId, message_id: messageId, seq, payload, updated_at: isoTimestamp(typeof raw.timestamp === "string" ? raw.timestamp : undefined) });
			}
			pushed += await pushRows(value, MESSAGES_TABLE, rows);
			setKv(watermarkKey, String(Math.min(lines.length - 1, start + 199)));
		}
		pushed += await pushRows(value, CONVERSATIONS_TABLE, [{ id: sessionId, name: firstUser ? redactTranscript(firstUser) : null, model: model || null, updated_at: isoTimestamp(lastTimestamp || undefined) }]);
	}
	const conversationWatermarkKey = scopedKey(`cloud:wm:pull:${CONVERSATIONS_TABLE}`);
	const conversationWatermark = getKv(conversationWatermarkKey)?.value ?? "";
	let offset = 0; let maxConversationTimestamp = conversationWatermark;
	for (;;) {
		const params = new URLSearchParams({ select: "id,updated_at", order: "updated_at.asc,id.asc", limit: "500", offset: String(offset) });
		if (conversationWatermark) params.set("updated_at", `gt.${isoTimestamp(conversationWatermark)}`);
		const rows = await selectRows(value, CONVERSATIONS_TABLE, params.toString());
		for (const row of rows) {
			const sessionId = typeof row.id === "string" ? row.id : "";
			if (!isUserSessionId(sessionId)) continue;
			const updated = typeof row.updated_at === "string" ? row.updated_at : "";
			const sessionPath = join(directory, `${sessionId}.jsonl`);
			let localCount = 0;
			try { localCount = jsonlLines(await readFile(sessionPath, "utf8")).length; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			let msgOffset = 0;
			for (;;) {
				const msgParams = new URLSearchParams({ conversation_id: `eq.${sessionId}`, seq: `gte.${localCount}`, order: "seq.asc", limit: "1000", offset: String(msgOffset), select: "seq,payload" });
				const messages = await selectRows(value, MESSAGES_TABLE, msgParams.toString());
				if (messages.length) {
					await mkdir(directory, { recursive: true, mode: 0o700 });
					for (const message of messages) {
						const payload = message.payload;
						if (!payload || typeof payload !== "object") continue;
						const encrypted = (payload as Record<string, unknown>).__enc as Record<string, unknown> | undefined;
						let line: string;
						if (encrypted) {
							if (!passphrase || typeof encrypted.salt !== "string" || typeof encrypted.nonce !== "string" || typeof encrypted.ct !== "string") continue;
							let key = keyCache.get(encrypted.salt);
							if (!key) { key = await deriveKey(passphrase, encrypted.salt); keyCache.set(encrypted.salt, key); }
						line = decrypt(key, unb64(encrypted.nonce), encrypted.ct).toString("utf8");
						} else line = JSON.stringify(payload);
						await writeFile(sessionPath, `${line}\n`, { flag: "a", mode: 0o600 }); pulled += 1;
					}
				}
				if (messages.length < 1000) break;
				msgOffset += messages.length;
			}
			if (newer(updated, maxConversationTimestamp)) maxConversationTimestamp = updated;
		}
		if (rows.length < 500) break;
		offset += rows.length;
	}
	if (maxConversationTimestamp !== conversationWatermark) setKv(conversationWatermarkKey, maxConversationTimestamp);
	return { pushed, pulled };
}

export async function cloudStatus(): Promise<CloudSyncStatus> { updatePassphraseStatus(); return { ...state }; }
export async function cloudSetAuth(input: Record<string, unknown>): Promise<CloudSyncStatus> {
	assertNodeWritesEnabled();
	if (typeof input.url !== "string" || typeof input.anonKey !== "string" || typeof input.accessToken !== "string" || !input.accessToken) throw new Error("cloud_set_auth requires url and accessToken");
	const candidate: CloudAuth = { url: validateUrl(input.url), anonKey: input.anonKey, accessToken: input.accessToken, expiresAt: typeof input.expiresAt === "number" ? input.expiresAt : 0, userId: "" };
	candidate.userId = await verifyAuth(candidate);
	const owner = accountOwner(candidate);
	const previous = getKv("cloud:owner")?.value;
	if (previous && previous !== owner) throw new Error("cloud account switch refused: local data belongs to another account; use a separate data directory");
	if (!previous) {
		const db = open();
		try {
			const hasLegacy = (db.prepare("SELECT key FROM key_values WHERE key LIKE 'cloud:%'").all() as Array<{ key: string }>).some((row) => row.key !== "cloud:owner" && !row.key.startsWith("cloud:acct:"));
			if (hasLegacy) throw new Error("cloud legacy state has no verified owner; refusing to mix it with an account");
		} finally { db.close(); }
	}
	setKv("cloud:owner", owner);
	auth = candidate;
	state = { ...state, configured: true, signedIn: true, authRequired: false, lastError: null };
	return cloudSyncNow();
}
export async function cloudClearAuth(): Promise<{ signedIn: false }> { auth = null; state = { ...state, signedIn: false }; return { signedIn: false }; }
export async function cloudSyncNow(): Promise<CloudSyncStatus> {
	if (syncPromise) return syncPromise;
	if (!auth) { updatePassphraseStatus(); return { ...state }; }
	const current = auth;
	syncPromise = (async () => {
		let pushed = 0; let pulled = 0; let firstError: string | null = null; let authRequired = false;
		for (const table of ["cloud_kv", "cloud_tasks", "cloud_task_runs"] as const) {
			try { const result = await syncTable(current, table); pushed += result.pushed; pulled += result.pulled; }
			catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (message.includes("401") || message.includes("auth_required")) authRequired = true;
				firstError ??= message;
			}
		}
		try { const result = await syncFiles(current); pushed += result.pushed; pulled += result.pulled; }
		catch (error) { const message = error instanceof Error ? error.message : String(error); if (message.includes("401") || message.includes("auth_required")) authRequired = true; firstError ??= message; }
		try { const result = await syncSecrets(current); pushed += result.pushed; pulled += result.pulled; }
		catch (error) { const message = error instanceof Error ? error.message : String(error); if (message.includes("401") || message.includes("auth_required")) authRequired = true; firstError ??= message; }
		try { const result = await syncProjects(current); pushed += result.pushed; pulled += result.pulled; }
		catch (error) { const message = error instanceof Error ? error.message : String(error); if (message.includes("401") || message.includes("auth_required")) authRequired = true; firstError ??= message; }
		try { const result = await syncConversations(current); pushed += result.pushed; pulled += result.pulled; }
		catch (error) { const message = error instanceof Error ? error.message : String(error); if (message.includes("401") || message.includes("auth_required")) authRequired = true; firstError ??= message; }
		updatePassphraseStatus();
		state = { configured: true, signedIn: true, authRequired, lastSyncAt: nowIso(), lastError: firstError, partial: partialNotice, pushed, pulled, passphraseSet: state.passphraseSet };
		return { ...state };
	})();
	try { return await syncPromise; } finally { syncPromise = null; }
}
async function syncSecrets(value: CloudAuth): Promise<{ pushed: number; pulled: number }> {
	const passphrase = getKv(scopedKey("cloud:secret:pass"))?.value ?? "";
	if (!passphrase) return { pushed: 0, pulled: 0 };
	const table = "cloud_secrets";
	const name = "models";
	const path = join(dataDir, "agent", "models.json");
	let content = "";
	try { content = await readFile(path, "utf8"); } catch { /* no local provider configuration */ }
	let mtime = nowIso();
	try { mtime = (await stat(path)).mtime.toISOString(); } catch { /* new file */ }
	const pushKey = scopedKey("cloud:push:wm:cloud_secrets");
	const lastPush = getKv(pushKey)?.value ?? "";
	const saltRows = await selectRows(value, table, `name=eq.${encodeURIComponent(name)}&select=salt&limit=1`);
	let salt = typeof saltRows[0]?.salt === "string" ? saltRows[0].salt as string : "";
	let pushed = 0;
	if (!salt || ((newer(mtime, lastPush) || !lastPush) && content.trim())) {
		if (!salt) salt = b64(randomBytes(16));
		const nonce = randomBytes(12);
		const key = await deriveKey(passphrase, salt);
		const ciphertext = content.trim() ? encrypt(key, nonce, Buffer.from(content, "utf8")) : "";
		pushed = await upsertRows(value, table, "user_id,name", [{ name, salt, nonce: b64(nonce), ciphertext, updated_at: nowIso() }]);
		setKv(pushKey, mtime);
	}
	const pullKey = scopedKey(`cloud:pull:wm:${table}`);
	const pullWatermark = getKv(pullKey)?.value ?? "";
	const query = `name=eq.${encodeURIComponent(name)}&select=*&order=updated_at.asc&limit=10${pullWatermark ? `&updated_at=gt.${encodeURIComponent(pullWatermark)}` : ""}`;
	const rows = await selectRows(value, table, query);
	let pulled = 0; let max = pullWatermark;
	for (const row of rows) {
		const ts = typeof row.updated_at === "string" ? row.updated_at : "";
		if (newer(ts, max)) max = ts;
		const remoteSalt = typeof row.salt === "string" ? row.salt : "";
		const nonce = typeof row.nonce === "string" ? row.nonce : "";
		const ciphertext = typeof row.ciphertext === "string" ? row.ciphertext : "";
		if (!remoteSalt || !nonce || !ciphertext) continue;
		const plain = await deriveKey(passphrase, remoteSalt).then((key) => decrypt(key, unb64(nonce), ciphertext));
		const local = content;
		const remote = plain.toString("utf8");
		if (remote !== local) {
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await writeFile(path, remote, { mode: 0o600 });
			content = remote; pulled += 1;
		}
	}
	if (max !== pullWatermark) setKv(pullKey, max);
	return { pushed, pulled };
}
export async function cloudSetPassphrase(input: unknown): Promise<CloudSyncStatus> {
	assertNodeWritesEnabled();
	if (typeof input !== "string" || !input.trim()) throw new Error("passphrase must not be empty");
	setKv(scopedKey("cloud:secret:pass"), input.trim());
	setKv(scopedKey("cloud:push:wm:cloud_secrets"), "");
	setKv(scopedKey("cloud:wm:push-projects:cloud_files"), "");
	setKv(scopedKey("cloud:wm:pull-projects:cloud_files"), "");
	setKv(scopedKey(`cloud:wm:pull:${CONVERSATIONS_TABLE}`), "");
	const db = open();
	try {
		for (const row of db.prepare("SELECT key FROM key_values WHERE key LIKE ?").all(`${scopedKey("cloud:conv:wm:")}%`) as Array<{ key: string }>) setKv(row.key, "");
	} finally { db.close(); }
	updatePassphraseStatus();
	return auth ? cloudSyncNow() : { ...state };
}
export async function cloudClearPassphrase(): Promise<CloudSyncStatus> { assertNodeWritesEnabled(); setKv(scopedKey("cloud:secret:pass"), ""); updatePassphraseStatus(); return { ...state }; }
export function startCloudSyncLoop(): void {
	const timer = setInterval(() => { if (auth) void cloudSyncNow().catch((error) => console.warn(`[cloud-sync] periodic sync failed: ${error instanceof Error ? error.message : String(error)}`)); }, 60_000);
	timer.unref();
}
export async function cloudRegisterProject(path: unknown): Promise<{ registered: boolean }> {
	assertNodeWritesEnabled();
	if (typeof path !== "string" || !path.trim() || !isAbsolute(path)) return { registered: false };
	try {
		const root = await realpath(resolve(path));
		const memoryDir = join(root, ".pi", "memory");
		if (!existsSync(memoryDir)) return { registered: false };
		const key = scopedKey("cloud:projects");
		let roots: string[] = [];
		try { const parsed: unknown = JSON.parse(getKv(key)?.value ?? "[]"); if (Array.isArray(parsed)) roots = parsed.filter((item): item is string => typeof item === "string"); } catch { /* discard malformed local project list */ }
		if (!roots.includes(root)) { roots.push(root); if (roots.length > 50) roots = roots.slice(-50); setKv(key, JSON.stringify(roots)); }
		if (auth) void cloudSyncNow().catch(() => undefined);
		return { registered: true };
	} catch { return { registered: false }; }
}
