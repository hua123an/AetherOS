import { describe, expect, it } from "vitest";
import type { ConversationSnapshot } from "../types";
import {
	appendStreamingMessageTextDelta,
	createEmptyConversationSnapshot,
	restoreStreamingMessage,
	shouldKeepLocalStreamingAssistant,
	updateStreamingMessageText,
} from "./streaming-snapshot";

const baseConversation = {
	instance: { id: "session-1" },
	state: { isStreaming: false },
	messages: [
		{ role: "user", content: "run the task" },
		{ role: "assistant", entryId: "journal-1", content: [{ type: "text", text: "previous answer" }] },
	],
} as unknown as ConversationSnapshot;

describe("restoreStreamingMessage", () => {
	it("restores in-flight text and reasoning after a journal resync", () => {
		const restored = restoreStreamingMessage(baseConversation, {
			running: true,
			turnKey: "turn-7",
			streamingText: "half answer",
			streamingReasoning: "current reasoning",
		});

		expect(restored.messages).toHaveLength(3);
		expect(restored.state.isStreaming).toBe(true);
		expect(restored.messages[2]).toMatchObject({
			role: "assistant",
			entryId: "aether-live:session-1:turn-7",
			content: [
				{ type: "thinking", thinking: "current reasoning" },
				{ type: "text", text: "half answer" },
			],
		});
	});

	it("replaces the same live turn instead of appending duplicates", () => {
		const first = restoreStreamingMessage(baseConversation, {
			running: true,
			turnKey: "turn-7",
			streamingText: "first chunk",
		});
		const second = restoreStreamingMessage(baseConversation, {
			running: true,
			turnKey: "turn-7",
			streamingText: "first chunk and more",
		}, first);

		expect(second.messages).toHaveLength(3);
		expect(second.messages[2].content).toEqual([{ type: "text", text: "first chunk and more" }]);
	});

	it("preserves journal entries received after an older conversation read began", () => {
		const newerCurrent = {
			...baseConversation,
			messages: [
				...baseConversation.messages,
				{ role: "assistant", entryId: "journal-new", content: [{ type: "text", text: "newly received" }] },
				{ role: "assistant", entryId: "aether-live:session-1:old-turn", content: [{ type: "text", text: "stale partial" }] },
			],
		} as ConversationSnapshot;
		const recovered = restoreStreamingMessage({
			...baseConversation,
			messages: [
				...baseConversation.messages,
				{ role: "assistant", entryId: "journal-later", content: [{ type: "text", text: "journal tail" }] },
			],
		} as ConversationSnapshot, {
			running: true,
			turnKey: "current-turn",
			streamingText: "authoritative live text",
		}, newerCurrent);

		expect(recovered.messages.map((message) => message.entryId)).toEqual([
			undefined,
			"journal-1",
			"journal-new",
			"journal-later",
			"aether-live:session-1:current-turn",
		]);
	});

	it("does not add volatile output for an idle turn", () => {
		expect(restoreStreamingMessage(baseConversation, { running: false, streamingText: "stale" })).toBe(baseConversation);
	});

	it("restores running state before the model has emitted text", () => {
		const restored = restoreStreamingMessage({
			...baseConversation,
			messages: [
				...baseConversation.messages,
				{ role: "assistant", entryId: "aether-live:session-1:old-turn", content: [{ type: "text", text: "stale" }] },
			],
		} as ConversationSnapshot, { running: true, turnKey: "current-turn" });

		expect(restored.state.isStreaming).toBe(true);
		expect(restored.messages.map((message) => message.entryId)).toEqual([undefined, "journal-1"]);
	});

	it("drops superseded assistant entries from current when authoritative snapshot has replaced: true", () => {
		const staleCurrent = {
			...baseConversation,
			messages: [
				{ role: "user", entryId: "u1", content: "run the task" },
				{ role: "assistant", entryId: "journal-superseded", content: [{ type: "text", text: "old answer" }] },
			],
		} as ConversationSnapshot;
		const authoritativeReplaced = {
			...baseConversation,
			replaced: true,
			messages: [
				{ role: "user", entryId: "u1", content: "run the task" },
			],
		} as ConversationSnapshot;
		const restored = restoreStreamingMessage(authoritativeReplaced, {
			running: true,
			turnKey: "retry-turn",
			streamingText: "regenerated answer",
		}, staleCurrent);

		expect(restored.messages.map((message) => message.entryId)).toEqual([
			"u1",
			"aether-live:session-1:retry-turn",
		]);
	});
});

describe("updateStreamingMessageText", () => {
	it("keeps a new turn's deltas out of the previous assistant answer", () => {
		const previousAnswer = baseConversation.messages[1];
		const updated = updateStreamingMessageText(baseConversation, "session-1", "turn-8", "new answer");

		expect(updated?.messages).toHaveLength(3);
		expect(updated?.messages[1]).toBe(previousAnswer);
		expect(updated?.messages[2]).toMatchObject({
			role: "assistant",
			entryId: "aether-live:session-1:turn-8",
			content: [{ type: "text", text: "new answer" }],
		});
	});

	it("updates the same live entry and removes stale live entries for earlier turns", () => {
		const first = updateStreamingMessageText(baseConversation, "session-1", "turn-8", "first");
		const second = updateStreamingMessageText(first, "session-1", "turn-8", "first plus more");
		const nextTurn = updateStreamingMessageText(second, "session-1", "turn-9", "next turn");

		expect(second?.messages).toHaveLength(3);
		expect(second?.messages[2].content).toEqual([{ type: "text", text: "first plus more" }]);
		expect(nextTurn?.messages).toHaveLength(3);
		expect(nextTurn?.messages[2].entryId).toBe("aether-live:session-1:turn-9");
	});

	it("continues from restored partial text after an event stream resync", () => {
		const restored = restoreStreamingMessage(baseConversation, {
			running: true,
			turnKey: "turn-8",
			streamingText: "prefix from daemon",
		});
		const continued = appendStreamingMessageTextDelta(
			restored,
			"session-1",
			"turn-8",
			"next chunk only",
			" next chunk only",
		);

		expect(continued?.messages[2].content).toEqual([
			{ type: "text", text: "prefix from daemon next chunk only" },
		]);
	});
});

describe("createEmptyConversationSnapshot & shouldKeepLocalStreamingAssistant", () => {
	it("accepts first-turn text deltas immediately on a freshly created conversation", () => {
		const seeded = createEmptyConversationSnapshot(
			{
				id: "session-new",
				status: "online",
				mode: "code",
				cwd: "/repo",
				sessionId: "session-new",
			},
			{ isStreaming: true },
		);

		const streamed = appendStreamingMessageTextDelta(seeded, "session-new", "turn-1", "Hello", "Hello");
		expect(streamed?.state.isStreaming).toBe(true);
		expect(streamed?.messages).toHaveLength(1);
		expect(streamed?.messages[0]).toMatchObject({
			role: "assistant",
			entryId: "aether-live:session-new:turn-1",
			content: [{ type: "text", text: "Hello" }],
		});
	});

	it("preserves in-flight toolCall blocks when a lagging poll has not persisted them yet", () => {
		const localAssistant = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls -la" } }],
		};
		const laggingPollAssistant = {
			role: "assistant",
			content: [],
		};

		expect(shouldKeepLocalStreamingAssistant(localAssistant, laggingPollAssistant)).toBe(true);
		expect(shouldKeepLocalStreamingAssistant(laggingPollAssistant, localAssistant)).toBe(false);
	});
});
