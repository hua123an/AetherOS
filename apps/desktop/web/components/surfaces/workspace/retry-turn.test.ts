import { readFileSync } from "node:fs";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ReferenceWorkspacePreview } from "./workspace-preview";

const noop = () => {};
const baseProps: ComponentProps<typeof ReferenceWorkspacePreview> = {
	projectInstances: [],
	chatInstances: [],
	conversationTitles: {},
	runningTools: [],
	memoryEntries: [],
	memoryCount: 0,
	modelOptions: [],
	loadingModels: false,
	configuring: false,
	sending: false,
	appMode: "chat",
	slashCommands: [],
	onSelectConversation: noop,
	onOpenProject: noop,
	onNewProjectSession: noop,
	onNewConversation: noop,
	onOpenSettings: noop,
	onSend: async () => {},
	onRetry: async () => {},
	onAbort: noop,
	onRemember: noop,
	onCreateTaskFromChat: noop,
	onModelChange: noop,
	onThinkingLevelChange: noop,
	onAppModeChange: noop,
	onNavigate: noop,
};

describe("AI message retry wiring", () => {
	it("shows regenerate button for an image-only user turn when onRetry is provided", () => {
		const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...baseProps,
			conversation: {
				instance: { id: "s1", mode: "work", status: "online" },
				state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 2, pendingMessageCount: 0 },
				messages: [
					{ role: "user", entryId: "u1", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
					{ role: "assistant", entryId: "a1", content: "这是一张图片。" },
				],
			},
		}));
		expect(html).toContain('aria-label="重新生成"');
	});

	it("shows retry button on aborted and errored assistant replies even for image-only user turns", () => {
		const abortedHtml = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...baseProps,
			conversation: {
				instance: { id: "s1", mode: "work", status: "online" },
				state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 2, pendingMessageCount: 0 },
				messages: [
					{ role: "user", entryId: "u1", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
					{ role: "assistant", entryId: "a1", content: "", errorMessage: "Request aborted" },
				],
			},
		}));
		expect(abortedHtml).toContain("reference-inline-retry-btn");

		const erroredHtml = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...baseProps,
			conversation: {
				instance: { id: "s1", mode: "work", status: "online" },
				state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 2, pendingMessageCount: 0 },
				messages: [
					{ role: "user", entryId: "u1", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
					{ role: "assistant", entryId: "a1", content: "", errorMessage: "HTTP 500 upstream error" },
				],
			},
		}));
		expect(erroredHtml).toContain("reference-error-retry-btn");
	});

	it("wires all AI retry buttons in workspace-preview to onRetry(entryId) instead of onSend", () => {
		const previewSource = readFileSync(new URL("./workspace-preview.tsx", import.meta.url), "utf8");
		const assistantSection = previewSource.slice(
			previewSource.indexOf("reference-thinking-only-notice"),
			previewSource.indexOf("onQuote={(quoteText) =>"),
		);
		expect(assistantSection).toContain("retryFromMessageAction(item.message.entryId)");
		expect(assistantSection).not.toContain("sendFromMessageAction(lastUserPrompt)");
	});

	it("App.retryLastTurn avoids optimistic user messages, trims trailing assistant messages, rolls back on error, and hooks into sendStopGateRef", () => {
		const appSource = readFileSync(new URL("../../../App.tsx", import.meta.url), "utf8");
		const fnStart = appSource.indexOf("async function retryLastTurn(");
		const fnEnd = appSource.indexOf("async function sendTodayPrompt(");
		expect(fnStart).toBeGreaterThan(-1);
		expect(fnEnd).toBeGreaterThan(fnStart);
		const retryBody = appSource.slice(fnStart, fnEnd);

		expect(retryBody).not.toContain("setOptimisticMessage");
		expect(retryBody).toContain("trimMessagesAfterLastUser(");
		expect(retryBody).toContain("sendStopGateRef.current.begin(submissionId, instanceId)");
		expect(retryBody).toContain("desktopApi.retryLastTurn(");
		expect(retryBody).toContain("!targetEntryId.startsWith(LIVE_STREAM_ENTRY_PREFIX)");
		expect(retryBody).toContain("rollbackConversation");
		expect(appSource).toContain('if (eventType === "turn_retrying")');
		expect(appSource).toContain("if (next.replaced && current");
		expect(appSource).toContain("onRetry={retryLastTurn}");
	});
});
