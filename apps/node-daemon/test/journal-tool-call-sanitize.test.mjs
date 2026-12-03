import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

/**
 * A model stream can end with a degenerate tool call — empty id, empty name.
 * The runtime still runs it, gets `Tool  not found`, and journals both the call
 * and its result. From then on every request carries
 * `{role:"tool", tool_call_id:""}`, which OpenAI-compatible providers reject
 * with `400 ... missing field tool_call_id`, so the conversation can never
 * continue.
 *
 * `readAgentHistory` must drop that pair before the history reaches the model,
 * while leaving a well-formed tool exchange untouched.
 */
test("history drops an unidentifiable tool call together with its result", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-journal-sanitize-"));
	const dataDir = join(isolated, "data");
	const sessionId = "sanitize-case";
	const sessions = join(dataDir, "sessions");
	await mkdir(sessions, { recursive: true });

	const entries = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } },
		// A valid exchange: a real id and name, and a result that answers it.
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "bash" }],
				timestamp: 2,
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			},
		},
		// The degenerate call and the result that answers it.
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "", name: "" }], timestamp: 4 },
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "",
				toolName: "",
				content: [{ type: "text", text: "Tool  not found" }],
				isError: true,
				timestamp: 5,
			},
		},
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 6 } },
	];
	await writeFile(
		join(sessions, `${sessionId}.jsonl`),
		entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
		"utf8",
	);

	process.env.AETHER_DIR = dataDir;
	const { readAgentHistory } = await import("../dist/journal.js");
	const history = await readAgentHistory(sessionId);

	const toolResults = history.filter((message) => message.role === "toolResult");
	const emptyCalls = history
		.filter((message) => message.role === "assistant" && Array.isArray(message.content))
		.flatMap((message) => message.content)
		.filter((block) => (block.type === "toolCall" || block.type === "tool_use") && (!block.id || !block.name));

	// Every remaining tool result carries an id the provider will accept.
	for (const result of toolResults) {
		assert.ok(typeof result.toolCallId === "string" && result.toolCallId.length > 0);
	}
	// No tool call without an id or a name survives.
	assert.equal(emptyCalls.length, 0);
	// The valid exchange is untouched.
	assert.equal(toolResults.length, 1);
	assert.equal(toolResults[0].toolCallId, "call_1");
	// The user turn and the closing assistant turn are still there.
	assert.equal(history.filter((message) => message.role === "user").length, 1);
	assert.ok(history.some((message) => message.role === "assistant" && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === "done")));
});

test("journal branch_head rollback preserves audit history while rewinding active branch and signaling replaced cursor", async () => {
	// paths.js binds dataDir when first imported by the test above, so reuse the active AETHER_DIR.
	const dataDir = process.env.AETHER_DIR ?? join(await mkdtemp(join(tmpdir(), "aether-journal-branch-")), "data");
	process.env.AETHER_DIR = dataDir;
	const {
		appendAgentMessage,
		appendCompaction,
		getConversation,
		readAgentHistory,
		rollbackToLastUserMessage,
	} = await import("../dist/journal.js");
	const { readFile } = await import("node:fs/promises");

	const sessionId = "branch-rollback-case";
	const u1 = await appendAgentMessage(sessionId, {
		role: "user",
		content: [{ type: "text", text: "first question" }],
		timestamp: 100,
	});
	const a1 = await appendAgentMessage(sessionId, {
		role: "assistant",
		content: [{ type: "text", text: "first answer" }],
		timestamp: 200,
	});
	const u2 = await appendAgentMessage(sessionId, {
		role: "user",
		content: [{ type: "text", text: "second question" }],
		timestamp: 300,
	});
	const a2Tool = await appendAgentMessage(sessionId, {
		role: "assistant",
		content: [{ type: "toolCall", id: "call_ok", name: "read" }],
		timestamp: 400,
	});
	const toolRes = await appendAgentMessage(sessionId, {
		role: "toolResult",
		toolCallId: "call_ok",
		toolName: "read",
		content: [{ type: "text", text: "file contents" }],
		isError: false,
		timestamp: 450,
	});
	const a2Final = await appendAgentMessage(sessionId, {
		role: "assistant",
		content: [{ type: "text", text: "old second answer" }],
		timestamp: 500,
	});

	// Targeting an earlier turn's assistant entry must be rejected.
	await assert.rejects(
		() => rollbackToLastUserMessage(sessionId, { targetEntryId: a1 }),
		/Can only retry the latest assistant turn/,
	);

	// Roll back the latest assistant turn (including its tool call & result) to u2.
	const rollback = await rollbackToLastUserMessage(sessionId, { targetEntryId: a2Final });
	assert.equal(rollback.userEntryId, u2);
	assert.deepEqual(rollback.removedEntryIds, [a2Tool, toolRes, a2Final]);
	assert.equal(rollback.history.length, 3);
	assert.equal(rollback.history.at(-1).role, "user");

	// Stale cursor (a2Final) is no longer on the active branch: getConversation must return full snapshot with replaced: true.
	const afterRollback = await getConversation(sessionId, a2Final);
	assert.equal(afterRollback.incremental, false);
	assert.equal(afterRollback.replaced, true);
	assert.equal(afterRollback.lastEntryId, u2);
	assert.deepEqual(afterRollback.messages.map((m) => m.entryId), [u1, a1, u2]);

	// Appending the new assistant reply links parentId to u2.
	const a2Retry = await appendAgentMessage(sessionId, {
		role: "assistant",
		content: [{ type: "text", text: "regenerated second answer" }],
		timestamp: 600,
	});
	const activeHistory = await readAgentHistory(sessionId);
	assert.equal(activeHistory.length, 4);
	assert.equal(activeHistory.filter((m) => m.role === "user").length, 2, "must not duplicate user message");
	assert.equal(activeHistory.at(-1).content[0].text, "regenerated second answer");

	// Active cursor (u2) still works incrementally, while superseded cursor (a2Final) still reports replaced: true.
	const incrementalFromU2 = await getConversation(sessionId, u2);
	assert.equal(incrementalFromU2.incremental, true);
	assert.equal(incrementalFromU2.replaced, false);
	assert.deepEqual(incrementalFromU2.messages.map((m) => m.entryId), [a2Retry]);

	const replacedFromOldAssistant = await getConversation(sessionId, a2Final);
	assert.equal(replacedFromOldAssistant.incremental, false);
	assert.equal(replacedFromOldAssistant.replaced, true);
	assert.deepEqual(replacedFromOldAssistant.messages.map((m) => m.entryId), [u1, a1, u2, a2Retry]);

	// Audit trail on disk retains both the old attempt and the branch_head record.
	const rawLines = (await readFile(join(dataDir, "sessions", `${sessionId}.jsonl`), "utf8"))
		.trim()
		.split(/\r?\n/)
		.map((line) => JSON.parse(line));
	assert.ok(rawLines.some((entry) => entry.id === a2Final), "superseded assistant entry stays in JSONL audit trail");
	assert.ok(rawLines.some((entry) => entry.type === "branch_head" && entry.parentId === u2));

	// Compaction after the last user message blocks rolling back across the compaction boundary.
	await appendCompaction(sessionId, "compacted summary", 1);
	await assert.rejects(
		() => rollbackToLastUserMessage(sessionId),
		/Cannot retry across a compaction boundary/,
	);
});
