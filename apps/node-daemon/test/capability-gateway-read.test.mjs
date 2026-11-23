import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("workspace read tools require a scoped grant and persist successful actions", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-read-gateway-test-"));
	const workspace = join(isolatedData, "workspace");
	const outside = join(isolatedData, "outside");
	await Promise.all([mkdir(workspace), mkdir(outside)]);
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		const [{ initializeNodeDatabase }, security, gateway] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
		]);
		await initializeNodeDatabase();
		const mandateId = await security.beginExecutionMandate({ source: "test-read", cwd: workspace, objective: "inspect files", codingMode: false });
		const root = await realpath(workspace);
		const grants = security.listCapabilitySecurityRecords().grants.filter((grant) => grant.mandateId === mandateId && !grant.revokedAt);
		assert.deepEqual(grants.map((grant) => grant.capability).sort(), ["calendar.manage", "memory.read", "system.memory.read", "task.manage", "web.read", "workspace.read"]);
		const tool = { name: "workspace_read_file", execute: async (_callId, params) => params.fail
			? { content: [{ type: "text", text: "read failed" }], isError: true }
			: { content: [{ type: "text", text: params.path }] } };
		const [guarded] = gateway.wrapWorkspaceReadCapabilities([tool], root, mandateId);
		await guarded.execute("call-1", { path: "README.md" });
		assert.equal(security.listCapabilitySecurityRecords().actions.at(-1).state, "succeeded");
		await guarded.execute("call-error", { path: "missing.txt", fail: true });
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.capability === "workspace.read" && action.action === "tool:workspace_read_file" && action.state === "failed"));
		const outsidePath = join(await realpath(outside), "secret.txt");
		await assert.rejects(() => guarded.execute("call-2", { path: outsidePath }), /Capability Gateway denied workspace read/);
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.capability === "workspace.read" && action.state === "denied"));
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 20000);
