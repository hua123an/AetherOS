import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("Task Run trace persists safe Pi lifecycle metadata without message, tool argument, or result content", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-task-trace-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, tasks, world] = await Promise.all([
			import("../dist/database.js"), import("../dist/task-ops.js"), import("../dist/world-model-ops.js"),
		]);
		await initializeNodeDatabase();
		const task = tasks.createTask({ title: "Trace fixture", prompt: "private prompt", cwd: isolated, schedule: { kind: "once", runAt: new Date(Date.now() + 60_000).toISOString() } });
		const { run } = tasks.claimTaskRun(task.id, "manual");
		const stepRunId = tasks.createStepRun(run.id, "main");
		tasks.recordTaskRunTraceEvent(run.id, stepRunId, { type: "message_end", message: { role: "assistant", content: "private assistant body" } });
		tasks.recordTaskRunTraceEvent(run.id, stepRunId, { type: "tool_execution_start", toolName: "workspace_read_file", args: { path: "/private/secret.txt", token: "private tool argument" } });
		tasks.recordTaskRunTraceEvent(run.id, stepRunId, { type: "tool_execution_end", toolName: "workspace_read_file", result: { content: "private tool result" }, isError: false, durationMs: 27 });
		// Streaming deltas can contain arbitrary user content and are intentionally ignored.
		tasks.recordTaskRunTraceEvent(run.id, stepRunId, { type: "message_update", message: { content: "private delta" } });
		const { events } = tasks.listTaskRunTraceEvents(run.id);
		assert.equal(events.length, 3);
		assert.equal(events[0].summary, "模型消息完成");
		assert.equal(events[1].summary, "工具 workspace_read_file开始执行");
		assert.equal(events[2].summary, "工具 workspace_read_file执行完成（27 ms）");
		assert.equal(events[2].details.isError, false);
		assert.equal(events[2].stepRunId, stepRunId);
		const activity = world.listRuntimeEvents(10);
		assert.equal(activity.filter((item) => item.kind === "trace").length, 3);
		assert.equal(activity.find((item) => item.id === events[2].id).topic, "task.run.trace");
		assert.equal(activity.find((item) => item.id === events[2].id).payload.details.durationMs, 27);
		const serialized = JSON.stringify(events);
		for (const secret of ["private assistant body", "/private/secret.txt", "private tool argument", "private tool result", "private delta"]) {
			assert.equal(serialized.includes(secret), false, `trace excludes ${secret}`);
		}
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
