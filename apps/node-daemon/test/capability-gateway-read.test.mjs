import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("workspace read tools and Pi grep/find/ls require a scoped grant and enforce workspace confinement", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-read-gateway-test-"));
	const workspace = join(isolatedData, "workspace");
	const outside = join(isolatedData, "outside");
	await Promise.all([mkdir(workspace), mkdir(outside)]);
	await writeFile(join(workspace, "hello.ts"), "export const magicToken = 'AETHER_PI_161_GREP';\n", "utf8");
	await writeFile(join(outside, "secret.txt"), "TOP_SECRET_OUTSIDE\n", "utf8");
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
		assert.deepEqual(grants.map((grant) => grant.capability).sort(), ["calendar.manage", "memory.read", "system.memory.read", "system.screen.capture", "system.ui.control", "task.manage", "web.read", "workspace.read"]);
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

		// Verify Pi SDK official grep, find, and ls tools wrapped by Capability Gateway
		const codingMandateId = await security.beginExecutionMandate({ source: "test-pi-tools", cwd: workspace, objective: "search workspace", codingMode: true, permissionMode: "workspace" });
		const rawPiTools = await gateway.createPiCodingCapabilityTools(root, () => codingMandateId, undefined, "workspace");
		const piToolNames = rawPiTools.map((t) => t.name);
		for (const required of ["read", "write", "edit", "bash", "grep", "find", "ls"]) {
			assert.ok(piToolNames.includes(required), `missing Pi coding tool: ${required}`);
		}
		const guardedPi = gateway.wrapWorkspaceReadCapabilities(rawPiTools, root, () => codingMandateId);
		const byName = new Map(guardedPi.map((t) => [t.name, t]));

		const lsResult = await byName.get("ls").execute("ls-1", { path: "." });
		assert.ok(lsResult.content[0].text.includes("hello.ts"));

		const grepResult = await byName.get("grep").execute("grep-1", { pattern: "AETHER_PI_161_GREP", literal: true });
		assert.ok(grepResult.content[0].text.includes("hello.ts"));

		const findResult = await byName.get("find").execute("find-1", { pattern: "*.ts" });
		assert.ok(findResult.content[0].text.includes("hello.ts"));

		const outsideReal = await realpath(outside);
		await assert.rejects(() => byName.get("ls").execute("ls-out", { path: outsideReal }), /denied workspace read|outside the workspace/i);
		await assert.rejects(() => byName.get("grep").execute("grep-out", { pattern: "TOP_SECRET", path: outsideReal }), /denied workspace read|outside the workspace/i);
		await assert.rejects(() => byName.get("find").execute("find-out", { pattern: "*", path: outsideReal }), /denied workspace read|outside the workspace/i);

		const actions = security.listCapabilitySecurityRecords().actions;
		assert.ok(actions.some((a) => a.action === "tool:grep" && a.state === "succeeded"));
		assert.ok(actions.some((a) => a.action === "tool:find" && a.state === "succeeded"));
		assert.ok(actions.some((a) => a.action === "tool:ls" && a.state === "succeeded"));
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 20000);
