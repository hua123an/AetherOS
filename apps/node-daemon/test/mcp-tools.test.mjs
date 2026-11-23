import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createFixtureMcpServer } from "./fixtures/mcp-server.mjs";

async function waitFor(check) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error("Timed out waiting for fixture MCP activity");
}

test("official MCP clients bridge stdio, HTTP, and SSE tools with approval, pagination, cancellation, and revocation", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-tools-"));
	process.env.AETHER_DIR = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const logPath = join(isolated, "calls.jsonl");
	const sseSessions = new Map();
	const httpTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
	const httpMcpServer = createFixtureMcpServer(workspace, logPath);
	let credentialRequests = 0;
	const web = createServer(async (request, response) => {
		try {
			if (request.headers.authorization !== "Bearer fixture-secret") { response.writeHead(401).end(); return; }
			credentialRequests += 1;
			const url = new URL(request.url, "http://localhost");
			let body;
			if (request.method === "POST") {
				let raw = "";
				for await (const chunk of request) raw += chunk.toString("utf8");
				body = JSON.parse(raw);
			}
			if (url.pathname === "/mcp") { await httpTransport.handleRequest(request, response, body); return; }
			if (url.pathname === "/sse" && request.method === "GET") {
				const transport = new SSEServerTransport("/messages", response);
				const server = createFixtureMcpServer(workspace, logPath);
				sseSessions.set(transport.sessionId, { server, transport });
				await server.connect(transport);
				return;
			}
			if (url.pathname === "/messages") {
				const session = sseSessions.get(url.searchParams.get("sessionId"));
				if (session) { await session.transport.handlePostMessage(request, response, body); return; }
			}
			response.writeHead(404).end();
		} catch { if (!response.headersSent) response.writeHead(500); response.end(); }
	});
	let lease;
	let deniedLease;
	try {
		await mkdir(workspace);
		await httpMcpServer.connect(httpTransport);
		await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
		const cwd = await realpath(workspace);
		const port = web.address().port;
		const [{ initializeNodeDatabase }, configuration, security, bridge] = await Promise.all([
			import("../dist/database.js"), import("../dist/mcp-config.js"), import("../dist/authorization-ops.js"), import("../dist/agent/mcp-tools.js"),
		]);
		await initializeNodeDatabase();
		await configuration.saveMcpConfigurationText(JSON.stringify([
			{ name: "stdio", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), logPath] },
			{ name: "http", transport: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "Bearer fixture-secret" } },
			{ name: "sse", transport: "sse", url: `http://127.0.0.1:${port}/sse`, headers: { Authorization: "Bearer fixture-secret" } },
			{ name: "broken", command: process.execPath, args: ["-e", "console.error('fixture-secret');process.exit(2)"], env: { TOKEN: "fixture-secret" } },
			{ name: "disabled", command: "unused-fixture-command", enabled: false },
		]));
		const mandateId = await security.beginExecutionMandate({ cwd, source: "mcp-tools-test", objective: "use isolated MCP fixtures", codingMode: true });
		let approve = true;
		lease = await bridge.loadMcpTools({ cwd, mandateId, scope: "fixture-chat", requestApproval: async () => approve });
		assert.equal(lease.tools.length, 12, "all paginated tools from the three healthy transports are available");
		assert.equal(new Set(lease.tools.map((tool) => tool.name)).size, 12);
		assert.ok(credentialRequests > 0);
		const description = await configuration.describeMcpServers("fixture-chat");
		assert.equal(description.servers.filter((server) => server.status === "connected").length, 3);
		assert.equal(description.servers.find((server) => server.name === "broken").status, "error");
		assert.equal(description.servers.find((server) => server.name === "disabled").status, "disabled");
		assert.ok(!JSON.stringify(description).includes("fixture-secret"));
		for (const name of ["stdio", "http", "sse"]) {
			const tool = lease.tools.find((item) => item.name.endsWith(`_${name}_fixture_echo`));
			const result = await tool.execute(`echo-${name}`, { text: `hello-${name}` });
			assert.equal(result.content[0].text, `hello-${name}`);
			assert.deepEqual(result.details.structuredContent, { text: `hello-${name}` });
		}
		const write = lease.tools.find((item) => item.name.endsWith("_stdio_fixture_write"));
		approve = false;
		assert.equal((await write.execute("denied-write", { text: "must stay unexecuted" })).isError, true);
		await assert.rejects(readFile(join(workspace, "mcp-output.txt")), { code: "ENOENT" });
		approve = true;
		assert.equal((await write.execute("approved-write", { text: "approved MCP fixture" })).isError, undefined);
		assert.equal(await readFile(join(workspace, "mcp-output.txt"), "utf8"), "approved MCP fixture");
		const errorTool = lease.tools.find((item) => item.name.endsWith("_http_fixture_error"));
		assert.equal((await errorTool.execute("server-error", {})).isError, true);
		const slow = lease.tools.find((item) => item.name.endsWith("_stdio_fixture_slow"));
		const controller = new AbortController();
		const slowCall = slow.execute("cancelled-call", {}, controller.signal);
		await waitFor(async () => (await readFile(logPath, "utf8")).includes("fixture_slow"));
		controller.abort(new Error("Cancel isolated MCP call"));
		assert.equal((await slowCall).isError, true);
		const priorLog = await readFile(logPath, "utf8");
		const secondSlow = slow.execute("revoked-call", {});
		await waitFor(async () => (await readFile(logPath, "utf8")).length > priorLog.length);
		const grant = security.listCapabilitySecurityRecords().grants.find((item) => item.mandateId === mandateId && item.capability === "mcp.invoke");
		security.revokeCapabilityGrant(grant.id);
		assert.equal((await secondSlow).isError, true);
		await lease.dispose();
		assert.equal((await configuration.describeMcpServers("fixture-chat")).loaded, false);
		const ledger = security.listCapabilitySecurityRecords().actions.filter((item) => item.mandateId === mandateId && item.capability === "mcp.invoke");
		assert.ok(ledger.some((item) => item.state === "denied"));
		assert.ok(ledger.some((item) => item.state === "expired"));
		const beforeDenial = await readFile(logPath, "utf8");
		const deniedMandate = await security.beginExecutionMandate({ cwd, source: "mcp-denied", objective: "deny connections", codingMode: false });
		deniedLease = await bridge.loadMcpTools({ cwd, mandateId: deniedMandate, requestApproval: async () => false });
		assert.equal(deniedLease.tools.length, 0);
		assert.equal(await readFile(logPath, "utf8"), beforeDenial, "declined connection approval starts zero MCP processes and sessions");
	} finally {
		await lease?.dispose();
		await deniedLease?.dispose();
		await httpMcpServer.close();
		await Promise.all([...sseSessions.values()].map(({ server }) => server.close()));
		web.closeAllConnections();
		await new Promise((resolve) => web.close(resolve));
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 30_000);
