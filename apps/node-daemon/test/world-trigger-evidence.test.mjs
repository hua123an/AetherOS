import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentApplication } from "@aether/superagent";
import { test } from "vitest";

test("world triggers preserve original evidence and recheck live scoped conditions before firing or admitting work", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-trigger-evidence-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, world, triggers, { createSuperagentSqliteRepository }] = await Promise.all([
			import("../dist/database.js"), import("../dist/world-model-ops.js"), import("../dist/trigger-ops.js"), import("../dist/superagent-sqlite-repository.js"),
		]);
		await initializeNodeDatabase();
		const base = Date.now();
		const scope = "local_system:memory";
		const record = (sourceRef, freePercentBucket, tick, authorizationScope = scope, expiresAt) => world.recordWorldObservation({
			source: "memory-sensor", sourceRef, sourceNamespace: "system_resource", sourceKey: "memory", entityType: "system_memory",
			attributes: { freePercentBucket }, authorizationScope, observedAt: new Date(base + tick).toISOString(), ...(expiresAt ? { expiresAt } : {}),
		});
		const eventFor = (observationId) => world.claimRuntimeOutbox("trigger-evidence-test", 500)
			.find((event) => event.topic === "world.observation.recorded" && event.payload.observationId === observationId);
		const match = { entityType: "system_memory", "attributes.freePercentBucket": 15 };
		const rule = triggers.upsertRuntimeTriggerRule({ name: "Low memory", topic: "world.observation.recorded", match, action: { kind: "notify" }, debounceMs: 100 });
		const low = record("low-first", 15, 0);
		record("recovered-before-delivery", 80, 1);
		const delayed = eventFor(low.observationId);
		assert.equal(triggers.evaluateRuntimeTriggerEvent(delayed, new Date(base + 2)), 1, "matching the original event must use its own observation, despite a newer projection");
		assert.equal(triggers.processDueRuntimeTriggers(new Date(base + 102)), 0, "a recovered state cancels the pending state-triggered action");
		const lowAgain = record("low-again", 15, 200);
		record("unrelated-scope", 99, 300, "private:other-workspace");
		const scopedEvent = eventFor(lowAgain.observationId);
		assert.equal(triggers.evaluateRuntimeTriggerEvent(scopedEvent, new Date(base + 301)), 1);
		assert.equal(triggers.evaluateRuntimeTriggerEvent({ ...scopedEvent, id: randomUUID(), aggregateId: "wrong-entity" }, new Date(base + 301)), 0);
		assert.equal(triggers.processDueRuntimeTriggers(new Date(base + 401)), 1, "another authorization scope cannot override the pending condition");
		const fired = world.claimRuntimeOutbox("scoped-firing-test", 500).find((event) => event.payload.ruleId === rule.id);
		assert.equal(fired.payload.sourcePayload.observationId, lowAgain.observationId);
		assert.equal(fired.payload.sourcePayload.authorizationScope, scope);
		assert.equal(fired.payload.sourcePayload.attributes.freePercentBucket, 15);

		const cwd = join(isolated, "workspace");
		await mkdir(cwd);
		const action = { kind: "superagent", prompt: "Diagnose memory pressure", cwd };
		const actionRule = triggers.upsertRuntimeTriggerRule({ name: "Diagnose", topic: "world.observation.recorded", match, action, debounceMs: 0 });
		const toAdmit = record("low-before-admission", 15, 500);
		triggers.evaluateRuntimeTriggerEvent(eventFor(toAdmit.observationId), new Date(base + 501));
		triggers.processDueRuntimeTriggers(new Date(base + 601));
		const actionFiring = world.claimRuntimeOutbox("action-firing-test", 500).find((event) => event.payload.ruleId === actionRule.id).payload;
		let starts = 0;
		const app = createSuperagentApplication({
			databasePath: join(process.env.AETHER_DIR, "aether.db"), assertWritesEnabled: () => {}, exists: () => true,
			repository: createSuperagentSqliteRepository(),
			worker: { start: async () => { starts += 1; }, getStatus: async () => ({ task: null }), queueFollowUp: async () => {}, stop: () => false },
			router: { route: async () => {
				record("recovered-during-routing", 80, 700);
				return { profileId: "review", reason: "Diagnosis" };
			} },
		});
		await assert.rejects(() => app.submitSuperagentTicket(randomUUID(), "Diagnose memory", cwd, {
			firingId: actionFiring.firingId, ruleId: actionRule.id, ruleRevision: actionRule.revision,
			sourceEventId: actionFiring.sourceEventId, action, sourceTopic: actionFiring.sourceTopic, sourcePayload: actionFiring.sourcePayload,
		}), /conditions changed before task admission/);
		assert.equal(starts, 0);
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try { assert.equal(db.prepare("SELECT COUNT(*) AS count FROM work_tickets").get().count, 0); }
		finally { db.close(); }
		const expiring = record("expiring-low", 15, 800, scope, new Date(base + 10_000).toISOString());
		const expiryEvent = eventFor(expiring.observationId);
		triggers.evaluateRuntimeTriggerEvent(expiryEvent, new Date(base + 801));
		assert.equal(triggers.processDueRuntimeTriggers(new Date(base + 20_000)), 0, "expired evidence cannot start a task");
		assert.equal(triggers.evaluateRuntimeTriggerEvent(expiryEvent, new Date(base + 20_000)), 0);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
