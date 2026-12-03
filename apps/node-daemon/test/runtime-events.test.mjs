import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("signals are transient while committed outbox events dispatch and acknowledge", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-runtime-events-test-"));
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		const [{ initializeNodeDatabase }, world, runtime] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/world-model-ops.js"),
			import("../dist/runtime-events.js"),
		]);
		await initializeNodeDatabase();
		const signals = [];
		const events = [];
		const unsubscribeSignal = runtime.subscribeRuntimeSignal("workspace.changed", (signal) => signals.push(signal));
		const unsubscribeEvent = runtime.subscribeRuntimeEvent("world.observation.recorded", (event) => events.push(event));
		await runtime.publishRuntimeSignal("workspace.changed", "test-sensor", { path: "/tmp/project" });
		assert.equal(signals.length, 1);
		assert.equal(world.listRuntimeEvents().length, 0);

		world.recordWorldObservation({ source: "test", sourceRef: "event-1", sourceNamespace: "test", sourceKey: "project", entityType: "workspace", authorizationScope: "test" });
		const delivered = [];
		assert.equal(await runtime.dispatchRuntimeOutboxOnce((event) => delivered.push(event)), 1);
		assert.equal(events.length, 1);
		assert.equal(delivered[0].kind, "event");
		assert.equal(delivered[0].topic, "world.observation.recorded");
		assert.equal(world.listRuntimeEvents()[0].deliveredAt !== null, true);
		const failedEventId = randomUUID();
		const succeededEventId = randomUUID();
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"));
		db.prepare(`INSERT INTO runtime_outbox(id,topic,aggregate_id,dedupe_key,payload_json,created_at) VALUES(?,?,?,?,?,?)`).run(failedEventId, "runtime.test.failure", "aggregate-fail", "runtime-test-failure", "{}", "2000-01-01T00:00:00.000Z");
		db.prepare(`INSERT INTO runtime_outbox(id,topic,aggregate_id,dedupe_key,payload_json,created_at) VALUES(?,?,?,?,?,?)`).run(succeededEventId, "runtime.test.success", "aggregate-success", "runtime-test-success", "{}", "2000-01-01T00:00:01.000Z");
		db.close();
		const unsubscribeFailure = runtime.subscribeRuntimeEvent("runtime.test.failure", () => { throw new Error("simulated consumer failure"); });
		const continuedEvents = [];
		assert.equal(await runtime.dispatchRuntimeOutboxOnce((event) => continuedEvents.push(event.topic)), 1, "a failed event does not stop later events in the claimed batch");
		assert.deepEqual(continuedEvents, ["runtime.test.success"]);
		const checked = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		const failedRow = checked.prepare("SELECT attempts,claim_until AS claimUntil,delivered_at AS deliveredAt FROM runtime_outbox WHERE id=?").get(failedEventId);
		const succeededRow = checked.prepare("SELECT delivered_at AS deliveredAt FROM runtime_outbox WHERE id=?").get(succeededEventId);
		checked.close();
		assert.equal(failedRow.attempts, 1);
		assert.ok(Date.parse(failedRow.claimUntil) > Date.now(), "failed delivery is deferred through retry backoff");
		assert.equal(failedRow.deliveredAt, null);
		assert.ok(succeededRow.deliveredAt);
		unsubscribeFailure();

		const observationCommand = (id, sourceRef) => runtime.createRuntimeCommand({
			id, name: "world.record_observation", principalId: "local-user", idempotencyKey: "world-record-once",
			payload: { source: "command-test", sourceRef, sourceNamespace: "test", sourceKey: "commanded", entityType: "workspace", authorizationScope: "test" },
		});
		let commandCalls = 0;
		const firstCommand = runtime.executeIdempotentRuntimeCommand(observationCommand("command-1", "commanded-1"), (payload) => {
			commandCalls += 1;
			return world.recordWorldObservation(payload);
		});
		const replayedCommand = runtime.executeIdempotentRuntimeCommand(observationCommand("command-retry", "commanded-1"), (payload) => {
			commandCalls += 1;
			return world.recordWorldObservation(payload);
		});
		assert.deepEqual(replayedCommand, firstCommand, "a retry replays the persisted result");
		assert.equal(commandCalls, 1, "a completed command handler is not executed twice");
		assert.throws(() => runtime.executeIdempotentRuntimeCommand(observationCommand("command-conflict", "different-source-ref"), (payload) => world.recordWorldObservation(payload)), /reused with different input/);

		const retryable = runtime.createRuntimeCommand({ id: "command-recover-1", name: "test.recover", principalId: "local-user", idempotencyKey: "recover-once", payload: { value: 1 } });
		assert.throws(() => runtime.executeIdempotentRuntimeCommand(retryable, () => { throw new Error("simulated interrupted handler"); }), /simulated interrupted handler/);
		let recoveryCalls = 0;
		const recovery = runtime.recoverPendingRuntimeCommands({ "test.recover": (payload) => { recoveryCalls += 1; return { accepted: payload.value }; } });
		assert.deepEqual(recovery, { recovered: 1, failed: 0 });
		assert.equal(recoveryCalls, 1, "startup recovery resumes the unprocessed Inbox command");
		const recovered = runtime.executeIdempotentRuntimeCommand({ ...retryable, id: "command-recover-retry" }, () => { throw new Error("completed result should replay"); });
		assert.deepEqual(recovered, { accepted: 1 }, "the recovered result is replayed to later retries");
		unsubscribeSignal();
		unsubscribeEvent();
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
});
