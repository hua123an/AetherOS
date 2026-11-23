import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("gateway results survive restart and interrupted executions cannot be completed by a stale worker", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-gateway-results-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const database = await import("../dist/database.js");
		const gateway = await import("../dist/gateway-execution-ops.js");
		await database.initializeNodeDatabase();
		const digest = "a".repeat(64);
		assert.equal(gateway.admitGatewayExecution("finished", digest, "session"), true);
		assert.equal(gateway.admitGatewayExecution("finished", digest, "session"), false);
		const result = { success: true, message: "Verified report", result: "report", tokensUsed: 42, durationMs: 100 };
		gateway.finishGatewayExecution("finished", "succeeded", result);
		assert.deepEqual(gateway.getGatewayExecution("finished", digest).result, result);
		assert.throws(() => gateway.listGatewayExecutions(0), /between 1 and 50/);
		assert.equal(gateway.listGatewayExecutions(1).length, 1);
		assert.throws(() => gateway.getGatewayExecution("finished", "b".repeat(64)), /different input/);
		assert.throws(() => gateway.finishGatewayExecution("finished", "failed", { ...result, success: false }), /changed before completion/);
		assert.equal(gateway.admitGatewayExecution("interrupted", digest, "session"), true);
		assert.equal(gateway.recoverInterruptedGatewayExecutions(), 0);
		await database.initializeNodeDatabase();
		assert.throws(() => gateway.finishGatewayExecution("interrupted", "succeeded", result), /changed before completion/);
		assert.equal(gateway.recoverInterruptedGatewayExecutions(), 1);
		assert.equal(gateway.recoverInterruptedGatewayExecutions(), 0);
		assert.equal(gateway.getGatewayExecution("interrupted", digest).status, "interrupted");
		const history = gateway.listGatewayExecutions();
		assert.equal(history.length, 2);
		assert.equal(history.find((entry) => entry.id === "interrupted").sessionId, "session");
		assert.deepEqual(history.find((entry) => entry.id === "finished").result, result);
		assert.equal(gateway.admitGatewayExecution("interrupted", digest, "session"), false);
		assert.throws(() => gateway.finishGatewayExecution("interrupted", "succeeded", result), /changed before completion/);
		assert.deepEqual(gateway.getGatewayExecution("finished", digest).result, result);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
