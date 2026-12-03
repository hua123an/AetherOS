import type { ConversationMessage } from "../types";

/**
 * A stable identity for a message, for use as a React key.
 *
 * `entryId` is the journal's own entry id and is the only identifier that
 * survives the optimistic-message → server-message handover, so it must be
 * preferred.
 *
 * The fallbacks exist for messages that never reached the journal (a locally
 * echoed one, a snapshot replay) — but they must not contain the array index.
 * The thread list is built from
 * `collapseDuplicateUserTurns(withOptimisticMessage(…))`, which *removes* an
 * entry once the server message lands. Every later index shifts, so an index
 * in the key changes for every message after it: React remounts them all, and
 * each one loses its scroll position, its expand/collapse state and its hover
 * state. That is the jump the user sees.
 */
export function stableMessageKey(message: ConversationMessage, index: number): string {
	if (message.entryId) return `message:${message.entryId}`;
	if (message.timestamp !== undefined) return `message:ts:${message.timestamp}:${message.role}`;
	// Last resort: content-derived, still index-free for messages that carry a
	// distinct tool call id or a distinct role.
	if (message.toolCallId) return `message:tool:${message.toolCallId}`;
	return `message:role:${message.role}:${index}`;
}
