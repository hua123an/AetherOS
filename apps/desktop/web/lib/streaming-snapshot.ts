import type { ConversationWatchSnapshot } from "../api";
import type { AgentInstance, ConversationMessage, ConversationSnapshot } from "../types";
import { LIVE_STREAM_ENTRY_PREFIX, mergeConversationResyncMessages } from "./conversation-poll-state";
import { contentText, messageReasoning, toolCalls } from "./helpers";

/**
 * Seed a freshly created conversation immediately so live stream events
 * (`text_delta`, `thinking_delta`, `toolcall_*`, `message_start`) that arrive
 * before the first `getConversation` poll returns are never dropped.
 */
export function createEmptyConversationSnapshot(
	instance: AgentInstance,
	options?: { isStreaming?: boolean },
): ConversationSnapshot {
	return {
		instance: {
			...instance,
			status: instance.status === "stopped" ? "online" : (instance.status ?? "online"),
		},
		state: {
			thinkingLevel: "off",
			isStreaming: Boolean(options?.isStreaming),
			isCompacting: false,
			sessionId: instance.sessionId ?? instance.id,
			sessionName: instance.label,
			messageCount: 0,
			pendingMessageCount: 0,
		},
		messages: [],
	};
}

/**
 * Keep a volatile in-flight assistant message when it is ahead of a lagging
 * journal poll in streamed text, reasoning, or tool calls.
 */
export function shouldKeepLocalStreamingAssistant(
	current: ConversationMessage | undefined,
	incoming: ConversationMessage | undefined,
): boolean {
	if (current?.role !== "assistant" || incoming?.role !== "assistant") return false;
	if (contentText(current.content).length > contentText(incoming.content).length) return true;
	if (messageReasoning(current).length > messageReasoning(incoming).length) return true;
	if (toolCalls(current).length > toolCalls(incoming).length) return true;
	return false;
}

/** Rebuild volatile assistant output that has not reached the journal yet. */
export function restoreStreamingMessage(
	authoritative: ConversationSnapshot,
	watch: ConversationWatchSnapshot,
	current?: ConversationSnapshot,
): ConversationSnapshot {
	const text = watch.streamingText ?? "";
	const reasoning = watch.streamingReasoning ?? "";
	const currentForSession = current?.instance.id === authoritative.instance.id ? current : undefined;
	const messages = currentForSession && !authoritative.replaced
		? mergeConversationResyncMessages(currentForSession.messages, authoritative.messages, Boolean(watch.running))
		: authoritative.messages;
	if (!watch.running) {
		return messages === authoritative.messages ? authoritative : { ...authoritative, messages };
	}

	const turn = watch.turnKey ?? watch.turnId ?? "active";
	const entryId = `${LIVE_STREAM_ENTRY_PREFIX}${authoritative.instance.id}:${turn}`;
	if (!text && !reasoning) {
		const reconciledMessages = messages.filter(
			(message) => !message.entryId?.startsWith(`${LIVE_STREAM_ENTRY_PREFIX}${authoritative.instance.id}:`) || message.entryId === entryId,
		);
		return {
			...authoritative,
			state: { ...authoritative.state, isStreaming: true },
			messages: reconciledMessages,
		};
	}
	const previousLiveIndex = current?.messages.findIndex((message) => message.entryId === entryId) ?? -1;
	const previousMessage = previousLiveIndex >= 0 ? current?.messages[previousLiveIndex] : undefined;
	const auxiliaryContent = Array.isArray(previousMessage?.content)
		? previousMessage.content.filter((block) => {
			const type = (block as { type?: unknown })?.type;
			return type !== "text" && type !== "thinking";
		})
		: [];
	const content = [
		...(reasoning ? [{ type: "thinking", thinking: reasoning }] : []),
		...auxiliaryContent,
		...(text ? [{ type: "text", text }] : []),
	];
	const liveMessage = {
		role: "assistant",
		entryId,
		timestamp: previousMessage?.timestamp ?? Date.now(),
		content,
	};
	const reconciledMessages = messages.filter(
		(message) => !message.entryId?.startsWith(`${LIVE_STREAM_ENTRY_PREFIX}${authoritative.instance.id}:`) || message.entryId === entryId,
	);
	const authoritativeLiveIndex = reconciledMessages.findIndex((message) => message.entryId === entryId);
	if (authoritativeLiveIndex >= 0) reconciledMessages[authoritativeLiveIndex] = liveMessage;
	else reconciledMessages.push(liveMessage);
	return {
		...authoritative,
		state: { ...authoritative.state, isStreaming: true },
		messages: reconciledMessages,
	};
}

/** Keep streamed text in its own turn-scoped assistant entry. */
export function updateStreamingMessageText(
	current: ConversationSnapshot | undefined,
	sessionId: string,
	turnKey: string,
	text: string,
): ConversationSnapshot | undefined {
	if (!current || current.instance.id !== sessionId) return current;
	const entryId = `${LIVE_STREAM_ENTRY_PREFIX}${sessionId}:${turnKey}`;
	const last = current.messages[current.messages.length - 1];
	const shell = last?.role === "assistant" && !last.entryId ? last : undefined;
	const existing = current.messages.find((message) => message.entryId === entryId) ?? shell;
	if (!existing && !text) return current;
	const auxiliaryContent = Array.isArray(existing?.content)
		? existing.content.filter((block) => {
			const type = (block as { type?: unknown })?.type;
			return type !== "text";
		})
		: [];
	const liveMessage: ConversationMessage = {
		...(existing ?? {}),
		role: "assistant",
		entryId,
		timestamp: existing?.timestamp ?? Date.now(),
		content: [...auxiliaryContent, ...(text ? [{ type: "text", text }] : [])],
	};
	const staleLiveEntryPrefix = `${LIVE_STREAM_ENTRY_PREFIX}${sessionId}:`;
	const messages = current.messages.filter(
		(message) => message !== shell && (!message.entryId?.startsWith(staleLiveEntryPrefix) || message.entryId === entryId),
	);
	const index = messages.findIndex((message) => message.entryId === entryId);
	if (index >= 0) messages[index] = liveMessage;
	else messages.push(liveMessage);
	return {
		...current,
		state: { ...current.state, isStreaming: true },
		messages,
	};
}

/** Append a delta while reconciling with a prefix restored from the daemon snapshot. */
export function appendStreamingMessageTextDelta(
	current: ConversationSnapshot | undefined,
	sessionId: string,
	turnKey: string,
	locallyAccumulatedText: string,
	delta: string,
): ConversationSnapshot | undefined {
	if (!current || current.instance.id !== sessionId) return current;
	const entryId = `${LIVE_STREAM_ENTRY_PREFIX}${sessionId}:${turnKey}`;
	const existing = current.messages.find((message) => message.entryId === entryId);
	const existingText = Array.isArray(existing?.content)
		? existing.content
			.filter((block) => (block as { type?: unknown })?.type === "text")
			.map((block) => (block as { text?: unknown }).text)
			.filter((text): text is string => typeof text === "string")
			.join("")
		: "";
	const text = existingText && !locallyAccumulatedText.startsWith(existingText)
		? `${existingText}${delta}`
		: locallyAccumulatedText;
	return updateStreamingMessageText(current, sessionId, turnKey, text);
}
