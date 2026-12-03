import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../types";
import { applyTurnRetryingEvent, hasNewMatchingUserMessage, hasToolCallStateChanged, mergeConversationResyncMessages, mergeIncrementalConversationMessages, replaceConversationMessages, settleInterruptedToolCalls, shouldShowConversationStreaming, trimMessagesAfterLastUser } from "./conversation-poll-state";

const message = (entryId: string, content: string): ConversationMessage => ({
	role: "assistant",
	entryId,
	content: [{ type: "text", text: content }],
} as ConversationMessage);

describe("conversation polling state", () => {
	it("recognizes an accepted message in a resync tail without matching an old duplicate", () => {
		const messages = [
			{ role: "user", entryId: "old-user", content: "same prompt" },
			{ role: "user", entryId: "new-user", content: "same prompt" },
		] as ConversationMessage[];
		const matches = (left: unknown, right: unknown) => left === right;

		expect(hasNewMatchingUserMessage(messages.slice(0, 1), "same prompt", new Set(["old-user"]), matches)).toBe(false);
		expect(hasNewMatchingUserMessage(messages, "same prompt", new Set(["old-user"]), matches)).toBe(true);
	});

	it("does not mistake a keyed legacy repeat for a newly accepted submission", () => {
		const legacy = { role: "user", timestamp: 100, content: "same prompt" } as ConversationMessage;
		const oldSnapshot = [{ ...legacy, entryId: "old-key" } as ConversationMessage];
		const newSnapshot = [
			...oldSnapshot,
			{ role: "user", entryId: "new-key", timestamp: 200, content: "same prompt" } as ConversationMessage,
		];
		const matches = (left: unknown, right: unknown) => left === right;

		expect(hasNewMatchingUserMessage(oldSnapshot, "same prompt", new Set(), matches, [legacy], 190)).toBe(false);
		expect(hasNewMatchingUserMessage(newSnapshot, "same prompt", new Set(), matches, [legacy], 190)).toBe(true);
		expect(hasNewMatchingUserMessage(
			[{ role: "user", entryId: "recent-old", timestamp: 189, content: "same prompt" } as ConversationMessage],
			"same prompt",
			new Set(),
			matches,
			[],
			190,
		)).toBe(false);
	});

	it("trusts daemon idle state once a send was accepted", () => {
		expect(shouldShowConversationStreaming({
			serverStreaming: false,
			serverStopped: false,
			locallyStreaming: true,
			awaitingSubmission: false,
		})).toBe(false);
	});

	it("keeps an unaccepted optimistic submission active until daemon state catches up", () => {
		expect(shouldShowConversationStreaming({
			serverStreaming: false,
			serverStopped: false,
			locallyStreaming: true,
			awaitingSubmission: true,
		})).toBe(true);
	});

	it("always clears streaming state for a stopped session", () => {
		expect(shouldShowConversationStreaming({
			serverStreaming: true,
			serverStopped: true,
			locallyStreaming: true,
			awaitingSubmission: true,
		})).toBe(false);
	});

	it("does not resurrect a turn from a stale streaming snapshot after settlement", () => {
		expect(shouldShowConversationStreaming({
			serverStreaming: true,
			serverStopped: false,
			locallyStreaming: true,
			awaitingSubmission: true,
			settledSinceLastStart: true,
		})).toBe(false);
	});

	it("removes transient live output when an incremental snapshot says idle", () => {
		const merged = mergeIncrementalConversationMessages(
			[message("journal-1", "complete"), message("aether-live:s1:t1", "partial")],
			[message("journal-1", "complete")],
			false,
		);

		expect(merged).toEqual([message("journal-1", "complete")]);
	});

	it("retains live output during streaming and avoids duplicate journal entries", () => {
		const live = message("aether-live:s1:t1", "partial");
		const merged = mergeIncrementalConversationMessages(
			[message("journal-1", "existing"), live],
			[message("journal-1", "duplicate"), message("journal-2", "new")],
			true,
		);

		expect(merged).toEqual([
			message("journal-1", "duplicate"),
			message("journal-2", "new"),
			live,
		]);
	});

	it("preserves older transcript entries when a cursor resync returns only the file tail", () => {
		const older = message("journal-old", "older history");
		const overlap = message("journal-shared", "old version");
		const updatedOverlap = message("journal-shared", "authoritative version");
		const newest = message("journal-new", "new tail entry");

		expect(mergeConversationResyncMessages(
			[older, overlap],
			[updatedOverlap, newest],
			false,
		)).toEqual([older, updatedOverlap, newest]);
	});

	it("upgrades cached legacy messages in place when resync adds entry IDs", () => {
		const legacy = { role: "user", timestamp: 10, content: "same prompt" } as ConversationMessage;
		const keyed = { ...legacy, entryId: "journal-1" } as ConversationMessage;
		expect(mergeConversationResyncMessages([legacy], [keyed], false)).toEqual([keyed]);
	});

	it("deduplicates legacy messages without IDs while preserving repeated identical turns", () => {
		const same = { role: "user", content: "same prompt" } as ConversationMessage;
		const merged = mergeConversationResyncMessages(
			[same],
			[same, same],
			false,
		);
		expect(merged).toEqual([same, same]);
	});

	it("keeps a later intentional repeat when a legacy message has a new timestamp", () => {
		const previous = { role: "user", timestamp: 10, content: "same prompt" } as ConversationMessage;
		const resent = { role: "user", timestamp: 20, content: "same prompt" } as ConversationMessage;
		expect(mergeConversationResyncMessages([previous], [resent], false)).toEqual([previous, resent]);
	});

	it("keeps restored live output after newly recovered journal entries", () => {
		const live = message("aether-live:s1:t1", "current response");
		const merged = mergeConversationResyncMessages(
			[message("journal-old", "earlier"), live],
			[message("journal-tool", "tool result"), message("journal-assistant", "saved step")],
			true,
		);

		expect(merged).toEqual([
			message("journal-old", "earlier"),
			message("journal-tool", "tool result"),
			message("journal-assistant", "saved step"),
			live,
		]);
	});

	it("marks interrupted tool calls as failed in terminal snapshots", () => {
		const settled = settleInterruptedToolCalls([{
			role: "assistant",
			content: "",
			toolCalls: [
				{ id: "call-1", name: "bash", status: "running" },
				{ id: "call-2", name: "read", status: "completed", result: "ok" },
			],
		}]);

		expect(settled[0].toolCalls).toEqual([
			{ id: "call-1", name: "bash", status: "error", result: "Stream closed abruptly before tool finished." },
			{ id: "call-2", name: "read", status: "completed", result: "ok" },
		]);
	});

	it("does not treat a tool state transition as an unchanged idle conversation", () => {
		const running = [{
			role: "assistant",
			content: "",
			timestamp: 10,
			toolCalls: [{ id: "call-1", name: "bash", status: "running" }],
		} as ConversationMessage];
		const failed = settleInterruptedToolCalls(running);

		expect(hasToolCallStateChanged(running, failed)).toBe(true);
		expect(hasToolCallStateChanged(failed, failed)).toBe(false);
	});

	it("trims trailing assistant and toolResult messages after the last user turn on retry", () => {
		const u1: ConversationMessage = { role: "user", entryId: "u1", content: "first" };
		const a1: ConversationMessage = { role: "assistant", entryId: "a1", content: "reply 1" };
		const u2: ConversationMessage = { role: "user", entryId: "u2", content: [{ type: "image", data: "AA", mimeType: "image/png" }] };
		const a2Tool: ConversationMessage = { role: "assistant", entryId: "a2", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }] };
		const tr: ConversationMessage = { role: "toolResult", entryId: "tr1", toolCallId: "tc1", content: "file" };
		const a3: ConversationMessage = { role: "assistant", entryId: "a3", content: "bad answer", errorMessage: "rate limit" };
		const live: ConversationMessage = { role: "assistant", entryId: "aether-live:s1:t1", content: "partial" };

		expect(trimMessagesAfterLastUser([u1, a1, u2, a2Tool, tr, a3, live])).toEqual([u1, a1, u2]);
	});

	it("reconciles turn_retrying by userEntryId or removedEntryIds and strips live placeholders", () => {
		const u1: ConversationMessage = { role: "user", entryId: "u1", content: "question" };
		const a1: ConversationMessage = { role: "assistant", entryId: "a1", content: "old answer" };
		const live: ConversationMessage = { role: "assistant", entryId: "aether-live:s1:t1", content: "stale" };

		expect(applyTurnRetryingEvent([u1, a1, live], { userEntryId: "u1", removedEntryIds: ["a1"] })).toEqual([u1]);
		expect(applyTurnRetryingEvent([u1, a1, live], { removedEntryIds: ["a1"] })).toEqual([u1]);
	});

	it("authoritatively replaces superseded assistant entries when replaced: true", () => {
		const u1: ConversationMessage = { role: "user", entryId: "u1", content: "question" };
		const oldAssistant = message("a-old", "superseded reply");
		const newAssistant = message("a-new", "fresh reply");
		const live = message("aether-live:s1:t2", "streaming fresh");

		// When idle, stale assistant entries are completely replaced (not append-merged).
		expect(replaceConversationMessages([u1, oldAssistant, live], [u1, newAssistant], false)).toEqual([u1, newAssistant]);
		// While streaming, keeps only the active live placeholder on top of the authoritative branch.
		expect(replaceConversationMessages([u1, oldAssistant, live], [u1], true)).toEqual([u1, live]);
	});
});
