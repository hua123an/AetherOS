import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// paths.ts resolves the data directory on first import, so pin it before loading the module.
const dataDir = await mkdtemp(join(tmpdir(), "aether-mcp-oauth-"));
process.env.AETHER_DIR = dataDir;
const oauth = await import("../dist/mcp-oauth.js");

// A fake OAuth-protected remote MCP server: 401 + resource metadata, RFC 8414 discovery,
// dynamic client registration, and a token endpoint that accepts the PKCE verifier.
const requests = { registered: 0, tokenBody: null };
const server = createServer(async (request, response) => {
	const origin = `http://127.0.0.1:${server.address().port}`;
	const json = (status, payload) => {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(payload));
	};
	if (request.url === "/mcp") {
		if (request.headers.authorization === "Bearer token-1") return json(200, { ok: true });
		response.writeHead(401, {
			"WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
		});
		return response.end();
	}
	if (request.url === "/.well-known/oauth-protected-resource") {
		return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
	}
	if (request.url === "/.well-known/oauth-authorization-server") {
		return json(200, {
			issuer: origin,
			authorization_endpoint: `${origin}/authorize`,
			token_endpoint: `${origin}/token`,
			registration_endpoint: `${origin}/register`,
			response_types_supported: ["code"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
		});
	}
	if (request.url === "/register" && request.method === "POST") {
		requests.registered += 1;
		let body = "";
		for await (const chunk of request) body += String(chunk);
		const metadata = JSON.parse(body || "{}");
		return json(201, {
			client_id: "dcr-client-1",
			client_id_issued_at: Math.floor(Date.now() / 1000),
			redirect_uris: metadata.redirect_uris ?? [],
			token_endpoint_auth_method: "none",
		});
	}
	if (request.url === "/token" && request.method === "POST") {
		let body = "";
		for await (const chunk of request) body += String(chunk);
		requests.tokenBody = new URLSearchParams(body);
		return json(200, { access_token: "token-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" });
	}
	response.writeHead(404).end();
	return undefined;
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

test("remote MCP authorization: discovery, dynamic registration, PKCE exchange, token reuse", async () => {
	// The very first call has no client and no token: the SDK must discover the
	// authorization server, register a client, and hand back a consent URL.
	const started = await oauth.beginMcpAuthorization("fake-remote", `${origin}/mcp`);
	assert.equal(started.status, "redirect");
	const consent = new URL(started.authorizeUrl);
	assert.equal(consent.origin + consent.pathname, `${origin}/authorize`);
	assert.equal(consent.searchParams.get("client_id"), "dcr-client-1");
	assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
	assert.ok(consent.searchParams.get("code_challenge"), "PKCE challenge is present");
	assert.ok(consent.searchParams.get("state"), "state is present");
	assert.equal(requests.registered, 1, "a client was registered dynamically");

	// Completing the flow exchanges the code and stores the token locally; a forged state
	// must be rejected before any exchange happens.
	await assert.rejects(() => oauth.completeMcpAuthorization("fake-remote", "code-1", "forged-state"), /state/);
	assert.equal(await oauth.completeMcpAuthorization("fake-remote", "code-1", consent.searchParams.get("state")), true);
	const tokens = await oauth.storedMcpTokens("fake-remote");
	assert.equal(tokens.access_token, "token-1");
	assert.equal(requests.tokenBody.get("code"), "code-1");
	assert.ok(requests.tokenBody.get("code_verifier"), "the PKCE verifier is sent to the token endpoint");
	assert.equal(requests.tokenBody.get("client_id"), "dcr-client-1");

	// The stored token is what the MCP transport will send on reconnect.
	const authorized = await fetch(`${origin}/mcp`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
	assert.equal(authorized.status, 200);

	// A second start reuses the registered client and the stored tokens: no new consent.
	const again = await oauth.beginMcpAuthorization("fake-remote", `${origin}/mcp`);
	assert.equal(again.status, "authorized");
	assert.equal(requests.registered, 1, "no second registration");

	// A server that accepts the connection but never answers must not hang the app: the
	// discovery fetch is bounded and the failure surfaces as a normal error.
	const silent = createServer(() => { /* never responds */ });
	await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
	process.env.AETHER_MCP_OAUTH_TIMEOUT_MS = "400";
	const startedAt = Date.now();
	await assert.rejects(() => oauth.beginMcpAuthorization("silent", `http://127.0.0.1:${silent.address().port}/mcp`), /OAuth 发现失败/);
	assert.ok(Date.now() - startedAt < 5000, "discovery must time out instead of hanging");
	delete process.env.AETHER_MCP_OAUTH_TIMEOUT_MS;
	silent.close();

	await oauth.clearMcpOAuth("fake-remote");
	assert.equal(await oauth.storedMcpTokens("fake-remote"), undefined);
	server.close();
	await rm(dataDir, { recursive: true, force: true });
});
