import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("interactive Pi trace records safe lifecycle summaries in unified Activity projection", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-conversation-trace-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, paths, trace, world] = await Promise.all([
			import("../dist/database.js"), import("../dist/paths.js"), import("../dist/conversation-trace-ops.js"), import("../dist/world-model-ops.js"),
		]);
		await initializeNodeDatabase();
		trace.recordConversationTraceEvent("conversation-1", { type: "message_end", message: { role: "assistant", content: "private response body" } });
		trace.recordConversationTraceEvent("conversation-1", { type: "tool_execution_end", toolName: "web_search", isError: false, durationMs: 42, args: { query: "private query" }, result: { content: "private result" } });
		trace.recordConversationTraceEvent("conversation-1", { type: "message_update", message: { content: "private stream delta" } });
		trace.recordConversationTraceEvent("../bad-session", { type: "agent_start" });
		const db = new DatabaseSync(paths.databasePath);
		db.prepare("INSERT INTO security_audit(id,actor_id,event_type,resource_id,details_json,created_at) VALUES(?,?,?,?,?,?)")
			.run("audit-action-1", "test-user", "action.authorized", "authorization-1", "{}", new Date().toISOString());
		db.close();
		const events = world.listRuntimeEvents(10).filter((event) => event.kind === "trace");
		assert.equal(events.length, 3);
		assert.ok(events.filter((event) => event.topic === "conversation.trace").every((event) => event.aggregateId === "conversation-1"));
		assert.equal(events.find((event) => event.topic === "security.action").payload.summary, "授权状态变更 · authorized");
		assert.equal(events.find((event) => event.payload.eventType === "tool_execution_end").payload.details.durationMs, 42);
		const serialized = JSON.stringify(events);
		for (const secret of ["private response body", "private query", "private result", "private stream delta"]) assert.equal(serialized.includes(secret), false);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
