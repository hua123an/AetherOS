import assert from "node:assert/strict";
import { test } from "vitest";

function failedCall(guard, event) {
 const start = guard.observe(event);
 return start ?? guard.observe({ type: "tool_execution_end", toolCallId: event.toolCallId, isError: true, result: { content: [{ type: "text", text: "unchanged error" }] } });
}

test("Pi run governance enforces tool, token, and repeated-action budgets", async () => {
	const { createRunGovernance, interactiveRunBudget, enforceHardRunLimits, INTERACTIVE_RUN_MS } = await import("../dist/agent/run-governance.js");
	const interactive = createRunGovernance(interactiveRunBudget({}));
	assert.equal(interactive.observe({ type: "message_end", message: { role: "assistant", usage: { totalTokens: 32_993 } } }), undefined);
	assert.equal(interactive.observe({ type: "tool_execution_start", toolName: "read", args: { path: "project" } }), undefined, "a long input context must allow the requested tool to execute");
	assert.equal(interactiveRunBudget({}).maxToolCalls, 1000);
	assert.equal(interactiveRunBudget({ turnToolBudget: 0 }).maxToolCalls, 1000);
	assert.equal(interactiveRunBudget({ turnToolBudget: 12, turnTimeBudgetSecs: 60 }).maxToolCalls, 12);
	assert.equal(interactiveRunBudget({ turnTimeBudgetSecs: 60 }).maxDurationMs, 60_000);
	assert.equal(interactiveRunBudget({ turnTimeBudgetSecs: 0 }).maxDurationMs, INTERACTIVE_RUN_MS, "an unset interactive budget means the interactive ceiling, not the background default");
	assert.equal(interactiveRunBudget({ turnToolBudget: 10000, turnTimeBudgetSecs: 3600 }).maxToolCalls, 1000);
	assert.equal(interactiveRunBudget({ turnToolBudget: 100, turnTimeBudgetSecs: 3600 }).maxDurationMs, 3_600_000, "a configured interactive budget above the old 10 minute cap is honoured");
	assert.equal(interactiveRunBudget({ turnTimeBudgetSecs: 99_999_999 }).maxDurationMs, INTERACTIVE_RUN_MS, "and still stops at the interactive ceiling");
	assert.deepEqual(enforceHardRunLimits({ maxToolCalls: 5000, maxDurationMs: 3_600_000, maxTotalTokens: 120_000 }, 160), { maxToolCalls: 160, maxDurationMs: 600_000, maxTotalTokens: 30_000 });
	assert.deepEqual(enforceHardRunLimits({ maxToolCalls: undefined, maxDurationMs: undefined }, 15), { maxToolCalls: 15, maxDurationMs: 600_000 });
	assert.throws(() => createRunGovernance({ maxToolCalls: 0 }), /positive finite number/);
	const toolBudget = createRunGovernance({ maxToolCalls: 1, maxRepeatedToolCalls: 5 });
	assert.equal(toolBudget.observe({ type: "tool_execution_start", toolName: "read", args: { path: "a" } }), undefined);
	assert.match(toolBudget.observe({ type: "tool_execution_start", toolName: "read", args: { path: "b" } }), /1-tool-call budget/);
	assert.equal(toolBudget.usage().toolCalls, 2);

	const repeatGuard = createRunGovernance({ maxRepeatedToolCalls: 3 });
	for (let index = 0; index < 2; index += 1) assert.equal(failedCall(repeatGuard, { type: "tool_execution_start", toolName: "write", args: { path: "same" } }), undefined);
	assert.match(failedCall(repeatGuard, { type: "tool_execution_start", toolName: "write", args: { path: "same" } }), /same tool error 3 times/);

	const oscillationGuard = createRunGovernance({ maxRepeatedToolCalls: 4, maxOscillationCycles: 3 });
	for (const path of ["a", "b", "a", "b", "a"]) assert.equal(failedCall(oscillationGuard, { type: "tool_execution_start", toolName: "edit", args: { path } }), undefined);
	assert.match(failedCall(oscillationGuard, { type: "tool_execution_start", toolName: "edit", args: { path: "b" } }), /period-2 failed-tool oscillation for 3 cycles/);

	const reorderedArgsGuard = createRunGovernance({ maxRepeatedToolCalls: 3 });
	for (let index = 0; index < 2; index += 1) assert.equal(failedCall(reorderedArgsGuard, { type: "tool_execution_start", toolName: "read", args: { path: "same", mode: "text" } }), undefined);
	assert.match(failedCall(reorderedArgsGuard, { type: "tool_execution_start", toolName: "read", args: { mode: "text", path: "same" } }), /same tool error/);

	const tokenBudget = createRunGovernance({ maxTotalTokens: 100 });
	assert.equal(tokenBudget.observe({ type: "message_end", message: { role: "assistant", usage: { totalTokens: 70 } } }), undefined);
	assert.match(tokenBudget.observe({ type: "message_end", message: { role: "assistant", usage: { totalTokens: 40 } } }), /100-token budget/);
	assert.equal(tokenBudget.usage().totalTokens, 110);
});

/**
 * When a provider streams a tool call whose arguments never parse, Pi records
 * the call with `arguments: {}` and an `argumentsError`. Every retry then hashes
 * to the same signature, so the repeated-action guard used to blame the model
 * for "repeating the same tool call" when the model was in fact asking for
 * something different each time and the JSON kept arriving corrupted.
 */
test("governance blames corrupted tool-call arguments instead of a repeated action", async () => {
	const { createRunGovernance } = await import("../dist/agent/run-governance.js");
	const guard = createRunGovernance({ maxRepeatedToolCalls: 3 });

	const ids = ["call_a", "call_b", "call_c"];
	for (const [index, id] of ids.entries()) {
		// The assistant message carries the parse failure; the event carries `{}`.
		assert.equal(guard.observe({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id, name: "write", arguments: {}, argumentsError: "Expected property name or '}' in JSON at position 1" }],
				usage: { totalTokens: 10 },
			},
		}), undefined);
		const violation = guard.observe({ type: "tool_execution_start", toolCallId: id, toolName: "write", args: {} });
		if (index < ids.length - 1) assert.equal(violation, undefined, "two malformed calls must not stop the run");
		else assert.match(violation, /3 write tool calls whose arguments could not be parsed/);
	}

	// The old, misleading wording must not appear for this case.
	const second = createRunGovernance({ maxRepeatedToolCalls: 3 });
	for (const id of ["call_x", "call_y", "call_z"]) {
		second.observe({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "toolCall", id, name: "edit", arguments: {}, argumentsError: "bad json" }] },
		});
		const violation = second.observe({ type: "tool_execution_start", toolCallId: id, toolName: "edit", args: {} });
		if (violation) assert.doesNotMatch(violation, /same tool error/);
	}

	// A parseable repeat still trips the repeated-action guard.
	const genuine = createRunGovernance({ maxRepeatedToolCalls: 3 });
	genuine.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "ok_1", name: "read", arguments: { path: "a" } }] } });
	failedCall(genuine, { type: "tool_execution_start", toolCallId: "ok_1", toolName: "read", args: { path: "a" } });
	failedCall(genuine, { type: "tool_execution_start", toolCallId: "ok_2", toolName: "read", args: { path: "a" } });
	assert.match(
		failedCall(genuine, { type: "tool_execution_start", toolCallId: "ok_3", toolName: "read", args: { path: "a" } }),
		/same tool error 3 times/,
	);
});


test("successful polling and changed error results do not count as stuck calls", async () => {
 const { createRunGovernance } = await import("../dist/agent/run-governance.js");
 for (const isError of [false, true]) {
  const guard = createRunGovernance({ maxRepeatedToolCalls: 3 });
  for (let index = 0; index < 8; index++) {
   assert.equal(guard.observe({ type: "tool_execution_start", toolCallId: String(index), toolName: "read", args: { path: "status" } }), undefined);
   assert.equal(guard.observe({ type: "tool_execution_end", toolCallId: String(index), isError, result: { content: [{ type: "text", text: isError ? String(index) : "pending" }] } }), undefined);
  }
 }
 const guard = createRunGovernance({ maxRepeatedToolCalls: 3 });
 failedCall(guard, { type: "tool_execution_start", toolCallId: "a", toolName: "read", args: {} });
 guard.observe({ type: "tool_execution_start", toolCallId: "b", toolName: "read", args: {} });
 guard.observe({ type: "tool_execution_end", toolCallId: "b", isError: false, result: {} });
 assert.equal(failedCall(guard, { type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} }), undefined);
});

/**
 * A turn blocked on `ask_user` (or an approval card) was previously charged in full to
 * the run's wall clock: on 2026-12-02 a single unanswered question burned 528s of a
 * 600s budget and the daemon aborted the whole turn after the user finally answered.
 * Waiting on a human is not agent work, so it must not spend the budget.
 */
test("a run waiting on a human does not spend its wall-clock budget", async () => {
	const { createRunGovernance } = await import("../dist/agent/run-governance.js");
	const start = Date.now() - 60_000;
	const expired = createRunGovernance({ maxDurationMs: 30 }, start);
	assert.match(expired.observe({ type: "tool_execution_start", toolName: "read", args: {} }), /30ms time budget/);

	const blocked = createRunGovernance({ maxDurationMs: 30 }, start);
	blocked.beginBlock(start);
	assert.equal(blocked.observe({ type: "tool_execution_start", toolName: "read", args: {} }), undefined, "a blocked run never expires while the question is open");
	blocked.endBlock(Date.now());
	assert.equal(blocked.observe({ type: "tool_execution_start", toolName: "read", args: {} }), undefined, "the 60s spent waiting is not charged to the run");
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.match(blocked.observe({ type: "tool_execution_start", toolName: "read", args: {} }), /30ms time budget/, "the clock resumes where it stopped");

	const nested = createRunGovernance({ maxDurationMs: 30 }, start);
	nested.beginBlock(start);
	nested.beginBlock(start);
	nested.endBlock(Date.now());
	assert.equal(nested.observe({ type: "tool_execution_start", toolName: "read", args: {} }), undefined, "one of two nested waits ending does not resume the clock");
	nested.endBlock(Date.now());
	assert.equal(nested.observe({ type: "tool_execution_start", toolName: "read", args: {} }), undefined, "and the second one resumes it from zero");
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.match(nested.observe({ type: "tool_execution_start", toolName: "read", args: {} }), /30ms time budget/);
});

test("the budget clock pauses for a human wait and re-arms from the time actually used", async () => {
	const { createBudgetClock, createRunGovernance } = await import("../dist/agent/run-governance.js");
	const governance = createRunGovernance({ maxDurationMs: 60 });
	const expiries = [];
	const clock = createBudgetClock(governance, 60, () => expiries.push("expired"));
	try {
		clock.beginWait();
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.deepEqual(expiries, [], "the deadline must not fire while a human is deciding");
		clock.endWait();
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(expiries, ["expired"], "once the answer arrives the remaining budget still expires");
		assert.match(governance.violation, /60ms time budget/);
	} finally {
		clock.dispose();
	}
});
