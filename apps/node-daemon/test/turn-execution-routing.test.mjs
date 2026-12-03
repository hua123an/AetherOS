import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * Measured against a mock provider streaming for 6.2s: the first answer delta reached the event
 * stream 4801ms after the turn started through the isolated worker, and 521ms in process — the
 * provider's own duration was identical. The worker buys crash containment and a per-turn process
 * budget, which autonomous work needs and a user waiting on a reply cannot pay for.
 */
test("interactive turns run in the daemon process, autonomous turns keep the worker", async () => {
	const { resolveTurnExecution } = await import("../dist/agent/pi.js");
	assert.equal(resolveTurnExecution("interactive_session"), "in-process");
	for (const source of ["task_runtime", "swarm_worker", "superagent_worker", "managed_execution", "gateway_write", "gateway_read"]) {
		assert.equal(resolveTurnExecution(source), "worker", `${source} keeps process isolation`);
	}
});

test("a worker child never spawns another worker, and the escape hatch restores isolation", async () => {
	const { resolveTurnExecution } = await import("../dist/agent/pi.js");
	assert.equal(resolveTurnExecution("interactive_session", { workerChild: true }), "in-process", "the child runs its own turn in place");
	assert.equal(resolveTurnExecution("task_runtime", { workerChild: true }), "in-process");
	assert.equal(resolveTurnExecution("interactive_session", { env: { AETHER_PI_WORKER_CHILD: "1" } }), "in-process");
	assert.equal(resolveTurnExecution("interactive_session", { env: { AETHER_PI_INTERACTIVE_WORKER: "1" } }), "worker", "AETHER_PI_INTERACTIVE_WORKER=1 pins the old behaviour");
	assert.equal(resolveTurnExecution("task_runtime", { env: { AETHER_PI_INTERACTIVE_WORKER: "1" } }), "worker");
});
