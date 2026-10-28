import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../types";
import { collapseDuplicateUserTurns, withOptimisticMessage } from "./feed-dedupe";

const user = (text: string): ConversationMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string): ConversationMessage => ({ role: "assistant", content: text, timestamp: 2 });

describe("optimistic message", () => {
	it("is shown while the journal does not have it yet", () => {
		const stored = [user("上一句"), assistant("好的")];
		expect(withOptimisticMessage(stored, user("新的一句"))).toHaveLength(3);
	});

	it("disappears once the journal contains the same user text", () => {
		const stored = [user("上一句"), assistant("好的"), user("新的一句")];
		expect(withOptimisticMessage(stored, user("新的一句"))).toHaveLength(3);
	});

	it("never dedupes against a different user message", () => {
		const stored = [user("完全不同的一句")];
		expect(withOptimisticMessage(stored, user("新的一句"))).toHaveLength(2);
	});
});

describe("duplicate user turns", () => {
	it("collapses two identical consecutive user messages", () => {
		const messages = [user("重复消息"), user("重复消息"), assistant("收到")];
		expect(collapseDuplicateUserTurns(messages)).toHaveLength(2);
	});

	it("keeps intentional repeats separated by an assistant turn", () => {
		const messages = [user("再来一次"), assistant("好的"), user("再来一次")];
		expect(collapseDuplicateUserTurns(messages)).toHaveLength(3);
	});

	it("leaves unrelated messages untouched", () => {
		const messages = [user("a"), assistant("b"), user("c")];
		expect(collapseDuplicateUserTurns(messages)).toEqual(messages);
	});
});

describe("attachment-only optimistic messages", () => {
	const imageOnly: ConversationMessage = {
		role: "user",
		content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }],
		timestamp: 3,
	} as unknown as ConversationMessage;

	it("is shown immediately even though it has no text", () => {
		const stored = [user("上一句"), assistant("好的")];
		expect(withOptimisticMessage(stored, imageOnly)).toHaveLength(3);
	});

	it("gives way to the stored copy once the journal has the attachment turn", () => {
		const stored = [user("上一句"), assistant("好的"), { ...imageOnly, timestamp: 4 }];
		expect(withOptimisticMessage(stored, imageOnly)).toHaveLength(3);
	});

	it("is never collapsed away by the duplicate-turn guard", () => {
		expect(collapseDuplicateUserTurns([imageOnly, { ...imageOnly }])).toHaveLength(2);
	});
});
