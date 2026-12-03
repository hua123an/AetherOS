import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("SuperAgent worker snapshots persist in SQLite with revision and epoch metadata", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-worker-repository-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const database = await import("../dist/database.js");
		const paths = await import("../dist/paths.js");
		const repository = await import("@aether/superagent");
		await database.initializeNodeDatabase();
		const taskId = randomUUID();
		const now = new Date().toISOString();
		const snapshot = { taskId, status: "queued", profileId: "coding", createdAt: now, updatedAt: now, prompt: "persist this worker" };
		let db = new DatabaseSync(paths.databasePath);
		assert.deepEqual(repository.saveSuperagentWorkerRun(db, snapshot), { revision: 1, epoch: 1 });
		assert.deepEqual(repository.loadSuperagentWorkerRun(db, taskId), snapshot);
		assert.deepEqual(repository.listSuperagentWorkerRuns(db, ["queued"]), [snapshot]);
		assert.equal(db.prepare("SELECT revision,epoch FROM superagent_worker_runs WHERE task_id=?").get(taskId).revision, 1);
		assert.equal(db.prepare("SELECT revision,epoch FROM superagent_worker_runs WHERE task_id=?").get(taskId).epoch, 1);
		db.close();

		await database.initializeNodeDatabase();
		const updated = { ...snapshot, status: "executing", updatedAt: new Date().toISOString() };
		db = new DatabaseSync(paths.databasePath);
		assert.deepEqual(repository.saveSuperagentWorkerRun(db, updated), { revision: 2, epoch: 2 });
		assert.deepEqual(repository.listSuperagentWorkerRuns(db, ["queued"]), []);
		assert.deepEqual(repository.listSuperagentWorkerRuns(db, ["executing"]), [updated]);
		assert.deepEqual({ ...db.prepare("SELECT revision,epoch FROM superagent_worker_runs WHERE task_id=?").get(taskId) }, { revision: 2, epoch: 2 });
		db.close();
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
