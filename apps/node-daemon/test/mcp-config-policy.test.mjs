import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("MCP configuration is validated atomically and grants bind exact server configurations across delegation", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-config-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await mkdir(join(isolated, "workspace", "child"), { recursive: true });
		const cwd = await realpath(join(isolated, "workspace"));
		const [{ initializeNodeDatabase }, config, security] = await Promise.all([
			import("../dist/database.js"), import("../dist/mcp-config.js"), import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		assert.equal((await config.readMcpConfigurationText()).content, "[]\n");
		const content = JSON.stringify([{ name: "fixture", command: process.execPath, args: ["fixture.mjs"], env: { TOKEN: "fixture-secret", MODE: "test" } }]);
		await config.saveMcpConfigurationText(content);
		const parsed = await config.readMcpConfiguration();
		assert.equal(parsed.servers[0].config.transport, "stdio");
		assert.equal(parsed.diagnostics.length, 0);
		const reordered = config.parseMcpConfiguration(JSON.stringify([{ name: "fixture", command: process.execPath, args: ["fixture.mjs"], env: { MODE: "test", TOKEN: "fixture-secret" } }]));
		assert.equal(parsed.servers[0].digest, reordered.servers[0].digest);
		const map = config.parseMcpConfiguration(JSON.stringify({ mcpServers: { remote: { type: "sse", url: "http://127.0.0.1/mcp", headers: { Authorization: "Bearer fixture-secret" } } } }));
		assert.equal(map.servers[0].config.transport, "sse");
		await assert.rejects(() => config.saveMcpConfigurationText("{broken"), /invalid JSON/);
		await assert.rejects(() => config.saveMcpConfigurationText(JSON.stringify([{ name: "bad", url: "file:///fixture-secret" }])));
		assert.equal(await readFile(config.mcpConfigPath, "utf8"), content);
		if (process.platform !== "win32") assert.equal((await stat(config.mcpConfigPath)).mode & 0o777, 0o600);
		const states = await config.describeMcpServers();
		assert.equal(states.servers[0].status, "configured");
		assert.equal(states.loaded, false);
		assert.ok(!JSON.stringify(states).includes("fixture-secret"));
		const digest = parsed.servers[0].digest;
		config.setMcpServerState("chat", digest, "old", { name: "fixture", status: "connected", toolCount: 1, toolNames: ["mcp_fixture"] });
		config.setMcpServerState("chat", digest, "new", { name: "fixture", status: "connected", toolCount: 2, toolNames: ["mcp_fixture", "mcp_second"] });
		config.finishMcpServerState("chat", digest, "old");
		assert.equal((await config.describeMcpServers("chat")).servers[0].status, "connected");
		config.finishMcpServerState("chat", digest, "new");
		assert.equal((await config.describeMcpServers("chat")).servers[0].status, "disconnected");
		const constraints = { approvalRequired: true, serverDigests: [digest] };
		const mandateId = await security.beginExecutionMandate({ cwd, source: "mcp-policy-test", objective: "use configured MCP", codingMode: true });
		await security.grantMandateCapability({ mandateId, capability: "mcp.invoke", scopePath: cwd, constraints });
		const request = { mandateId, capability: "mcp.invoke", action: `mcp:${digest}:connect`, resource: cwd, argumentsDigest: security.digestActionArguments("connect") };
		const action = security.authorizeAction(request);
		assert.equal(action.allowed, true);
		security.updateActionAuthorization(action.authorizationId, "authorized", "awaiting approval");
		assert.throws(() => security.assertActionAuthorizationExecutable(action.authorizationId));
		security.updateActionAuthorization(action.authorizationId, "approved", "fixture owner approved");
		security.assertActionAuthorizationExecutable(action.authorizationId);
		assert.equal(security.authorizeAction({ ...request, action: `mcp:${"b".repeat(64)}:connect` }).allowed, false);
		const childCwd = await realpath(join(cwd, "child"));
		const childId = await security.beginExecutionMandate({ cwd: childCwd, parentMandateId: mandateId, source: "mcp-child", objective: "delegated MCP", codingMode: true });
		await security.grantMandateCapability({ mandateId: childId, capability: "mcp.invoke", scopePath: childCwd, constraints: { approvalRequired: true, serverDigests: ["b".repeat(64)] } });
		assert.equal(security.authorizeAction({ ...request, mandateId: childId, resource: childCwd, action: `mcp:${"b".repeat(64)}:connect` }).allowed, false);
		const restrictedId = await security.beginExecutionMandate({ cwd: childCwd, parentMandateId: mandateId, source: "mcp-restricted-child", objective: "read-only review", codingMode: false });
		await assert.rejects(() => security.grantMandateCapability({ mandateId: restrictedId, capability: "mcp.invoke", scopePath: childCwd, constraints }), /must be inherited/);
		const grant = security.listCapabilitySecurityRecords().grants.find((item) => item.mandateId === mandateId && item.capability === "mcp.invoke");
		security.revokeCapabilityGrant(grant.id);
		assert.equal(security.authorizeAction({ ...request, mandateId: childId, resource: childCwd }).allowed, false);
		assert.equal(config.describeMcpError(parsed.servers[0].config, new Error("failed fixture-secret")), "failed <redacted>");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
