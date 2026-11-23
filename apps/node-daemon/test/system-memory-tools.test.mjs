import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";

const sampler = vi.hoisted(() => ({ reads: 0, fail: false, pause: undefined }));
vi.mock("../dist/system-memory.js", () => ({
	SYSTEM_MEMORY_RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
	readSystemMemory: async () => {
		sampler.reads += 1;
		if (sampler.pause) await sampler.pause;
		if (sampler.fail) throw new Error("Memory sample unavailable");
		return { platform: "darwin", observedAt: new Date().toISOString(), totalBytes: 16_000_000_000, freePercent: 31, source: "macos_memory_pressure" };
	},
}));

test("host memory reads require their own scoped grant, retain evidence, and propagate revocation to delegated runs", async () => {
	sampler.reads = 0;
	sampler.fail = false;
	sampler.pause = undefined;
	const isolated = await mkdtemp(join(tmpdir(), "aether-system-memory-tools-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await Promise.all([mkdir(join(isolated, "workspace", "child"), { recursive: true }), mkdir(join(isolated, "outside"))]);
		const cwd = await realpath(join(isolated, "workspace"));
		const childCwd = await realpath(join(cwd, "child"));
		const [{ initializeNodeDatabase }, security, tools, world, contracts] = await Promise.all([
			import("../dist/database.js"), import("../dist/authorization-ops.js"), import("../dist/agent/system-tools.js"),
			import("../dist/world-model-ops.js"), import("../dist/contracts.js"),
		]);
		await initializeNodeDatabase();
		const mandateId = await security.beginExecutionMandate({ source: "memory-tools-test", cwd, objective: "Inspect memory", codingMode: false });
		const tool = tools.createSystemMemoryTools(cwd, mandateId)[0];
		assert.equal(tool.name, "system_memory_status");
		const result = await tool.execute("memory-read", {});
		assert.equal(result.isError, undefined);
		const { observationId, ...measurement } = JSON.parse(result.content[0].text);
		assert.equal(contracts.SystemMemorySnapshotSchema.parse(measurement).freePercent, 31);
		const evidence = world.getWorldObservation(observationId);
		assert.equal(evidence.authorizationScope, "local_system:memory");
		assert.equal(evidence.source, "system-memory-tool");
		assert.equal(evidence.payload.attributes.freePercent, measurement.freePercent);
		assert.equal(sampler.reads, 1);
		const grants = security.listCapabilitySecurityRecords().grants.filter((grant) => grant.mandateId === mandateId);
		const systemGrant = grants.find((grant) => grant.capability === "system.memory.read");
		const workspaceGrant = grants.find((grant) => grant.capability === "workspace.read");
		security.revokeCapabilityGrant(workspaceGrant.id);
		assert.equal((await tool.execute("independent-memory-read", {})).isError, undefined);
		const childId = await security.beginExecutionMandate({ parentMandateId: mandateId, source: "memory-tools-child", cwd: childCwd, objective: "Inspect memory", codingMode: false });
		const childGrant = security.listCapabilitySecurityRecords().grants.find((grant) => grant.mandateId === childId && grant.capability === "system.memory.read");
		assert.equal(childGrant.inheritedFromGrantId, systemGrant.id);
		assert.equal(childGrant.scopePath, childCwd);
		const childTool = tools.createSystemMemoryTools(childCwd, childId)[0];
		assert.equal((await childTool.execute("child-memory-read", {})).isError, undefined);
		assert.equal(sampler.reads, 3);
		const outsideTool = tools.createSystemMemoryTools(join(isolated, "outside"), mandateId)[0];
		assert.equal((await outsideTool.execute("outside-memory-read", {})).isError, true);
		assert.equal(sampler.reads, 3, "a mismatched workspace is rejected before sampling the host");
		security.revokeCapabilityGrant(systemGrant.id);
		assert.equal((await tool.execute("revoked-memory-read", {})).isError, true);
		assert.equal((await childTool.execute("revoked-child-memory-read", {})).isError, true);
		assert.equal(sampler.reads, 3, "revoked and delegated grants cannot invoke the OS sampler");
		const narrowChildId = await security.beginExecutionMandate({ parentMandateId: mandateId, source: "memory-tools-narrow-child", cwd: childCwd, objective: "Inspect authorized data", codingMode: false });
		assert.equal((await tools.createSystemMemoryTools(childCwd, narrowChildId)[0].execute("ungranted-memory-read", {})).isError, true);
		assert.equal(sampler.reads, 3, "delegation cannot recreate a revoked capability");
		const freshId = await security.beginExecutionMandate({ source: "memory-tools-failure", cwd, objective: "Inspect memory", codingMode: false });
		const freshTool = tools.createSystemMemoryTools(cwd, freshId)[0];
		sampler.fail = true;
		const failure = await freshTool.execute("failed-memory-sample", {});
		assert.equal(failure.isError, true);
		assert.match(failure.content[0].text, /Memory sample unavailable/);
		const ledger = security.listCapabilitySecurityRecords().actions.filter((action) => action.action === "tool:system_memory_status");
		assert.equal(ledger.filter((action) => action.state === "succeeded").length, 3);
		assert.equal(ledger.filter((action) => action.state === "denied").length, 4);
		assert.ok(ledger.some((action) => action.mandateId === freshId && action.state === "failed"));
		security.closeExecutionMandate(freshId, "failed");
		assert.equal((await freshTool.execute("closed-memory-read", {})).isError, true);
		assert.equal(sampler.reads, 4);
		sampler.fail = false;
		let releaseSample;
		sampler.pause = new Promise((resolve) => { releaseSample = resolve; });
		const inFlightId = await security.beginExecutionMandate({ source: "memory-tools-in-flight", cwd, objective: "Inspect memory", codingMode: false });
		const inFlightTool = tools.createSystemMemoryTools(cwd, inFlightId)[0];
		const inFlightRead = inFlightTool.execute("in-flight-memory-read", {});
		assert.equal(sampler.reads, 5);
		const inFlightGrant = security.listCapabilitySecurityRecords().grants.find((grant) => grant.mandateId === inFlightId && grant.capability === "system.memory.read");
		security.revokeCapabilityGrant(inFlightGrant.id);
		releaseSample();
		assert.equal((await inFlightRead).isError, true);
		assert.equal(world.listWorldObservations({ entityId: evidence.entityId }).length, 3, "an in-flight revocation prevents publishing the sampled data");
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.mandateId === inFlightId && action.state === "expired"));
		const controller = new AbortController();
		controller.abort(new Error("Cancelled before memory sampling"));
		await assert.rejects(() => tool.execute("aborted-memory-read", {}, controller.signal), /Cancelled before memory sampling/);
		assert.equal(sampler.reads, 5);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
