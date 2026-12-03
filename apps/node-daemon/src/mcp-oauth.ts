import { createServer, type Server } from "node:http";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformation, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { dataDir } from "./paths.js";

/**
 * OAuth for remote MCP servers (MCP authorization spec): protected-resource metadata
 * discovery, RFC 8414 authorization-server discovery, Dynamic Client Registration and a
 * loopback redirect with PKCE. Tokens are stored locally per server and reused on every
 * reconnect, so a remote MCP endpoint only needs one click to authorize.
 */

const CALLBACK_PORT = Number(process.env.AETHER_MCP_OAUTH_PORT ?? 47_822);

/**
 * The SDK's discovery fetch has no timeout and remote MCP endpoints keep SSE streams open,
 * which made "authorize" hang forever. Every OAuth HTTP call goes through this wrapper.
 */
function oauthFetch(timeoutMs = Number(process.env.AETHER_MCP_OAUTH_TIMEOUT_MS ?? 12_000)): typeof fetch {
	const debug = process.env.AETHER_MCP_OAUTH_DEBUG === "1";
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const startedAt = Date.now();
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
		try {
			const response = await fetch(input, { ...init, signal });
			if (debug) process.stderr.write(`[mcp-oauth] ${response.status} ${url} ${Date.now() - startedAt}ms\n`);
			return response;
		} catch (error) {
			if (debug) process.stderr.write(`[mcp-oauth] ERR ${url} ${Date.now() - startedAt}ms ${error instanceof Error ? error.message : String(error)}\n`);
			throw error;
		}
	}) as typeof fetch;
}

type StoredServerAuth = {
	client?: OAuthClientInformation;
	tokens?: OAuthTokens;
	codeVerifier?: string;
	/** CSRF state for the loopback callback; verified when the code comes back. */
	flowState?: string;
	/** Consent URL captured while authorization is pending. */
	authorizeUrl?: string;
	serverUrl?: string;
	updatedAt: string;
};
type AuthFile = { version: 1; servers: Record<string, StoredServerAuth> };

let cached: AuthFile | undefined;
const pendingServers = new Map<string, { serverUrl: string; port: number }>();
let listener: Server | undefined;
let onAuthorized: ((serverName: string) => void) | undefined;

export function mcpOAuthCallbackUrl(): string {
	return `http://127.0.0.1:${CALLBACK_PORT}/callback`;
}

export function setMcpOAuthAuthorizedHandler(handler: (serverName: string) => void): void {
	onAuthorized = handler;
}

function authFilePath(): string {
	return join(dataDir, "agent", "mcp_oauth.json");
}

async function readAuthFile(): Promise<AuthFile> {
	if (cached) return cached;
	try {
		const raw = JSON.parse(await readFile(authFilePath(), "utf8")) as Partial<AuthFile>;
		cached = { version: 1, servers: raw.servers && typeof raw.servers === "object" ? raw.servers : {} };
	} catch {
		cached = { version: 1, servers: {} };
	}
	return cached;
}

async function writeAuthFile(file: AuthFile): Promise<void> {
	cached = file;
	const target = authFilePath();
	await mkdir(join(dataDir, "agent"), { recursive: true, mode: 0o700 });
	const temp = `${target}.${randomUUID()}.tmp`;
	await writeFile(temp, `${JSON.stringify(file, null, "\t")}\n`, { mode: 0o600 });
	await chmod(temp, 0o600).catch(() => undefined);
	await rename(temp, target);
	await chmod(target, 0o600).catch(() => undefined);
}

class FileOAuthProvider implements OAuthClientProvider {
	constructor(private readonly serverName: string) {}

	get redirectUrl(): string {
		return mcpOAuthCallbackUrl();
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: "AetherOS",
			redirect_uris: [mcpOAuthCallbackUrl()],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
	}

	private async entry(): Promise<StoredServerAuth> {
		const file = await readAuthFile();
		return file.servers[this.serverName] ?? { updatedAt: new Date().toISOString() };
	}

	private async patch(patch: Partial<StoredServerAuth>): Promise<void> {
		const file = await readAuthFile();
		file.servers[this.serverName] = {
			...file.servers[this.serverName],
			...patch,
			updatedAt: new Date().toISOString(),
		};
		await writeAuthFile(file);
	}

	async clientInformation(): Promise<OAuthClientInformation | undefined> {
		return (await this.entry()).client;
	}

	async saveClientInformation(information: OAuthClientInformation): Promise<void> {
		await this.patch({ client: information });
	}

	async tokens(): Promise<OAuthTokens | undefined> {
		return (await this.entry()).tokens;
	}

	async saveTokens(tokens: OAuthTokens): Promise<void> {
		await this.patch({ tokens, authorizeUrl: undefined });
	}

	async redirectToAuthorization(url: URL): Promise<void> {
		await this.patch({ authorizeUrl: url.toString() });
	}

	async state(): Promise<string> {
		const value = randomUUID();
		await this.patch({ flowState: value });
		return value;
	}

	async saveCodeVerifier(verifier: string): Promise<void> {
		await this.patch({ codeVerifier: verifier });
	}

	async codeVerifier(): Promise<string> {
		const stored = (await this.entry()).codeVerifier;
		if (!stored) throw new Error(`MCP 服务 ${this.serverName} 缺少 PKCE 校验串，请重新授权`);
		return stored;
	}

	async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		const file = await readAuthFile();
		const current = file.servers[this.serverName];
		if (!current) return;
		if (scope === "all") delete file.servers[this.serverName];
		else if (scope === "client") delete current.client;
		else if (scope === "tokens") delete current.tokens;
		else if (scope === "verifier") delete current.codeVerifier;
		await writeAuthFile(file);
	}
}

export function mcpOAuthProvider(serverName: string): OAuthClientProvider {
	return new FileOAuthProvider(serverName);
}

export async function storedMcpTokens(serverName: string): Promise<OAuthTokens | undefined> {
	const file = await readAuthFile();
	return file.servers[serverName]?.tokens;
}

export async function pendingMcpAuthorizeUrl(serverName: string): Promise<string | undefined> {
	const file = await readAuthFile();
	return file.servers[serverName]?.authorizeUrl;
}

export async function clearMcpOAuth(serverName: string): Promise<void> {
	const file = await readAuthFile();
	delete file.servers[serverName];
	await writeAuthFile(file);
}

/**
 * Runs discovery + registration. Returns the consent URL when the server needs the user,
 * or `"authorized"` when stored tokens (or none needed) already work.
 */
export async function beginMcpAuthorization(serverName: string, serverUrl: string): Promise<{ status: "authorized" | "redirect"; authorizeUrl?: string }> {
	const provider = new FileOAuthProvider(serverName);
	const file = await readAuthFile();
	if (file.servers[serverName]) {
		file.servers[serverName].authorizeUrl = undefined;
		file.servers[serverName].serverUrl = serverUrl;
		await writeAuthFile(file);
	}
	pendingServers.set(serverName, { serverUrl, port: CALLBACK_PORT });
	let result: Awaited<ReturnType<typeof auth>>;
	try {
		result = await auth(provider, { serverUrl: new URL(serverUrl), fetchFn: oauthFetch() });
	} catch (error) {
		throw new Error(`MCP ${serverName} 的 OAuth 发现失败：${error instanceof Error ? error.message : String(error)}`);
	}
	if (result === "AUTHORIZED") return { status: "authorized" };
	const authorizeUrl = await pendingMcpAuthorizeUrl(serverName);
	ensureCallbackListener();
	return { status: "redirect", ...(authorizeUrl ? { authorizeUrl } : {}) };
}

export async function completeMcpAuthorization(serverName: string, code: string, state?: string): Promise<boolean> {
	const pending = pendingServers.get(serverName);
	if (!pending) return false;
	if (state !== undefined) {
		const stored = (await readAuthFile()).servers[serverName]?.flowState;
		if (!stored || stored !== state) throw new Error("MCP 授权回调的 state 校验失败");
	}
	const provider = new FileOAuthProvider(serverName);
	const result = await auth(provider, { serverUrl: new URL(pending.serverUrl), authorizationCode: code, fetchFn: oauthFetch() });
	if (result === "AUTHORIZED") {
		onAuthorized?.(serverName);
		return true;
	}
	return false;
}

/** Single loopback listener; MCP consent is one flow at a time per server. */
export function ensureCallbackListener(): void {
	if (listener) return;
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", mcpOAuthCallbackUrl());
		const respond = (status: number, message: string) => {
			response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			response.end(`<!doctype html><meta charset="utf-8"><title>AetherOS MCP 授权</title><p>${message}</p>`);
		};
		if (url.pathname !== "/callback") return respond(404, "回调地址无效。");
		const code = url.searchParams.get("code") ?? "";
		const error = url.searchParams.get("error") ?? "";
		if (error) return respond(400, `授权失败：${error}`);
		if (!code) return respond(400, "没有收到授权码。");
		void (async () => {
			// The consent page returns to whichever server asked last; try the one whose
			// stored flow is still incomplete, then fall back to any pending server.
			const returnedState = url.searchParams.get("state") ?? undefined;
			const names = [...pendingServers.keys()];
			for (const name of names) {
				try {
					if (await completeMcpAuthorization(name, code, returnedState)) return respond(200, "授权完成，可以关闭此页面回到 AetherOS。");
				} catch { /* try the next pending server */ }
			}
			respond(400, "授权码无法兑换，请回到 AetherOS 重试。");
		})();
	});
	server.on("error", () => { listener = undefined; });
	server.listen(CALLBACK_PORT, "127.0.0.1");
	listener = server;
}

export function stopCallbackListener(): void {
	listener?.close();
	listener = undefined;
}
