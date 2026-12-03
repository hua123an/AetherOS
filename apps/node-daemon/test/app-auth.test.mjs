import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// paths.ts resolves the data directory on first import, so pin it before loading the module.
const dataDir = await mkdtemp(join(tmpdir(), "aether-app-auth-"));
process.env.AETHER_DIR = dataDir;
const auth = await import("../dist/app-auth.js");

test("app authorization: catalog, PKCE consent URL, loopback callback, MCP mount", async () => {
	const mounted = [];
	auth.setAppMountHandlers({ onMount: async (appId) => { mounted.push(appId); } });

	const catalog = await auth.listAppCatalog();
	const ids = catalog.map((app) => app.id);
	for (const expected of ["gmail", "outlook", "notion", "slack", "github", "feishu", "qq-mail", "mail-163", "mail-126"]) {
		assert.ok(ids.includes(expected), `catalog is missing ${expected}`);
	}
	assert.equal(catalog.find((app) => app.id === "gmail").state, "unconfigured");
	assert.equal(catalog.find((app) => app.id === "gmail").kind, "oauth");
	assert.equal(catalog.find((app) => app.id === "qq-mail").kind, "password");

	// Remote MCP credential styles differ per vendor: Notion supports dynamic client
	// registration, Slack needs a registered app, GitHub only accepts a PAT.
	assert.equal(catalog.find((row) => row.id === "notion").authMode, "dcr");
	assert.equal(catalog.find((row) => row.id === "notion").needsClientId, false);
	assert.equal(catalog.find((row) => row.id === "slack").authMode, "client-oauth");
	assert.equal(catalog.find((row) => row.id === "slack").needsClientId, true);
	assert.equal(catalog.find((row) => row.id === "github").authMode, "token");
	assert.equal(catalog.find((row) => row.id === "github").kind, "token");
	await assert.rejects(() => auth.authorizeRemoteApp("slack"), /不支持动态注册/);
	await assert.rejects(() => auth.authorizeRemoteApp("github"), /粘贴访问令牌/);
	await assert.rejects(() => auth.beginAppAuthorization("github"), /访问令牌/);

	// A GitHub PAT is stored and mounted as a bearer header for the remote MCP entry.
	await auth.saveAppToken("github", { token: "ghp_abcdefghijklmnop" });
	const github = (await auth.listAppCatalog()).find((row) => row.id === "github");
	assert.equal(github.state, "connected");
	const githubMount = await auth.appMcpMount("github");
	assert.equal(githubMount.url, "https://api.githubcopilot.com/mcp/");
	assert.equal(githubMount.headers.Authorization, "Bearer ghp_abcdefghijklmnop");
	await auth.disconnectApp("github");
	assert.equal((await auth.listAppCatalog()).find((row) => row.id === "github").state, "unconfigured");
	mounted.length = 0;
	// Calendar/Drive now ship repo-side adapters; Feishu still has none, and must say so.
	for (const ready of ["google-calendar", "google-drive"]) {
		assert.equal(catalog.find((row) => row.id === ready).available, true, `${ready} has an adapter`);
	}
	assert.equal(catalog.find((row) => row.id === "feishu").available, false);
	assert.equal(catalog.find((app) => app.id === "gmail").needsClientId, true);
	await assert.rejects(() => auth.beginAppAuthorization("notion"), /不需要 Client ID/);
	assert.deepEqual(auth.appRemoteMount("notion"), { name: "notion", transport: "http", url: "https://mcp.notion.com/mcp" });

	// OAuth apps refuse to start without the user's own client credentials.
	await assert.rejects(() => auth.beginAppAuthorization("gmail"), /Client ID/);
	await auth.saveAppCredentials("gmail", { clientId: "client-123.apps.googleusercontent.com" });

	const fakeFetch = async (url, init) => {
		const body = new URLSearchParams(String(init.body));
		assert.equal(url, "https://oauth2.googleapis.com/token");
		assert.equal(body.get("grant_type"), "authorization_code");
		assert.equal(body.get("code"), "code-abc");
		assert.ok(body.get("code_verifier")?.length >= 40, "PKCE verifier is forwarded");
		assert.equal(body.get("client_id"), "client-123.apps.googleusercontent.com");
		return new Response(JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: "gmail.modify" }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};

	const started = await auth.beginAppAuthorization("gmail", fakeFetch);
	const authorizeUrl = new URL(started.authorizeUrl);
	assert.equal(authorizeUrl.origin + authorizeUrl.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
	assert.ok(authorizeUrl.searchParams.get("code_challenge")?.length, "PKCE challenge is present");
	assert.equal(authorizeUrl.searchParams.get("state"), started.state);
	assert.equal(authorizeUrl.searchParams.get("redirect_uri"), started.redirectUri);
	assert.match(started.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
	assert.ok(authorizeUrl.searchParams.get("scope")?.includes("gmail.modify"));
	assert.equal((await auth.appAuthorizationStatus("gmail")).state, "authorizing");

	// A mismatched state must never be accepted.
	const forged = await fetch(`${started.redirectUri}?code=code-abc&state=wrong-state`);
	assert.equal(forged.status, 400);

	const callback = await fetch(`${started.redirectUri}?code=code-abc&state=${started.state}`);
	assert.equal(callback.status, 200);
	await new Promise((resolve) => setTimeout(resolve, 80));

	const connected = await auth.listAppCatalog();
	assert.equal(connected.find((app) => app.id === "gmail").state, "connected");
	assert.deepEqual(mounted, ["gmail"]);

	const mount = await auth.appMcpMount("gmail");
	assert.equal(mount.name, "gmail-mail");
	assert.equal(mount.transport, "stdio");
	assert.match(mount.args[0], /mcp\/apps-mail\.js$/);
	assert.deepEqual(mount.args.slice(1), ["--app", "gmail"]);

	await auth.disconnectApp("gmail");
	assert.equal((await auth.listAppCatalog()).find((app) => app.id === "gmail").state, "unconfigured");
});

test("mailboxes that already work through an MCP entry are reported as connected", async () => {
	// A mailbox configured before the authorization center keeps working through its own
	// entry; the catalog must not ask the user to enter the same code again.
	auth.setLegacyAppReader(async (appId) => (
		appId === "qq-mail" ? { account: "199****@qq.com", serverName: "qq-mail" } : null
	));
	const catalog = await auth.listAppCatalog();
	const qq = catalog.find((app) => app.id === "qq-mail");
	assert.equal(qq.state, "connected");
	assert.equal(qq.via, "imap");
	assert.equal(qq.mountedName, "qq-mail");
	assert.equal(qq.account, "199****@qq.com");
	assert.equal(catalog.find((app) => app.id === "mail-163").state, "unconfigured");
});

test("Google Calendar/Drive adapters mount the repo MCP script, Slack injects its token", async () => {
	const filePath = auth.appAuthFilePath();
	const write = async (payload) => writeFile(filePath, `${JSON.stringify({ version: 1, clients: {}, tokens: {}, ...payload }, null, 2)}\n`, { mode: 0o600 });
	await write({
		tokens: {
			"google-calendar": { accessToken: "ya29.calendar", obtainedAt: new Date().toISOString() },
			"google-drive": { accessToken: "ya29.drive", obtainedAt: new Date().toISOString() },
			slack: { accessToken: "xoxp-slack-token", obtainedAt: new Date().toISOString() },
		},
	});
	const calendar = await auth.appMcpMount("google-calendar");
	assert.equal(calendar.transport, "stdio");
	assert.match(calendar.args[0], /mcp\/google\.js$/);
	assert.deepEqual(calendar.args.slice(1), ["--app", "google-calendar"]);
	const drive = await auth.appMcpMount("google-drive");
	assert.deepEqual(drive.args.slice(1), ["--app", "google-drive"]);

	// Slack's remote MCP has no dynamic registration, so the stored OAuth token travels
	// as a bearer header on the mounted entry.
	const slack = await auth.appMcpMount("slack");
	assert.equal(slack.url, "https://mcp.slack.com/mcp");
	assert.equal(slack.headers.Authorization, "Bearer xoxp-slack-token");
	const catalog = await auth.listAppCatalog();
	assert.equal(catalog.find((app) => app.id === "google-calendar").state, "connected");
	assert.equal(catalog.find((app) => app.id === "slack").state, "connected");
	assert.equal(catalog.find((app) => app.id === "google-calendar").available, true);
});

test("mailbox apps keep an authorization code and mount the local mail MCP", async () => {
	auth.setLegacyAppReader(async () => null);
	// The IMAP mail MCP is an installed local script; without it the app has no adapter.
	assert.equal(await auth.appMcpMount("qq-mail"), null);
	await mkdir(join(dataDir, "mcp-email"), { recursive: true });
	await writeFile(join(dataDir, "mcp-email", "index.mjs"), "// stub\n");
	await assert.rejects(() => auth.saveMailboxAccount("qq-mail", { account: "a@qq.com" }), /授权码/);
	await auth.saveMailboxAccount("qq-mail", { account: "a@qq.com", authCode: "auth-code" });
	const catalog = await auth.listAppCatalog();
	assert.equal(catalog.find((app) => app.id === "qq-mail").state, "connected");
	const mount = await auth.appMcpMount("qq-mail");
	assert.equal(mount.name, "qq-mail");
	assert.equal(mount.env.EMAIL_USER, "a@qq.com");
	assert.equal(mount.env.EMAIL_PASS, "auth-code");
	assert.equal(mount.env.IMAP_HOST, "imap.qq.com");
	await rm(dataDir, { recursive: true, force: true });
});
