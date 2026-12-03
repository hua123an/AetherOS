import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { beginMcpAuthorization, storedMcpTokens } from "./mcp-oauth.js";
import { dataDir } from "./paths.js";

/**
 * Third-party app authorization (OAuth 2.0 + PKCE over a loopback redirect, or an
 * app-specific authorization code). Credentials and tokens stay in the local data
 * directory; every authorized app is surfaced as an MCP server entry so the agent can
 * use it through the normal tool path.
 */

export type AppAuthKind = "oauth" | "password" | "token";
/** How a remote MCP endpoint expects credentials. */
export type AppRemoteAuthMode = "dcr" | "client-oauth" | "token";
/** How a working app got its credentials: OAuth token, or an IMAP authorization code. */
export type AppConnectionVia = "oauth" | "imap" | "mcp-oauth" | "token";
export type AppTokenStyle = "form" | "basic";
export type AppState = "unconfigured" | "authorizing" | "connected" | "expired" | "error";

type AppProvider = {
	id: string;
	name: string;
	category: "mail" | "productivity" | "developer";
	kind: AppAuthKind;
	scopes: string[];
	authorizeUrl?: string;
	tokenUrl?: string;
	/** Notion authenticates the token request with HTTP Basic client credentials. */
	tokenStyle?: AppTokenStyle;
	/** Provider-specific authorize params (access_type, prompt, owner, user_scope…). */
	authorizeParams?: Record<string, string>;
	/** Slack returns the usable user token under authed_user. */
	nestedTokenPath?: string;
	accountHint?: string;
	mount?: "stdio-mail" | "stdio-google" | "remote-mcp";
	/** Remote MCP endpoints authorize through MCP OAuth (dynamic registration), no client ID. */
	needsClientId?: boolean;
	/** Remote MCP credential style: dynamic registration, a registered OAuth app, or a PAT. */
	authMode?: AppRemoteAuthMode;
	/** False when no tool adapter exists yet, so the UI never promises a working app. */
	available?: boolean;
	remoteUrl?: string;
	/** Password apps (IMAP/SMTP mailboxes) reuse the existing mail MCP server. */
	imapHost?: string;
	smtpHost?: string;
};

const PROVIDERS: AppProvider[] = [
	{
		id: "gmail",
		name: "Gmail",
		category: "mail",
		kind: "oauth",
		scopes: ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/userinfo.email"],
		authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		authorizeParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
		needsClientId: true,
		available: true,
		accountHint: "可选：改用 Google OAuth（需你自己注册 Client ID）；不填则继续用现有 IMAP 授权码",
		mount: "stdio-mail",
	},
	{
		id: "outlook",
		name: "Outlook / Microsoft 365",
		category: "mail",
		kind: "oauth",
		scopes: [
			"offline_access",
			"https://graph.microsoft.com/Mail.ReadWrite",
			"https://graph.microsoft.com/Mail.Send",
			"https://graph.microsoft.com/User.Read",
		],
		authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
		tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
		needsClientId: true,
		available: true,
		accountHint: "需在 Azure 注册应用后填 Client ID；也可用其它邮箱的 IMAP 授权码",
		mount: "stdio-mail",
	},
	{
		id: "google-calendar",
		name: "Google 日历",
		category: "productivity",
		kind: "oauth",
		scopes: ["https://www.googleapis.com/auth/calendar", "https://www.googleapis.com/auth/userinfo.email"],
		authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		authorizeParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
		accountHint: "需在 Google Cloud 注册应用后填 Client ID；授权后可用日历读写工具",
		available: true,
		mount: "stdio-google",
	},
	{
		id: "google-drive",
		name: "Google Drive",
		category: "productivity",
		kind: "oauth",
		scopes: ["https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/drive.readonly"],
		authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		authorizeParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
		accountHint: "需在 Google Cloud 注册应用后填 Client ID；授权后可用 Drive 搜索/读取工具",
		available: true,
		mount: "stdio-google",
	},
	{
		id: "notion",
		name: "Notion",
		category: "productivity",
		kind: "oauth",
		scopes: [],
		authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
		tokenUrl: "https://api.notion.com/v1/oauth/token",
		authorizeParams: { owner: "user" },
		accountHint: "一键接入：动态注册客户端后浏览器授权，无需自己注册应用",
		mount: "remote-mcp",
		needsClientId: false,
		available: true,
		authMode: "dcr",
		remoteUrl: "https://mcp.notion.com/mcp",
	},
	{
		id: "slack",
		name: "Slack",
		category: "productivity",
		kind: "oauth",
		scopes: ["channels:history", "channels:read", "chat:write", "search:read", "users:read"],
		authorizeUrl: "https://slack.com/oauth/v2/authorize",
		tokenUrl: "https://slack.com/api/oauth.v2.access",
		authorizeParams: { user_scope: "channels:history,channels:read,chat:write,search:read,users:read" },
		nestedTokenPath: "authed_user.access_token",
		accountHint: "Slack 不支持动态注册：需在 api.slack.com 建一个 App，填入 Client ID/Secret 后授权",
		mount: "remote-mcp",
		needsClientId: true,
		available: true,
		authMode: "client-oauth",
		remoteUrl: "https://mcp.slack.com/mcp",
	},
	{
		id: "github",
		name: "GitHub",
		category: "developer",
		kind: "token",
		scopes: ["repo", "read:user", "workflow"],
		authorizeUrl: "https://github.com/login/oauth/authorize",
		tokenUrl: "https://github.com/login/oauth/access_token",
		accountHint: "GitHub 的远程 MCP 只认 Personal Access Token：粘贴一个带 repo 权限的 PAT 即可",
		mount: "remote-mcp",
		needsClientId: false,
		available: true,
		authMode: "token",
		remoteUrl: "https://api.githubcopilot.com/mcp/",
	},
	{
		id: "feishu",
		name: "飞书 / Lark",
		category: "productivity",
		kind: "oauth",
		scopes: [],
		authorizeUrl: "https://open.feishu.cn/open-apis/authen/v1/authorize",
		tokenUrl: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
		accountHint: "工具适配器尚未提供（飞书开放平台授权端点也需按平台版本核对），先不要接入",
		available: false,
	},
	{
		id: "qq-mail",
		name: "QQ 邮箱",
		category: "mail",
		kind: "password",
		scopes: [],
		imapHost: "imap.qq.com",
		smtpHost: "smtp.qq.com",
		accountHint: "QQ 邮箱不提供可用的 OAuth 邮箱协议，请填写账号 + 客户端授权码",
	},
	{
		id: "mail-163",
		name: "163 邮箱",
		category: "mail",
		kind: "password",
		scopes: [],
		imapHost: "imap.163.com",
		smtpHost: "smtp.163.com",
		accountHint: "请填写账号 + 客户端授权码（设置 → POP3/SMTP/IMAP 开启）",
	},
	{
		id: "mail-126",
		name: "126 邮箱",
		category: "mail",
		kind: "password",
		scopes: [],
		imapHost: "imap.126.com",
		smtpHost: "smtp.126.com",
		accountHint: "请填写账号 + 客户端授权码（设置 → POP3/SMTP/IMAP 开启）",
	},
];

type ClientCredentials = { clientId: string; clientSecret?: string; updatedAt: string };
type AppToken = {
	accessToken: string;
	refreshToken?: string;
	tokenType?: string;
	scopes?: string[];
	/** Epoch milliseconds; absent means the provider did not report an expiry. */
	expiresAt?: number;
	account?: string;
	obtainedAt: string;
};
type AppAuthFile = {
	version: 1;
	clients: Record<string, ClientCredentials>;
	tokens: Record<string, AppToken>;
};

export type AppCatalogEntry = {
	id: string;
	name: string;
	category: AppProvider["category"];
	kind: AppAuthKind;
	scopes: string[];
	accountHint?: string;
	mount?: AppProvider["mount"];
	needsClientId: boolean;
	available: boolean;
	authMode?: AppRemoteAuthMode;
	state: AppState;
	hasCredentials: boolean;
	via?: AppConnectionVia;
	/** MCP entry that already serves this app (e.g. a mailbox configured before授权中心). */
	mountedName?: string;
	account?: string;
	expiresAt?: string;
	error?: string;
};

type PendingFlow = {
	appId: string;
	state: string;
	codeVerifier: string;
	redirectUri: string;
	server: Server;
	createdAt: number;
	status: "pending" | "connected" | "error";
	error?: string;
};

const pending = new Map<string, PendingFlow>();

/**
 * GitHub/Slack/Notion only accept an exactly registered redirect URI, so the loopback
 * listener uses a fixed port; the settings UI shows this value for app registration.
 */
export const APP_OAUTH_PORT = Number(process.env.AETHER_OAUTH_PORT ?? 47_821);
export function appOAuthRedirectUri(): string {
	return `http://127.0.0.1:${APP_OAUTH_PORT}/callback`;
}
let mountedHandler: ((appId: string) => Promise<void>) | undefined;
let legacyReader: ((appId: string) => Promise<{ account?: string; serverName: string } | null>) | undefined;
let unmountedHandler: ((appId: string) => Promise<void>) | undefined;

export function appAuthFilePath(): string {
	return join(dataDir, "agent", "app_auth.json");
}

/** index.ts registers how an authorization translates into an MCP server entry. */
export function setAppMountHandlers(handlers: {
	onMount?: (appId: string) => Promise<void>;
	onUnmount?: (appId: string) => Promise<void>;
}): void {
	mountedHandler = handlers.onMount;
	unmountedHandler = handlers.onUnmount;
}

/**
 * Mailboxes configured before the authorization center existed already carry working
 * IMAP credentials in their MCP entry; report them as connected instead of asking again.
 */
export function setLegacyAppReader(reader: (appId: string) => Promise<{ account?: string; serverName: string } | null>): void {
	legacyReader = reader;
}

export function appProvider(id: string): AppProvider | undefined {
	return PROVIDERS.find((provider) => provider.id === id);
}

async function readAuthFile(): Promise<AppAuthFile> {
	try {
		const raw = JSON.parse(await readFile(appAuthFilePath(), "utf8")) as Partial<AppAuthFile>;
		return {
			version: 1,
			clients: raw.clients && typeof raw.clients === "object" ? raw.clients : {},
			tokens: raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {},
		};
	} catch {
		return { version: 1, clients: {}, tokens: {} };
	}
}

async function writeAuthFile(file: AppAuthFile): Promise<void> {
	const target = appAuthFilePath();
	await mkdir(join(dataDir, "agent"), { recursive: true, mode: 0o700 });
	const temp = `${target}.${randomUUID()}.tmp`;
	await writeFile(temp, `${JSON.stringify(file, null, "\t")}\n`, { mode: 0o600 });
	await chmod(temp, 0o600).catch(() => undefined);
	await rename(temp, target);
	await chmod(target, 0o600).catch(() => undefined);
}

function describeState(provider: AppProvider, file: AppAuthFile): AppState {
	if (provider.kind === "password") return file.tokens[provider.id] ? "connected" : "unconfigured";
	const flow = [...pending.values()].find((entry) => entry.appId === provider.id);
	if (flow?.status === "pending") return "authorizing";
	if (flow?.status === "error") return "error";
	const token = file.tokens[provider.id];
	if (!token) return "unconfigured";
	if (token.expiresAt && token.expiresAt <= Date.now() && !token.refreshToken) return "expired";
	return "connected";
}

export async function listAppCatalog(): Promise<AppCatalogEntry[]> {
	const file = await readAuthFile();
	const entries: AppCatalogEntry[] = [];
	for (const provider of PROVIDERS) {
		const token = file.tokens[provider.id];
		const flow = [...pending.values()].find((entry) => entry.appId === provider.id);
		const legacy = token ? null : await legacyReader?.(provider.id).catch(() => null) ?? null;
		const mcpToken = provider.mount === "remote-mcp" ? await storedMcpTokens(provider.id).catch(() => undefined) : undefined;
		const state: AppState = flow?.status === "pending"
			? "authorizing"
			: flow?.status === "error"
				? "error"
				: token
					? token.expiresAt && token.expiresAt <= Date.now() && !token.refreshToken ? "expired" : "connected"
					: mcpToken ? "connected" : legacy ? "connected" : "unconfigured";
		const account = token?.account ?? legacy?.account;
		entries.push({
			id: provider.id,
			name: provider.name,
			category: provider.category,
			kind: provider.kind,
			scopes: provider.scopes,
			...(provider.accountHint ? { accountHint: provider.accountHint } : {}),
			...(provider.mount ? { mount: provider.mount } : {}),
			state,
			hasCredentials: Boolean(file.clients[provider.id]?.clientId),
			needsClientId: provider.needsClientId !== false,
			available: provider.available !== false,
			...(provider.authMode ? { authMode: provider.authMode } : {}),
			...(token ? { via: provider.kind === "token" ? ("token" as const) : ("oauth" as const) } : mcpToken ? { via: "mcp-oauth" as const } : legacy ? { via: "imap" as const } : {}),
			...(legacy ? { mountedName: legacy.serverName } : {}),
			...(account ? { account } : {}),
			...(token?.expiresAt ? { expiresAt: new Date(token.expiresAt).toISOString() } : {}),
			...(flow?.status === "error" && flow.error ? { error: flow.error } : {}),
		});
	}
	return entries;
}

export async function saveAppCredentials(appId: string, input: { clientId?: unknown; clientSecret?: unknown }): Promise<AppCatalogEntry[]> {
	const provider = appProvider(appId);
	if (!provider) throw new Error(`未知应用: ${appId}`);
	if (provider.kind !== "oauth") throw new Error(`${provider.name} 使用授权码登录，不需要 OAuth 凭据`);
	const clientId = typeof input.clientId === "string" ? input.clientId.trim() : "";
	if (!clientId) throw new Error("请填写 OAuth Client ID");
	const clientSecret = typeof input.clientSecret === "string" ? input.clientSecret.trim() : "";
	const file = await readAuthFile();
	file.clients[appId] = {
		clientId,
		...(clientSecret ? { clientSecret } : {}),
		updatedAt: new Date().toISOString(),
	};
	await writeAuthFile(file);
	return listAppCatalog();
}

export async function disconnectApp(appId: string): Promise<AppCatalogEntry[]> {
	const provider = appProvider(appId);
	if (!provider) throw new Error(`未知应用: ${appId}`);
	const file = await readAuthFile();
	delete file.tokens[appId];
	await writeAuthFile(file);
	await unmountedHandler?.(appId).catch(() => undefined);
	return listAppCatalog();
}

/** Read-only access to one stored app token; used by home-digest, never writes. */
export async function storedAppToken(appId: string): Promise<{ accessToken: string; account?: string } | null> {
	const file = await readAuthFile();
	const token = file.tokens[appId];
	return token?.accessToken ? { accessToken: token.accessToken, ...(token.account ? { account: token.account } : {}) } : null;
}

/** Token apps (e.g. GitHub PAT) keep a static bearer credential. */
export async function saveAppToken(appId: string, input: { token?: unknown }): Promise<AppCatalogEntry[]> {
	const provider = appProvider(appId);
	if (!provider || provider.kind !== "token") throw new Error(`未知令牌应用: ${appId}`);
	const token = typeof input.token === "string" ? input.token.trim() : "";
	if (token.length < 8) throw new Error("请填写有效的访问令牌");
	const file = await readAuthFile();
	file.tokens[appId] = { accessToken: token, obtainedAt: new Date().toISOString() };
	await writeAuthFile(file);
	await mountedHandler?.(appId).catch(() => undefined);
	return listAppCatalog();
}

/** Mailbox apps keep an app-specific authorization code instead of an OAuth token. */
export async function saveMailboxAccount(appId: string, input: { account?: unknown; authCode?: unknown }): Promise<AppCatalogEntry[]> {
	const provider = appProvider(appId);
	if (!provider || provider.kind !== "password") throw new Error(`未知邮箱应用: ${appId}`);
	const account = typeof input.account === "string" ? input.account.trim() : "";
	const authCode = typeof input.authCode === "string" ? input.authCode.trim() : "";
	if (!account || !authCode) throw new Error("请填写邮箱账号与客户端授权码");
	const file = await readAuthFile();
	file.tokens[appId] = {
		accessToken: authCode,
		account,
		obtainedAt: new Date().toISOString(),
	};
	await writeAuthFile(file);
	await mountedHandler?.(appId).catch(() => undefined);
	return listAppCatalog();
}

function base64Url(buffer: Buffer): string {
	return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pkcePair(): { verifier: string; challenge: string } {
	const verifier = base64Url(randomBytes(48));
	return { verifier, challenge: base64Url(createHash("sha256").update(verifier).digest()) };
}

function readNested(payload: Record<string, unknown>, path: string): unknown {
	return path.split(".").reduce<unknown>((current, key) => {
		if (!current || typeof current !== "object") return undefined;
		return (current as Record<string, unknown>)[key];
	}, payload);
}

type TokenResponse = {
	accessToken: string;
	refreshToken?: string;
	tokenType?: string;
	scopes?: string[];
	expiresAt?: number;
};

function normalizeTokenPayload(provider: AppProvider, payload: Record<string, unknown>): TokenResponse {
	const raw = provider.nestedTokenPath ? readNested(payload, provider.nestedTokenPath) : payload.access_token;
	const accessToken = typeof raw === "string" ? raw : "";
	if (!accessToken) {
		const error = typeof payload.error === "string" ? payload.error : "";
		const description = typeof payload.error_description === "string" ? payload.error_description : "";
		throw new Error(`授权失败${error ? `: ${error}` : ""}${description ? ` (${description})` : ""}`);
	}
	const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : undefined;
	const expiresIn = Number(payload.expires_in ?? payload.expiresIn ?? 0);
	const scope = payload.scope ?? payload.scopes;
	return {
		accessToken,
		...(refreshToken ? { refreshToken } : {}),
		...(typeof payload.token_type === "string" ? { tokenType: payload.token_type } : {}),
		...(typeof scope === "string" ? { scopes: scope.split(/[\s,]+/).filter(Boolean) } : Array.isArray(scope) ? { scopes: scope.map(String) } : {}),
		...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
	};
}

async function requestToken(
	provider: AppProvider,
	credentials: ClientCredentials,
	params: Record<string, string>,
	fetcher: typeof fetch,
): Promise<TokenResponse> {
	const body = new URLSearchParams({ client_id: credentials.clientId, ...params });
	const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
	if (provider.tokenStyle === "basic") {
		const secret = credentials.clientSecret ?? "";
		headers.Authorization = `Basic ${Buffer.from(`${credentials.clientId}:${secret}`).toString("base64")}`;
		body.delete("client_id");
	} else if (credentials.clientSecret) {
		body.set("client_secret", credentials.clientSecret);
	}
	const response = await fetcher(provider.tokenUrl as string, { method: "POST", headers, body });
	const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	if (!response.ok) {
		const error = typeof payload.error === "string" ? payload.error : "";
		throw new Error(`换取令牌失败 (HTTP ${response.status})${error ? `: ${error}` : ""}`);
	}
	return normalizeTokenPayload(provider, payload);
}

export function buildAuthorizeUrl(provider: AppProvider, input: { clientId: string; redirectUri: string; state: string; challenge: string }): string {
	const url = new URL(provider.authorizeUrl as string);
	const params = new URLSearchParams({
		response_type: "code",
		client_id: input.clientId,
		redirect_uri: input.redirectUri,
		state: input.state,
		...(provider.scopes.length ? { scope: provider.scopes.join(" ") } : {}),
		code_challenge: input.challenge,
		code_challenge_method: "S256",
		...(provider.authorizeParams ?? {}),
	});
	if (provider.id === "feishu") {
		params.delete("code_challenge");
		params.delete("code_challenge_method");
	}
	url.search = params.toString();
	return url.toString();
}

/**
 * Starts the loopback listener and returns the provider consent URL. The callback
 * exchanges the code, stores the token, and mounts the MCP entry.
 */
export async function beginAppAuthorization(appId: string, fetcher: typeof fetch = fetch): Promise<{ authorizeUrl: string; redirectUri: string; state: string }> {
	const provider = appProvider(appId);
	if (!provider) throw new Error(`未知应用: ${appId}`);
	if (provider.authMode === "dcr") throw new Error(`${provider.name} 走远程 MCP 授权（动态注册客户端），不需要 Client ID`);
	if (provider.authMode === "token") throw new Error(`${provider.name} 使用访问令牌接入，不需要 OAuth 授权`);
	if (provider.kind !== "oauth") throw new Error(`${provider.name} 使用授权码登录，不需要 OAuth 授权`);
	const file = await readAuthFile();
	const credentials = file.clients[appId];
	if (!credentials?.clientId) throw new Error(`请先填写 ${provider.name} 的 OAuth Client ID`);
	for (const existing of pending.values()) {
		if (existing.appId === appId && existing.status === "pending") existing.server.close();
	}
	const state = base64Url(randomBytes(24));
	const { verifier, challenge } = pkcePair();
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		const onError = (error: NodeJS.ErrnoException) => {
			// Port taken by something else: fall back to an ephemeral one so Google/Azure
			// (which accept any loopback port) still work.
			if (error.code !== "EADDRINUSE") return reject(error);
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		};
		server.once("error", onError);
		server.listen(APP_OAUTH_PORT, "127.0.0.1", () => {
			server.off("error", onError);
			resolve();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const redirectUri = `http://127.0.0.1:${port}/callback`;
	const flow: PendingFlow = { appId, state, codeVerifier: verifier, redirectUri, server, createdAt: Date.now(), status: "pending" };
	pending.set(state, flow);
	server.on("request", (request, response) => {
		const finish = (status: number, message: string) => {
			response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			response.end(`<!doctype html><meta charset="utf-8"><title>AetherOS 应用授权</title><p>${message}</p>`);
		};
		const url = new URL(request.url ?? "/", redirectUri);
		if (url.pathname !== "/callback") return finish(404, "回调地址无效。");
		const receivedState = url.searchParams.get("state") ?? "";
		const code = url.searchParams.get("code") ?? "";
		const error = url.searchParams.get("error") ?? "";
		if (receivedState !== state) return finish(400, "授权状态校验失败，请回到 AetherOS 重试。");
		if (error) {
			flow.status = "error";
			flow.error = error;
			server.close();
			return finish(400, `授权被拒绝：${error}`);
		}
		if (!code) return finish(400, "没有收到授权码。");
		void (async () => {
			try {
				const tokens = await requestToken(provider, credentials, { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier }, fetcher);
				const latest = await readAuthFile();
				latest.tokens[appId] = {
					accessToken: tokens.accessToken,
					...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
					...(tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
					...(tokens.scopes ? { scopes: tokens.scopes } : {}),
					...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
					obtainedAt: new Date().toISOString(),
				};
				await writeAuthFile(latest);
				flow.status = "connected";
				await mountedHandler?.(appId).catch(() => undefined);
				finish(200, `${provider.name} 已授权，可以关闭此页面回到 AetherOS。`);
			} catch (caught) {
				flow.status = "error";
				flow.error = caught instanceof Error ? caught.message : String(caught);
				finish(400, `授权失败：${flow.error}`);
			} finally {
				server.close();
			}
		})();
	});
	const timer = setTimeout(() => {
		if (flow.status === "pending") {
			flow.status = "error";
			flow.error = "授权等待超时，请重新发起";
		}
		server.close();
	}, 5 * 60_000);
	timer.unref();
	server.once("close", () => clearTimeout(timer));
	if (!provider.authorizeUrl || !provider.tokenUrl) throw new Error(`${provider.name} 缺少授权端点配置`);
	return { authorizeUrl: buildAuthorizeUrl(provider, { clientId: credentials.clientId, redirectUri, state, challenge }), redirectUri, state };
}

/** Current status of a started flow, so the settings UI can poll without a live socket. */
export async function appAuthorizationStatus(appId: string): Promise<{ state: AppState; error?: string }> {
	const provider = appProvider(appId);
	if (!provider) throw new Error(`未知应用: ${appId}`);
	const file = await readAuthFile();
	const state = describeState(provider, file);
	const flow = [...pending.values()].find((entry) => entry.appId === appId);
	return { state, ...(flow?.status === "error" && flow.error ? { error: flow.error } : {}) };
}

export async function appAccessToken(appId: string, fetcher: typeof fetch = fetch): Promise<{ token: AppToken; refreshed: boolean }> {
	const provider = appProvider(appId);
	if (!provider) throw new Error(`未知应用: ${appId}`);
	const file = await readAuthFile();
	const token = file.tokens[appId];
	if (!token) throw new Error(`${provider.name} 尚未授权`);
	const skewed = token.expiresAt !== undefined && token.expiresAt - 60_000 <= Date.now();
	if (!skewed || !token.refreshToken) return { token, refreshed: false };
	const credentials = file.clients[appId];
	if (!credentials?.clientId) throw new Error(`${provider.name} 的 OAuth 凭据缺失，无法刷新令牌`);
	if (!provider.tokenUrl) throw new Error(`${provider.name} 不支持刷新令牌`);
	const refreshedTokens = await requestToken(provider, credentials, { grant_type: "refresh_token", refresh_token: token.refreshToken }, fetcher);
	const next: AppToken = {
		...token,
		accessToken: refreshedTokens.accessToken,
		...(refreshedTokens.refreshToken ? { refreshToken: refreshedTokens.refreshToken } : {}),
		...(refreshedTokens.expiresAt ? { expiresAt: refreshedTokens.expiresAt } : {}),
		...(refreshedTokens.scopes ? { scopes: refreshedTokens.scopes } : {}),
		obtainedAt: new Date().toISOString(),
	};
	file.tokens[appId] = next;
	await writeAuthFile(file);
	await mountedHandler?.(appId).catch(() => undefined);
	return { token: next, refreshed: true };
}

/** Remote MCP entry for an app that authorizes through MCP OAuth (no client credentials). */
export function appRemoteMount(appId: string): { name: string; transport: "http"; url: string } | null {
	const provider = appProvider(appId);
	if (!provider || provider.mount !== "remote-mcp" || !provider.remoteUrl) return null;
	return { name: provider.id, transport: "http", url: provider.remoteUrl };
}

/** Starts the MCP OAuth flow for a remote app; the caller mounts the entry first. */
export async function authorizeRemoteApp(appId: string): Promise<{ status: "authorized" | "redirect"; authorizeUrl?: string }> {
	const provider = appProvider(appId);
	const mount = appRemoteMount(appId);
	if (!provider || !mount) throw new Error(`未知远程应用: ${appId}`);
	if (provider.authMode === "token") throw new Error(`${provider.name} 需要在卡片里粘贴访问令牌，不走浏览器授权`);
	if (provider.authMode !== "dcr") throw new Error(`${provider.name} 的授权服务器不支持动态注册，请填 Client ID/Secret 后授权`);
	return beginMcpAuthorization(mount.name, mount.url);
}

/** MCP server config for an authorized app, or null when the app has no adapter yet. */
export async function appMcpMount(appId: string): Promise<Record<string, unknown> | null> {
	const provider = appProvider(appId);
	if (!provider) return null;
	const file = await readAuthFile();
	const token = file.tokens[appId];
	if (!token) return null;
	if (provider.kind === "password") {
		const script = process.env.AETHER_MAIL_MCP || join(dataDir, "mcp-email", "index.mjs");
		if (!existsSync(script)) return null;
		return {
			name: provider.id,
			transport: "stdio",
			command: process.env.AETHER_MAIL_MCP_NODE || process.execPath,
			args: [script],
			env: {
				EMAIL_ACCOUNT_NAME: provider.name,
				EMAIL_USER: token.account ?? "",
				EMAIL_PASS: token.accessToken,
				IMAP_HOST: provider.imapHost ?? "",
				IMAP_PORT: "993",
				SMTP_HOST: provider.smtpHost ?? "",
				SMTP_PORT: "465",
				...(process.execPath === process.env.AETHER_MAIL_MCP_NODE ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
			},
			enabled: true,
		};
	}
	if (provider.mount === "stdio-mail") {
		return {
			name: `${provider.id}-mail`,
			transport: "stdio",
			command: process.execPath,
			args: [new URL("./mcp/apps-mail.js", import.meta.url).pathname, "--app", provider.id],
			env: { ELECTRON_RUN_AS_NODE: "1", AETHER_DIR: dataDir },
			enabled: true,
		};
	}
	if (provider.mount === "stdio-google") {
		return {
			name: provider.id,
			transport: "stdio",
			command: process.execPath,
			args: [new URL("./mcp/google.js", import.meta.url).pathname, "--app", provider.id],
			env: { ELECTRON_RUN_AS_NODE: "1", AETHER_DIR: dataDir },
			enabled: true,
		};
	}
	if (provider.mount === "remote-mcp" && provider.remoteUrl) {
		return {
			name: provider.id,
			transport: "http",
			url: provider.remoteUrl,
			headers: { Authorization: `Bearer ${token.accessToken}` },
			enabled: true,
		};
	}
	return null;
}

