import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentApplication } from "@aether/superagent";
import { test } from "vitest";

test("trigger revisions clear stale candidates, retain cooldown, reject internal feedback, and fence task admission", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-trigger-revisions-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, triggers, world, { createSuperagentSqliteRepository }] = await Promise.all([
			import("../dist/database.js"), import("../dist/trigger-ops.js"), import("../dist/world-model-ops.js"), import("../dist/superagent-sqlite-repository.js"),
		]);
		await initializeNodeDatabase();
		const input = { name: "Changes", topic: "workspace.changed", match: { branch: "main" }, action: { kind: "notify" }, debounceMs: 100, cooldownMs: 1000 };
		const rule = triggers.upsertRuntimeTriggerRule(input);
		const start = Date.now();
		const event = () => ({ kind: "event", id: randomUUID(), topic: input.topic, aggregateId: "workspace", createdAt: new Date().toISOString(), payload: { branch: "main" }, attempts: 1 });
		triggers.evaluateRuntimeTriggerEvent(event(), new Date(start));
		const updated = triggers.upsertRuntimeTriggerRule({ ...input, id: rule.id, name: "Revised changes" });
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start + 100)), 0, "editing a rule clears candidates admitted by its previous revision");
		triggers.evaluateRuntimeTriggerEvent(event(), new Date(start + 200));
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start + 300)), 1);
		let firing = world.claimRuntimeOutbox("revision-test", 50).find((entry) => entry.topic === "runtime.trigger.fired");
		assert.equal(firing.payload.ruleRevision, updated.revision);
		triggers.upsertRuntimeTriggerRule({ ...input, id: rule.id, enabled: false });
		const enabled = triggers.upsertRuntimeTriggerRule({ ...input, id: rule.id });
		triggers.evaluateRuntimeTriggerEvent(event(), new Date(start + 400));
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start + 500)), 0, "disable/enable preserves the previous cooldown");
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start + 1300)), 1);
		const wildcard = triggers.upsertRuntimeTriggerRule({ name: "All external events", topic: "*", debounceMs: 0 });
		assert.equal(triggers.evaluateRuntimeTriggerEvent(firing), 0);
		assert.equal(triggers.evaluateRuntimeTriggerEvent({ ...firing, topic: "runtime.trigger.action_failed" }), 0);
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start + 1400)), 0);
		const legacy = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"));
		try {
			legacy.prepare(`INSERT INTO runtime_trigger_state(rule_id,pending_event_id,pending_topic,pending_payload_json,pending_count,due_at,updated_at)
				VALUES(?,?,'runtime.trigger.fired','{}',1,?,?)`).run(wildcard.id, randomUUID(), new Date(start + 1500).toISOString(), new Date(start).toISOString());
		} finally { legacy.close(); }
		assert.equal(triggers.processDueRuntimeTriggers(new Date(start + 1500)), 0, "legacy feedback candidates are cleared during recovery");
		assert.throws(() => triggers.upsertRuntimeTriggerRule({ ...input, match: { "attributes.__proto__.polluted": true } }), /own-property/);
		assert.equal(Object.prototype.polluted, undefined);

		const workspace = join(isolated, "workspace");
		await mkdir(workspace);
		const action = { kind: "superagent", prompt: "Inspect", cwd: workspace };
		const actionRule = triggers.upsertRuntimeTriggerRule({ name: "Inspect", topic: "workspace.changed", action });
		let starts = 0;
		const application = createSuperagentApplication({
			databasePath: join(process.env.AETHER_DIR, "aether.db"), assertWritesEnabled: () => {}, exists: () => true,
			repository: createSuperagentSqliteRepository(),
			worker: { start: async () => { starts += 1; }, getStatus: async () => ({ task: null }), queueFollowUp: async () => {}, stop: () => false },
			router: { route: async () => {
				triggers.upsertRuntimeTriggerRule({ id: actionRule.id, name: "Disabled while Router was pending", topic: "workspace.changed", action, enabled: false });
				return { profileId: "review", reason: "Read-only review" };
			} },
		});
		const firingId = randomUUID();
		await assert.rejects(() => application.submitSuperagentTicket(randomUUID(), "Inspect workspace", workspace, {
			firingId, ruleId: actionRule.id, ruleRevision: actionRule.revision, sourceEventId: randomUUID(),
			action, sourceTopic: "workspace.changed", sourcePayload: {},
		}), /disabled or deleted before task admission/);
		assert.equal(starts, 0);
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			for (const table of ["work_tickets", "work_triggers", "tasks", "task_runs"]) assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0);
		} finally { db.close(); }
		assert.equal(enabled.revision, 4);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
