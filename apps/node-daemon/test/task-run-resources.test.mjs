import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("Task Run usage is persisted, budgeted, and returned through the run contract", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-task-resources-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, tasks] = await Promise.all([
			import("../dist/database.js"), import("../dist/task-ops.js"),
		]);
		await initializeNodeDatabase();
		const task = tasks.createTask({ title: "Resource fixture", prompt: "work", cwd: isolated, schedule: { kind: "once", runAt: new Date(Date.now() + 60_000).toISOString() } });
		const { run } = tasks.claimTaskRun(task.id, "manual");
		tasks.recordTaskRunMemorySample(run.id, 256 * 1024 * 1024);
		tasks.recordTaskRunMemorySample(run.id, 128 * 1024 * 1024);
		tasks.recordTaskRunCpuMillis(run.id, 1200);
		tasks.recordTaskRunCpuMillis(run.id, 800);
		tasks.recordTaskRunUsage(run.id, { totalTokens: 1200, toolCalls: 4 });
		tasks.recordTaskRunUsage(run.id, { totalTokens: 800, toolCalls: 3 });
		const budget = tasks.getTaskRunResourceBudget(run.id);
		assert.equal(budget.totalTokensUsed, 2000);
		assert.equal(budget.totalToolCallsUsed, 7);
		assert.equal(budget.maxTotalTokens, 70000);
		assert.equal(budget.maxToolCalls, 60);
		assert.equal(budget.maxDurationMs, 1800000);
		assert.equal(budget.maxMemoryMb, 2048);
		assert.equal(budget.peakRssBytes, 256 * 1024 * 1024);
		assert.equal(budget.maxCpuSeconds, 1800);
		assert.equal(budget.totalCpuMillisUsed, 2000);
		assert.ok(Number.isFinite(budget.elapsedMs) && budget.elapsedMs >= 0);
		const listed = tasks.listTasks().runs.find((item) => item.id === run.id);
		assert.equal(listed.totalTokensUsed, 2000);
		assert.equal(listed.totalToolCallsUsed, 7);
		assert.equal(listed.usageRecorded, true);
		assert.equal(listed.maxTotalTokens, 70000);
		assert.equal(listed.maxToolCalls, 60);
		assert.equal(listed.maxMemoryMb, 2048);
		assert.equal(listed.peakRssBytes, 256 * 1024 * 1024);
		assert.equal(listed.maxCpuSeconds, 1800);
		assert.equal(listed.totalCpuMillisUsed, 2000);
		const finished = tasks.finishTaskRun(run.id, { status: "failed", error: "quota reached", limitReason: "token_budget" });
		assert.equal(finished.limitReason, "token_budget");
		assert.equal(finished.usageRecorded, true);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
