import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("workspace write revalidates its path after user approval", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-write-gateway-test-"));
	const workspace = join(isolatedData, "workspace");
	const guardedDirectory = join(workspace, "config");
	const outside = join(isolatedData, "outside");
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		await Promise.all([mkdir(guardedDirectory, { recursive: true }), mkdir(outside)]);
		const [{ initializeNodeDatabase }, security, gateway] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
		]);
		await initializeNodeDatabase();
		const settings = await import("../dist/conversation-config.js");
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		const mandateId = await security.beginExecutionMandate({ source: "test-write", cwd: workspace, objective: "write a workspace file", codingMode: true });
		const approvalCalls = [];
		const tools = await gateway.createPiCodingCapabilityTools(await realpath(workspace), mandateId, async (request) => {
			approvalCalls.push(request);
			await rename(guardedDirectory, join(workspace, "config-original"));
			await symlink(outside, guardedDirectory, "dir");
			return true;
		});
		const write = tools.find((tool) => tool.name === "write");
		assert.ok(write);
		await assert.rejects(
			() => write.execute("call-1", { path: "config/.zshrc", content: "redirected write" }),
			/outside the workspace/,
			"the post-approval path check rejects a symlink redirection",
		);
		assert.equal(approvalCalls.length, 1);
		const { access } = await import("node:fs/promises");
		await assert.rejects(() => access(join(outside, ".zshrc")), { code: "ENOENT" });
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.capability === "workspace.write" && action.state === "failed"));
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
});
