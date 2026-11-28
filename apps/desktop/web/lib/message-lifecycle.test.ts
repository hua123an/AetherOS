import { describe, expect, it } from "vitest";
import type { ConversationMessage, ConversationSnapshot } from "../types";
import { mergeConversationMessage } from "./helpers";
import { mergeIncrementalConversationMessages } from "./conversation-poll-state";
import { appendStreamingMessageTextDelta } from "./streaming-snapshot";
import { withOptimisticMessage } from "./feed-dedupe";

describe("event and journal message reconciliation", () => {
	it("merges a prompt event and journal snapshot using their shared entry ID", () => {
		const stored = { role: "user", entryId: "submitted-prompt", timestamp: 100, content: "hello" };
		const event = { ...stored, timestamp: 150 };
		expect(mergeConversationMessage([stored], event)).toHaveLength(1);
		expect(mergeIncrementalConversationMessages([event], [stored], false)).toEqual([stored]);
	});
	it("shows one user submission and one assistant response across events and polling", () => {
		const user: ConversationMessage = { role: "user", timestamp: 100, content: "hello" };
		const savedUser = { ...user, entryId: "user-1", content: [{ type: "text", text: "hello" }] };
		let messages = mergeIncrementalConversationMessages([user], [savedUser], true);
		expect(messages).toEqual([savedUser]);
		messages = mergeConversationMessage(messages, user, true);
		expect(messages).toHaveLength(1);
		expect(messages[0].entryId).toBe("user-1");

		const start: ConversationMessage = { role: "assistant", timestamp: 200, content: [] };
		messages = mergeConversationMessage(messages, start);
		const current = { instance: { id: "s1" }, messages } as ConversationSnapshot;
		const streaming = appendStreamingMessageTextDelta(current, "s1", "t1", "answer", "answer")!;
		expect(streaming.messages).toHaveLength(2);
		const final: ConversationMessage = { ...start, content: [{ type: "text", text: "answer" }] };
		messages = mergeConversationMessage(streaming.messages, final, true);
		expect(messages).toHaveLength(2);
		expect(messages.some((message) => message.entryId?.startsWith("aether-live:"))).toBe(false);
		const savedFinal = { ...final, entryId: "assistant-1" };
		messages = mergeIncrementalConversationMessages(messages, [savedUser, savedFinal], false);
		expect(messages).toEqual([savedUser, savedFinal]);
		// Repeated terminal events and repeated snapshots remain idempotent.
		messages = mergeConversationMessage(messages, final, true);
		expect(mergeIncrementalConversationMessages(messages, [savedFinal], false)).toEqual([savedUser, savedFinal]);
	});

	it("preserves intentional repeated text in different turns", () => {
		const first = { role: "user", timestamp: 100, entryId: "first", content: "again" };
		const second = { role: "user", timestamp: 200, content: "again" };
		expect(mergeIncrementalConversationMessages([first, second], [{ ...second, entryId: "second" }], false)).toHaveLength(2);
	});

	it("removes a live card when the journal wins the race with the final event", () => {
		const saved = { role: "assistant", entryId: "saved", timestamp: 200, content: "answer" };
		const live = { role: "assistant", entryId: "aether-live:s1:t1", timestamp: 201, content: "answer" };
		const final = { role: "assistant", timestamp: 200, content: "answer" };
		expect(mergeConversationMessage([saved, live], final, true)).toEqual([saved]);
	});

	it("reconciles an optimistic prompt with context-enriched storage without hiding an older repeat", () => {
		const optimistic = { role: "user", timestamp: 200, content: "hello" };
		const old = { role: "user", timestamp: 100, content: "hello" };
		expect(withOptimisticMessage([old], optimistic)).toHaveLength(2);
		const saved = { role: "user", timestamp: 210, content: "hello\n<aether-vision-context>internal context</aether-vision-context>" };
		expect(withOptimisticMessage([old, saved], optimistic)).toEqual([old, saved]);
	});
});
