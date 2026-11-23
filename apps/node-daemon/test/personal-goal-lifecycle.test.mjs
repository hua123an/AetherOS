import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("personal goals enforce lifecycle transitions, archive/restore, and bounded progress", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-goal-lifecycle-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, storage] = await Promise.all([
			import("../dist/database.js"), import("../dist/storage.js"),
		]);
		await initializeNodeDatabase();
		const base = { id: "goal-lifecycle", title: "Lifecycle", source: "user", progress: 0 };
		storage.upsertPersonalGoal({ ...base, status: "draft" });
		assert.throws(() => storage.upsertPersonalGoal({ ...base, status: "unknown" }), /invalid personal goal status/);
		assert.throws(() => storage.upsertPersonalGoal({ ...base, status: "active", progress: 1.2 }), /between 0 and 1/);
		assert.throws(() => storage.upsertPersonalGoal({ ...base, status: "completed", progress: 1 }), /invalid personal goal transition: draft -> completed/);
		assert.throws(() => storage.upsertPersonalGoal({ ...base, status: "completed", progress: 0 }), /must have 100% progress/);

		storage.upsertPersonalGoal({ ...base, status: "active" });
		assert.throws(() => storage.upsertPersonalGoal({ ...base, status: "archived" }), /invalid personal goal transition: active -> archived/);
		assert.throws(() => storage.upsertPersonalGoal({ ...base, status: "active", progress: 1 }), /requires a completed status/);
		assert.throws(() => storage.updatePersonalGoalProgress(base.id, Number.NaN), /finite number/);
		assert.equal(storage.updatePersonalGoalProgress(base.id, 0.6), true);
		assert.equal(storage.updatePersonalGoalProgress(base.id, 1, "waiting"), true, "100% progress automatically completes the goal even if a conflicting status was supplied");
		assert.equal(storage.listPersonalGoals("completed")[0].progress, 1);
		assert.throws(() => storage.updatePersonalGoalProgress(base.id, 0.8, "completed"), /must have 100% progress/);

		const completed = storage.listPersonalGoals("completed")[0];
		storage.upsertPersonalGoal({ ...completed, status: "archived" });
		assert.equal(storage.listPersonalGoals("archived")[0].status, "archived");
		assert.throws(() => storage.updatePersonalGoalProgress(base.id, 0.9), /cannot change progress while.*archived/);
		storage.upsertPersonalGoal({ ...storage.listPersonalGoals("archived")[0], status: "active", progress: 0.9 });
		assert.equal(storage.listPersonalGoals("active")[0].progress, 0.9);

		const cancelledId = "goal-cancelled";
		storage.upsertPersonalGoal({ id: cancelledId, title: "Cancel me", status: "draft", source: "user" });
		storage.upsertPersonalGoal({ id: cancelledId, title: "Cancel me", status: "cancelled", source: "user" });
		storage.upsertPersonalGoal({ ...storage.listPersonalGoals("cancelled")[0], status: "archived" });
		assert.equal(storage.listPersonalGoals("archived").length, 1);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
