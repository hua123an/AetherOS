import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { databasePath, assertNodeWritesEnabled } from "./paths.js";
import { getAppSettings, updateAppSettings } from "./conversation-config.js";

const PAIR_CODE_KEY = "lan:pairing";
const DEVICES_KEY = "lan:devices";
const DEFAULT_PORT = 8765;
const PAIR_TTL_SECONDS = 300;
const MAX_PAIR_ATTEMPTS = 5;
const PAIR_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 1024;
const EVENT_BATCH_MS = 200;

type LanSocket = {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	on(event: string, listener: (...args: unknown[]) => void): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
};
type WebSocketServerLike = {
	on(event: string, listener: (...args: unknown[]) => void): void;
	close(callback?: () => void): void;
};
type WebSocketServerConstructor = new (options: Record<string, unknown>) => WebSocketServerLike;
type LanClient = { socket: LanSocket; token: string; watched: Set<string>; batch: unknown[] };
type LanCallbacks = {
	listSessions: () => Promise<Array<{ sessionId: string }>>;
	watch: (sessionId: string, since?: number) => Promise<unknown>;
	prompt: (sessionId: string, text: string) => Promise<unknown>;
	abort: (sessionId: string) => boolean;
};

const require = createRequire(import.meta.url);
const WebSocketServer = (require("ws") as { WebSocketServer: WebSocketServerConstructor }).WebSocketServer;
const pairAttempts = new Map<string, number[]>();
const clients = new Set<LanClient>();
let lanServer: WebSocketServerLike | undefined;
let batchTimer: NodeJS.Timeout | undefined;
let authTimer: NodeJS.Timeout | undefined;

function db(): DatabaseSync {
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const connection = new DatabaseSync(databasePath);
	connection.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
	return connection;
}

function readKey(key: string): string | undefined {
	const connection = db();
	try { return (connection.prepare("SELECT value FROM key_values WHERE key=?").get(key) as { value?: string } | undefined)?.value; }
	finally { connection.close(); }
}

function writeKey(key: string, value: string): void {
	assertNodeWritesEnabled();
	const connection = db();
	try {
		connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
			.run(key, value, new Date().toISOString());
	} finally { connection.close(); }
}

function devices(): string[] {
	try {
		const parsed: unknown = JSON.parse(readKey(DEVICES_KEY) ?? "[]");
		return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
	} catch { return []; }
}

function consumePairingAttempt(ip: string): boolean {
	const now = Date.now();
	for (const [address, attempts] of pairAttempts) {
		const recent = attempts.filter((at) => now - at < PAIR_WINDOW_MS);
		if (recent.length) pairAttempts.set(address, recent); else pairAttempts.delete(address);
	}
	if (!pairAttempts.has(ip) && pairAttempts.size >= MAX_TRACKED_IPS) return false;
	const recent = pairAttempts.get(ip) ?? [];
	if (recent.length >= MAX_PAIR_ATTEMPTS) return false;
	recent.push(now);
	pairAttempts.set(ip, recent);
	return true;
}

function send(socket: LanSocket, payload: unknown): void {
	if (socket.readyState === 1) socket.send(JSON.stringify(payload));
}

function parseFrame(value: unknown): Record<string, unknown> | undefined {
	try {
		const raw = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
	} catch { return undefined; }
}

async function authorize(frame: Record<string, unknown>): Promise<string | undefined> {
	if (typeof frame.token === "string" && devices().includes(frame.token)) return frame.token;
	if (typeof frame.code !== "string") return undefined;
	assertNodeWritesEnabled();
	const connection = db();
	try {
		connection.exec("BEGIN IMMEDIATE");
		const codeRow = connection.prepare("SELECT value FROM key_values WHERE key=?").get(PAIR_CODE_KEY) as { value?: string } | undefined;
		let pair: Record<string, unknown> = {};
		try { pair = JSON.parse(codeRow?.value ?? "{}") as Record<string, unknown>; } catch { /* invalid or absent code */ }
		if (pair.code !== frame.code || typeof pair.expires !== "number" || Math.floor(Date.now() / 1000) > pair.expires) {
			connection.exec("ROLLBACK");
			return undefined;
		}
		const devicesRow = connection.prepare("SELECT value FROM key_values WHERE key=?").get(DEVICES_KEY) as { value?: string } | undefined;
		let known: string[] = [];
		try { const parsed: unknown = JSON.parse(devicesRow?.value ?? "[]"); if (Array.isArray(parsed)) known = parsed.filter((item): item is string => typeof item === "string"); } catch { /* reset invalid list */ }
		const token = randomUUID();
		known.push(token);
		const now = new Date().toISOString();
		connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(DEVICES_KEY, JSON.stringify(known), now);
		connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(PAIR_CODE_KEY, "", now);
		connection.exec("COMMIT");
		return token;
	} catch (error) {
		try { connection.exec("ROLLBACK"); } catch { /* no open transaction */ }
		throw error;
	} finally { connection.close(); }
}

export async function getLanStatus(): Promise<Record<string, unknown>> {
	const settings = await getAppSettings();
	let code: string | null = null;
	try {
		const value = JSON.parse(readKey(PAIR_CODE_KEY) ?? "{}") as Record<string, unknown>;
		if (typeof value.code === "string") code = value.code;
	} catch { /* no valid pending code */ }
	return { enabled: settings.lanEnabled === true, port: typeof settings.lanPort === "number" ? settings.lanPort : DEFAULT_PORT, pairedDevices: devices().length, code };
}

export async function setLanEnabled(enabled: boolean): Promise<Record<string, unknown>> {
	const settings = await getAppSettings();
	await updateAppSettings({ lanEnabled: enabled, lanPort: typeof settings.lanPort === "number" ? settings.lanPort : DEFAULT_PORT });
	return getLanStatus();
}

export async function beginLanPairing(): Promise<{ code: string; expiresInSec: number }> {
	const settings = await getAppSettings();
	await updateAppSettings({ lanEnabled: true, lanPort: typeof settings.lanPort === "number" ? settings.lanPort : DEFAULT_PORT });
	const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
	writeKey(PAIR_CODE_KEY, JSON.stringify({ code, expires: Math.floor(Date.now() / 1000) + PAIR_TTL_SECONDS }));
	return { code, expiresInSec: PAIR_TTL_SECONDS };
}

export function revokeLanDevices(): { revoked: boolean } {
	assertNodeWritesEnabled();
	const connection = db();
	try {
		connection.exec("BEGIN IMMEDIATE");
		const now = new Date().toISOString();
		for (const [key, value] of [[DEVICES_KEY, "[]"], [PAIR_CODE_KEY, ""]]) {
			connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(key, value, now);
		}
		connection.exec("COMMIT");
	} catch (error) { try { connection.exec("ROLLBACK"); } catch { /* no open transaction */ } throw error; }
	finally { connection.close(); }
	for (const client of clients) client.socket.close(4001, "paired devices revoked");
	return { revoked: true };
}

export async function startLanServer(callbacks: LanCallbacks): Promise<void> {
	const settings = await getAppSettings();
	if (settings.lanEnabled !== true || lanServer) return;
	const port = typeof settings.lanPort === "number" && Number.isInteger(settings.lanPort) && settings.lanPort > 0 && settings.lanPort <= 65535 ? settings.lanPort : DEFAULT_PORT;
	const server = new WebSocketServer({ host: "0.0.0.0", port, maxPayload: 1024 * 1024, perMessageDeflate: false });
	lanServer = server;
	server.on("listening", () => console.log(`[lan] WebSocket listening on 0.0.0.0:${port}`));
	server.on("error", (error: unknown) => console.error(`[lan] listener unavailable: ${error instanceof Error ? error.message : String(error)}`));
	server.on("connection", (socketValue: unknown, requestValue: unknown) => {
		const socket = socketValue as LanSocket;
		const request = requestValue as { socket?: { remoteAddress?: string } };
		const ip = request.socket?.remoteAddress ?? "unknown";
		void (async () => {
			let pairFrame: Record<string, unknown> | undefined;
			try {
				pairFrame = await new Promise<Record<string, unknown> | undefined>((resolvePromise, reject) => {
					const timer = setTimeout(() => reject(new Error("pairing frame timeout")), 5000);
					socket.once("message", (raw: unknown, isBinary?: unknown) => { clearTimeout(timer); resolvePromise(isBinary === true ? undefined : parseFrame(raw)); });
					socket.once("close", () => { clearTimeout(timer); reject(new Error("socket closed before pairing")); });
				});
				if (!pairFrame) throw new Error("invalid pairing frame");
				if ("code" in pairFrame && !consumePairingAttempt(ip)) { send(socket, { type: "error", error: "pairing_rate_limited" }); socket.close(4003, "pairing rate limited"); return; }
				const token = await authorize(pairFrame);
				if (!token) { send(socket, { type: "error", error: "bad_code" }); socket.close(4003, "pairing rejected"); return; }
				send(socket, { type: "paired", token });
				const client: LanClient = { socket, token, watched: new Set(), batch: [] };
				clients.add(client);
				const cleanup = () => clients.delete(client);
				socket.on("close", cleanup);
				socket.on("error", cleanup);
				socket.on("message", (raw: unknown, isBinary?: unknown) => { if (isBinary !== true) void handleRequest(client, parseFrame(raw), callbacks); });
			} catch (error) {
				console.warn(`[lan] client ${ip} disconnected: ${error instanceof Error ? error.message : String(error)}`);
				socket.close(4003, "pairing failed");
			}
		})();
	});
	batchTimer = setInterval(() => {
		for (const client of clients) if (client.batch.length) { send(client.socket, { type: "lan_events", events: client.batch }); client.batch = []; }
	}, EVENT_BATCH_MS);
	authTimer = setInterval(() => {
		const known = new Set(devices());
		for (const client of clients) if (!known.has(client.token)) client.socket.close(4001, "paired device revoked");
	}, 1000);
}

async function handleRequest(client: LanClient, request: Record<string, unknown> | undefined, callbacks: LanCallbacks): Promise<void> {
	if (!request) return;
	const id = typeof request.id === "string" ? request.id : "";
	const kind = typeof request.type === "string" ? request.type : "";
	try {
		if (!devices().includes(client.token)) throw new Error("paired device was revoked");
		let data: unknown;
		switch (kind) {
			case "lan_ping": data = { pong: true }; break;
			case "lan_watch": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				if (!sessionId) throw new Error("sessionId required");
				if (!(await callbacks.listSessions()).some((session) => session.sessionId === sessionId)) throw new Error(`unknown session: ${sessionId}`);
				client.watched.add(sessionId);
				data = { watching: true, snapshot: await callbacks.watch(sessionId, typeof request.since === "number" ? request.since : undefined) };
				break;
			}
			case "lan_prompt": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				const text = typeof request.text === "string" ? request.text : "";
				if (!sessionId) throw new Error("sessionId required");
				if (!text.trim() || Buffer.byteLength(text) > 32_000) throw new Error("prompt must be non-empty and at most 32000 bytes");
				data = await callbacks.prompt(sessionId, text);
				break;
			}
			case "lan_abort": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				if (!sessionId) throw new Error("sessionId required");
				data = { aborted: callbacks.abort(sessionId) };
				break;
			}
			default: throw new Error(`unknown request: ${kind}`);
		}
		send(client.socket, { id, ok: true, data });
	} catch (error) {
		send(client.socket, { id, ok: false, error: error instanceof Error ? error.message : String(error) });
	}
}

export function publishLanEvent(sessionId: string, event: unknown): void {
	for (const client of clients) if (client.watched.has(sessionId)) client.batch.push({ sessionId, event });
}

export async function stopLanServer(): Promise<void> {
	if (batchTimer) clearInterval(batchTimer);
	if (authTimer) clearInterval(authTimer);
	batchTimer = undefined;
	authTimer = undefined;
	for (const client of clients) client.socket.close(1001, "Node daemon shutting down");
	clients.clear();
	const server = lanServer;
	lanServer = undefined;
	if (server) await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
}
