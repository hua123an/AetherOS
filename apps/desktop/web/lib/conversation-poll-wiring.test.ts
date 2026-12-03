import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");

describe("conversation poll resync wiring", () => {
	it("keeps the requested cursor and reconciles a full tail fallback with loaded history", () => {
		expect(appSource).toContain("const requestedCursor = entryCursorRef.current[instanceId]");
		expect(appSource).toContain("getConversation(instanceId, requestedCursor)");
		expect(appSource).toContain("const cursorFallback = Boolean(requestedCursor && !next.incremental)");
		expect(appSource).toContain("hasNewMatchingUserMessage(");
		expect(appSource).toContain("if (requestedCursor && current && current.instance.id === next.instance.id)");
		expect(appSource).toContain("mergeConversationResyncMessages(");
	});

	it("settles tool statuses before accepting idle snapshots from every recovery path", () => {
		expect(appSource).toContain("messages: settleInterruptedToolCalls(next.messages)");
		expect(appSource).toContain("!hasToolCallStateChanged(current.messages, next.messages)");
	});
});
