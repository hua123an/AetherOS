import { describe, expect, it } from "vitest";
import { stableMessageKey } from "./thread-timeline";
import type { ConversationMessage } from "../types";

function message(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
	return { role: "assistant", content: [], ...overrides };
}

describe("stableMessageKey", () => {
	it("uses the journal entry id so a message keeps its identity", () => {
		expect(stableMessageKey(message({ entryId: "e1", timestamp: 1000 }), 3)).toBe("message:e1");
	});

	it("does not change when the array index shifts", () => {
		// The real failure: `collapseDuplicateUserTurns` removes an entry once
		// the server message lands, so every later index moves by one. A key
		// built from the index would change for every following message and
		// remount the whole list.
		const entry = message({ entryId: "e7", timestamp: 2000 });
		expect(stableMessageKey(entry, 4)).toBe(stableMessageKey(entry, 5));
	});

	it("keeps a timestamped message index-free", () => {
		const key = stableMessageKey(message({ timestamp: 1234 }), 9);
		expect(key).toBe("message:ts:1234:assistant");
		expect(key).not.toContain(":9");
	});

	it("distinguishes roles that share a timestamp", () => {
		const stamp = 5000;
		expect(stableMessageKey(message({ role: "user", timestamp: stamp }), 0)).not.toBe(
			stableMessageKey(message({ role: "assistant", timestamp: stamp }), 1),
		);
	});

	it("uses the tool call id when there is no timestamp", () => {
		expect(stableMessageKey(message({ role: "toolResult", toolCallId: "t9" }), 2)).toBe(
			"message:tool:t9",
		);
	});

	it("falls back to role plus index only when nothing else identifies the message", () => {
		expect(stableMessageKey(message({ role: "user" }), 2)).toBe("message:role:user:2");
	});
});
