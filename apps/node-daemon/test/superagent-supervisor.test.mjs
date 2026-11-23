import assert from "node:assert/strict";
import { test } from "vitest";

test("Supervisor enforces separate normal and human lanes, FIFO dispatch, and duplicate suppression", async () => {
	const { createSuperagentSupervisor } = await import("@aether/superagent");
	const started = [];
	const releases = new Map();
	const supervisor = createSuperagentSupervisor({
		normalConcurrency: 3,
		humanConcurrency: 1,
		run: (taskId) => new Promise((resolve) => { started.push(taskId); releases.set(taskId, resolve); }),
	});
	for (const id of ["n1", "n2", "n3", "n4"]) assert.equal(supervisor.enqueue(id, "normal"), true);
	assert.equal(supervisor.enqueue("n1", "normal"), false);
	assert.equal(supervisor.enqueue("follow-up", "human"), true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ["n1", "n2", "n3", "follow-up"]);
	assert.deepEqual(supervisor.snapshot().queued, [{ taskId: "n4", lane: "normal" }]);
	releases.get("n2")();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(started.at(-1), "n4");
	assert.equal(supervisor.snapshot().running.length, 4);
	for (const release of releases.values()) release();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(supervisor.snapshot().running.length, 0);
});
