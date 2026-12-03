import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("scheduled tasks persist their goal link, expose its title, and tolerate goal deletion", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-task-goal-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, tasks, storage] = await Promise.all([
			import("../dist/database.js"), import("../dist/task-ops.js"), import("../dist/storage.js"),
		]);
		await initializeNodeDatabase();
		storage.upsertPersonalGoal({ id: "goal-release", title: "Ship release", status: "active", source: "user" });
		const task = tasks.createTask({
			title: "Prepare release", prompt: "Check release readiness", goalId: "goal-release",
			schedule: { kind: "once", runAt: new Date(Date.now() + 60_000).toISOString() },
		});
		assert.equal(task.goalId, "goal-release");
		assert.equal(tasks.getTask(task.id).goalTitle, "Ship release");
		assert.equal(tasks.listTasks().tasks.find((item) => item.id === task.id).goalTitle, "Ship release");
		assert.throws(() => tasks.createTask({ goalId: "missing", schedule: { kind: "once", runAt: new Date(Date.now() + 60_000).toISOString() } }), /Personal goal not found/);
		assert.equal(storage.deletePersonalGoal("goal-release"), true);
		assert.equal(tasks.getTask(task.id).goalId, null, "ON DELETE SET NULL preserves task history");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
