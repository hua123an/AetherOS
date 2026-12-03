import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("runtime trigger rules debounce idempotently, coalesce payloads, and persist cooldowns", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-trigger-test-"));
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		const [{ initializeNodeDatabase }, triggers, world] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/trigger-ops.js"),
			import("../dist/world-model-ops.js"),
		]);
		await initializeNodeDatabase();
		const rule = triggers.upsertRuntimeTriggerRule({
			name: "Workspace ready", topic: "world.observation.recorded",
			match: { entityType: "workspace" }, action: { kind: "notify" }, debounceMs: 100, cooldownMs: 1_000,
		});
		const start = new Date("2026-11-10T00:00:00.000Z");
		const event = (id, branch) => ({ kind: "event", id, topic: "world.observation.recorded", aggregateId: "workspace-1", createdAt: start.toISOString(), payload: { entityType: "workspace", branch }, attempts: 1 });
		assert.equal(triggers.evaluateRuntimeTriggerEvent(event("event-1", "one"), start), 1);
		assert.equal(triggers.evaluateRuntimeTriggerEvent(event("event-1", "one"), start), 0, "redelivery must not extend the debounce window");
		assert.equal(triggers.evaluateRuntimeTriggerEvent(event("event-2", "two"), new Date(start.getTime() + 50)), 1);
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start.getTime() + 149)), 0);
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start.getTime() + 150)), 1);
		let outbox = world.claimRuntimeOutbox("test-trigger-evaluator", 10);
		let fired = outbox.find((item) => item.topic === "runtime.trigger.fired");
		assert.ok(fired);
		assert.equal(fired.payload.coalescedEventCount, 2);
		assert.equal(fired.payload.sourcePayload.branch, "two");
		assert.equal(fired.payload.action.kind, "notify");
		assert.equal(world.acknowledgeRuntimeOutbox(fired.id, "test-trigger-evaluator"), true);

		assert.equal(triggers.evaluateRuntimeTriggerEvent(event("event-3", "three"), new Date(start.getTime() + 200)), 1);
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start.getTime() + 300)), 0, "cooldown delays the pending firing");
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start.getTime() + 1_149)), 0);
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start.getTime() + 1_150)), 1);
		outbox = world.claimRuntimeOutbox("test-trigger-evaluator", 10);
		fired = outbox.find((item) => item.topic === "runtime.trigger.fired");
		assert.ok(fired);
		assert.equal(fired.payload.ruleId, rule.id);
		assert.equal(fired.payload.sourcePayload.branch, "three");

		const memoryRule = triggers.upsertRuntimeTriggerRule({
			name: "Low available memory", topic: "world.observation.recorded",
			match: { entityType: "system_memory", "attributes.freePercentBucket": 15 },
			action: { kind: "notify" }, debounceMs: 0,
		});
		const memoryObservation = world.recordWorldObservation({
			source: "system-memory-sensor", sourceRef: "memory-sample-1", sourceNamespace: "system_resource", sourceKey: "memory",
			entityType: "system_memory", attributes: { freePercent: 18.2, freePercentBucket: 15, sampleSource: "test", unrelatedPrivateField: "omit" },
			authorizationScope: "local_system:memory",
		});
		const recorded = world.claimRuntimeOutbox("memory-trigger-source", 50).find((item) => item.topic === "world.observation.recorded" && item.payload.observationId === memoryObservation.observationId);
		assert.ok(recorded, "sensor observation is delivered as a durable world event");
		const memoryNow = new Date();
		assert.equal(triggers.evaluateRuntimeTriggerEvent(recorded, memoryNow), 1, "trigger rules match their referenced World Model observation");
		assert.equal(triggers.processDueRuntimeTriggers(new Date(memoryNow.getTime() + 1)), 1);
		const memoryFiring = world.claimRuntimeOutbox("memory-trigger-fired", 50).find((item) => item.topic === "runtime.trigger.fired" && item.payload.ruleId === memoryRule.id);
		assert.equal(memoryFiring.payload.sourcePayload.entityType, "system_memory");
		assert.equal(memoryFiring.payload.sourcePayload.attributes.freePercentBucket, 15);
		assert.equal("unrelatedPrivateField" in memoryFiring.payload.sourcePayload.attributes, false, "only explicitly matched fields are persisted in trigger input");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
});

test("runtime-triggered workspace observations carry depth one and cannot recursively fire another action", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-trigger-depth-test-"));
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		const [{ initializeNodeDatabase }, paths, triggers, world] = await Promise.all([
			import("../dist/database.js"), import("../dist/paths.js"), import("../dist/trigger-ops.js"), import("../dist/world-model-ops.js"),
		]);
		await initializeNodeDatabase();
		const db = new DatabaseSync(paths.databasePath);
		const workspace = "/tmp/triggered-workspace";
		db.prepare("INSERT INTO work_triggers(id,source,thread_id,actor,payload,admission,received_at) VALUES(?,?,?,?,?,?,?)")
			.run("trigger-ticket", "runtime_trigger", "thread", "local-user", "{}", "{}", "2026-11-10T00:00:00.000Z");
		db.prepare(`INSERT INTO work_tickets(id,trigger_id,source,thread_id,title,mandate_json,state,assignment_state,cwd,session_id,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run("trigger-ticket", "trigger-ticket", "runtime_trigger", "thread", "Automated run", "{}", "open", "running", workspace, "trigger-session", "2026-11-10T00:00:00.000Z", "2026-11-10T00:00:00.000Z");
		db.prepare(`INSERT INTO work_assignments(id,ticket_id,executor,session_id,cwd,state,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?)`).run("trigger-assignment", "trigger-ticket", "pi", "trigger-session", workspace, "running", "2026-11-10T00:00:00.000Z", "2026-11-10T00:00:00.000Z");
		db.close();
		assert.equal(triggers.runtimeTriggerProvenanceForWorkspace(workspace, "2026-11-10T00:00:00.000Z").depth, 1);
		const completion = new DatabaseSync(paths.databasePath);
		completion.prepare("UPDATE work_assignments SET state='succeeded',updated_at=? WHERE id=?").run("2026-11-10T00:02:00.000Z", "trigger-assignment");
		completion.close();
		const completionProvenance = triggers.runtimeTriggerProvenanceForWorkspace(workspace, "2026-11-10T00:01:00.000Z");
		assert.equal(completionProvenance.depth, 1, "a completed run remains causal until the sensor observes it");
		assert.equal(completionProvenance.watermark, "2026-11-10T00:02:00.000Z");
		assert.equal(triggers.runtimeTriggerProvenanceForWorkspace(workspace, "2026-11-10T00:03:00.000Z").depth, 0, "the observation watermark releases later independent changes");
		triggers.upsertRuntimeTriggerRule({ name: "Workspace automation", topic: "world.observation.recorded", match: { entityType: "workspace" }, action: { kind: "notify" }, debounceMs: 0 });
		const generated = world.recordWorldObservation({ source: "workspace-sensor", sourceRef: "trigger-output", sourceNamespace: "workspace_path", sourceKey: "/tmp/trigger-depth", entityType: "workspace", attributes: { branch: "main", triggerDepth: 1 }, authorizationScope: "local_workspace:/tmp/trigger-depth" });
		const root = world.recordWorldObservation({ source: "workspace-sensor", sourceRef: "user-output", sourceNamespace: "workspace_path", sourceKey: "/tmp/user-change", entityType: "workspace", attributes: { branch: "main" }, authorizationScope: "local_workspace:/tmp/user-change" });
		const events = world.claimRuntimeOutbox("trigger-depth-test", 50).filter((event) => event.topic === "world.observation.recorded");
		assert.equal(triggers.evaluateRuntimeTriggerEvent(events.find((event) => event.payload.observationId === generated.observationId)), 0, "an observation caused by an automated worker cannot schedule a second automated action");
		assert.equal(triggers.evaluateRuntimeTriggerEvent(events.find((event) => event.payload.observationId === root.observationId)), 1, "independent user changes remain eligible");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
});
