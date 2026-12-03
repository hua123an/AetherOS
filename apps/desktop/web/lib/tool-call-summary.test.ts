import { describe, expect, it } from "vitest";
import { toolCallSummary, type ToolCallBlock } from "./helpers";

describe("streaming tool call summaries", () => {
	it.each(["bash", "read", "web_search", "browser", "calendar"])("renders %s before arguments arrive", (name) => {
		expect(() => toolCallSummary({ type: "toolCall", name } as ToolCallBlock)).not.toThrow();
	});
	it("replaces the empty summary as streamed arguments arrive", () => {
		expect(toolCallSummary({ type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } })).toBe("pwd");
	});
});
