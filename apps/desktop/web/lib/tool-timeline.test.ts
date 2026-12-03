import { describe, expect, it } from "vitest";
import { markToolEnded, pruneSettledTools, SETTLED_TOOL_TTL_MS, visibleTools } from "./tool-timeline";
import type { RunningTool } from "../types";

function tool(overrides: Partial<RunningTool> = {}): RunningTool {
	return {
		toolCallId: "t1",
		toolName: "bash",
		status: "running",
		startedAt: 1000,
		updatedAt: 1000,
		...overrides,
	};
}

describe("markToolEnded", () => {
	it("moves the tool to settled instead of dropping it", () => {
		// The gap: `tool_execution_end` arrives, then the `toolResult` message
		// arrives a moment later. Removing the tool on the first event emptied
		// that space and collapsed the thread.
		const state = markToolEnded([tool()], "t1", 5000);
		expect(state.running).toHaveLength(0);
		expect(state.settled).toHaveLength(1);
		expect(state.settled[0].status).toBe("completed");
		expect(state.settled[0].settledAt).toBe(5000);
	});

	it("keeps the tool's identity so the card is not rebuilt", () => {
		const state = markToolEnded([tool()], "t1", 5000);
		expect(state.settled[0].toolCallId).toBe("t1");
		expect(state.settled[0].startedAt).toBe(1000);
	});

	it("ignores an end for a tool that is not running", () => {
		const state = markToolEnded([], "missing", 5000);
		expect(state.running).toHaveLength(0);
		expect(state.settled).toHaveLength(0);
	});

	it("keeps other running tools untouched", () => {
		const state = markToolEnded([tool({ toolCallId: "t1" }), tool({ toolCallId: "t2" })], "t1", 5000);
		expect(state.running.map((entry) => entry.toolCallId)).toEqual(["t2"]);
	});
});

describe("pruneSettledTools", () => {
	it("keeps a settled tool inside its grace period", () => {
		const state = markToolEnded([tool()], "t1", 5000);
		const kept = pruneSettledTools(state.settled, 5000 + SETTLED_TOOL_TTL_MS - 100);
		expect(kept).toHaveLength(1);
	});

	it("drops a settled tool after its grace period", () => {
		const state = markToolEnded([tool()], "t1", 5000);
		const kept = pruneSettledTools(state.settled, 5000 + SETTLED_TOOL_TTL_MS + 100);
		expect(kept).toHaveLength(0);
	});

	it("drops a settled tool early once its result message landed", () => {
		const state = markToolEnded([tool()], "t1", 5000);
		const kept = pruneSettledTools(state.settled, 5000 + 10, new Set(["t1"]));
		expect(kept).toHaveLength(0);
	});
});

describe("visibleTools", () => {
	it("shows running tools before settled ones", () => {
		const state = markToolEnded([tool({ toolCallId: "t1" }), tool({ toolCallId: "t2" })], "t1", 5000);
		expect(visibleTools(state).map((entry) => entry.toolCallId)).toEqual(["t2", "t1"]);
	});
});
