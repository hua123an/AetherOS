import type { ConversationMessage } from "../types";

export const LIVE_STREAM_ENTRY_PREFIX = "aether-live:";

/** Match a submitted user turn while ignoring messages already present in the cached timeline. */
export function hasNewMatchingUserMessage(
	messages: ConversationMessage[],
	submittedContent: unknown,
	knownEntryIds: ReadonlySet<string>,
	matchesContent: (left: unknown, right: unknown) => boolean,
	knownMessages: ConversationMessage[] = [],
	submittedAt?: number,
): boolean {
	const knownMatchingCount = knownMessages.filter((message) =>
		message.role === "user" && matchesContent(message.content, submittedContent),
	).length;
	const incomingMatchingMessages = messages.filter((message) =>
		message.role === "user" && matchesContent(message.content, submittedContent),
	);
	return incomingMatchingMessages.some((message) => {
		if (message.entryId && knownEntryIds.has(message.entryId)) return false;
		const legacyMatch = knownMessages.some((known) =>
			known.role === "user" &&
			matchesContent(known.content, submittedContent) &&
			known.timestamp !== undefined && known.timestamp === message.timestamp,
		);
		if (legacyMatch) return false;
		if (submittedAt !== undefined && message.timestamp !== undefined) {
			// Journal timestamps use the same host clock and are written after the
			// client creates this submission, so older repeats cannot qualify.
			return message.timestamp >= submittedAt;
		}
		return incomingMatchingMessages.length > knownMatchingCount;
	});
}

/** The daemon owns running state; local optimism only covers an unaccepted send. */
export function shouldShowConversationStreaming(input: {
	serverStreaming: boolean;
	serverStopped: boolean;
	locallyStreaming: boolean;
	awaitingSubmission: boolean;
	settledSinceLastStart?: boolean;
}): boolean {
	if (input.serverStopped || input.settledSinceLastStart) return false;
	return input.serverStreaming || (input.locallyStreaming && input.awaitingSubmission);
}

/**
 * Drop the trailing assistant/toolResult suffix (and any live stream placeholder)
 * after the last user message so an AI retry immediately clears the superseded
 * reply without duplicating the user turn.
 */
export function trimMessagesAfterLastUser(messages: ConversationMessage[]): ConversationMessage[] {
	let lastUserIndex = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]?.role === "user") {
			lastUserIndex = index;
			break;
		}
	}
	if (lastUserIndex === -1) {
		return messages.filter((message) => !message.entryId?.startsWith(LIVE_STREAM_ENTRY_PREFIX));
	}
	return messages
		.slice(0, lastUserIndex + 1)
		.filter((message) => !message.entryId?.startsWith(LIVE_STREAM_ENTRY_PREFIX));
}

/**
 * Reconcile a `turn_retrying` live event from the daemon by dropping the
 * superseded assistant/toolResult entries and any stale live placeholder.
 */
export function applyTurnRetryingEvent(
	messages: ConversationMessage[],
	input: { userEntryId?: string; removedEntryIds?: string[] },
): ConversationMessage[] {
	const withoutLive = messages.filter((message) => !message.entryId?.startsWith(LIVE_STREAM_ENTRY_PREFIX));
	if (input.userEntryId) {
		const userIndex = withoutLive.findIndex((message) => message.entryId === input.userEntryId);
		if (userIndex >= 0) {
			return withoutLive.slice(0, userIndex + 1);
		}
	}
	if (input.removedEntryIds && input.removedEntryIds.length > 0) {
		const removed = new Set(input.removedEntryIds);
		return withoutLive.filter((message) => !message.entryId || !removed.has(message.entryId));
	}
	return trimMessagesAfterLastUser(withoutLive);
}

/**
 * Replace the local timeline with an authoritative active-branch snapshot
 * (used when the daemon signals `replaced: true` after a branch rollback/retry).
 * Only retains the current turn's synthetic `aether-live:` card while streaming.
 */
export function replaceConversationMessages(
	current: ConversationMessage[],
	incoming: ConversationMessage[],
	serverStreaming: boolean,
): ConversationMessage[] {
	if (!serverStreaming) return [...incoming];
	const liveMessages = current.filter((message) => message.entryId?.startsWith(LIVE_STREAM_ENTRY_PREFIX));
	return liveMessages.length > 0 ? [...incoming, ...liveMessages] : [...incoming];
}

/** Merge a cursor reply and discard synthetic live text once the turn is idle. */
export function mergeIncrementalConversationMessages(
	current: ConversationMessage[],
	incoming: ConversationMessage[],
	serverStreaming: boolean,
): ConversationMessage[] {
	return mergeConversationResyncMessages(current, incoming, serverStreaming);
}

/**
 * A requested journal cursor can fall outside the daemon's bounded file tail.
 * In that case the daemon returns a full tail snapshot; reconcile its entries
 * into the already loaded timeline instead of throwing away older visible history.
 */
export function mergeConversationResyncMessages(
	current: ConversationMessage[],
	incoming: ConversationMessage[],
	serverStreaming: boolean,
): ConversationMessage[] {
	const liveMessages = serverStreaming
		? current.filter((message) => message.entryId?.startsWith(LIVE_STREAM_ENTRY_PREFIX))
		: [];
	const result = current.filter((message) => !message.entryId?.startsWith(LIVE_STREAM_ENTRY_PREFIX));
	const positions = new Map<string, number>();
	const unkeyedPositions = new Map<string, number[]>();
	result.forEach((message, index) => {
		if (message.entryId) positions.set(message.entryId, index);
		else {
			const key = unkeyedMessageKey(message);
			const matching = unkeyedPositions.get(key) ?? [];
			matching.push(index);
			unkeyedPositions.set(key, matching);
		}
	});
	for (const message of incoming) {
		const entryId = message.entryId;
		if (!entryId) {
			const key = unkeyedMessageKey(message);
			if (unkeyedPositions.get(key)?.shift() !== undefined) continue;
			result.push(message);
			continue;
		}
		const existingIndex = positions.get(entryId);
		if (existingIndex !== undefined) {
			result[existingIndex] = message;
		} else {
			// Cached rows from older clients lack entry IDs. Match their stable
			// fields and upgrade them in place to avoid duplicating recovered history.
			const legacyIndex = unkeyedPositions.get(unkeyedMessageKey(message))?.shift();
			if (legacyIndex !== undefined) {
				result[legacyIndex] = message;
				positions.set(entryId, legacyIndex);
			} else {
				positions.set(entryId, result.length);
				result.push(message);
			}
		}
	}
	return [...result, ...liveMessages];
}

/** Stable fallback for legacy messages that predate journal entry IDs. */
function unkeyedMessageKey(message: ConversationMessage): string {
	// RPC events have no journal ID and may use different content wrappers.
	// The journal retains their role and timestamp, so upgrade that row in place.
	if (message.timestamp !== undefined) return JSON.stringify([message.role, message.timestamp]);
	return JSON.stringify([message.role, message.timestamp ?? null, message.content, message.toolCalls]);
}

/** A terminal snapshot must not leave journaled tool calls looking active. */
export function settleInterruptedToolCalls(messages: ConversationMessage[]): ConversationMessage[] {
	return messages.map((message) => {
		if (!message.toolCalls?.some((toolCall) => toolCall.status === "running")) return message;
		return {
			...message,
			toolCalls: message.toolCalls.map((toolCall) =>
				toolCall.status === "running"
					? { ...toolCall, status: "error", result: "Stream closed abruptly before tool finished." }
					: toolCall,
			),
		};
	});
}

/** The idle-poll render shortcut must notice tool status/result transitions. */
export function hasToolCallStateChanged(
	current: ConversationMessage[],
	incoming: ConversationMessage[],
): boolean {
	if (current.length !== incoming.length) return true;
	return current.some((message, index) => {
		const before = message.toolCalls ?? [];
		const after = incoming[index]?.toolCalls ?? [];
		return before.length !== after.length || before.some((toolCall, toolIndex) => {
			const next = after[toolIndex];
			return !next || toolCall.id !== next.id || toolCall.name !== next.name ||
				toolCall.status !== next.status || toolCall.result !== next.result;
		});
	});
}
