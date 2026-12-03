import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReferenceWorkspacePreview } from "./workspace-preview";
import { isMacOS } from "../../../lib/platform";

const noop = () => {};
const props: ComponentProps<typeof ReferenceWorkspacePreview> = {
	projectInstances: [], chatInstances: [], conversationTitles: {}, runningTools: [],
	memoryEntries: [], memoryCount: 0, modelOptions: [], loadingModels: false,
	configuring: false, sending: false, appMode: "chat", slashCommands: [],
	onSelectConversation: noop, onOpenProject: noop, onNewProjectSession: noop,
	onNewConversation: noop, onOpenSettings: noop, onSend: async () => {},
	onAbort: noop, onRemember: noop, onCreateTaskFromChat: noop,
	onModelChange: noop, onThinkingLevelChange: noop, onAppModeChange: noop, onNavigate: noop,
};

describe("workspace message attachments", () => {
	it("reserves space for native macOS traffic lights but never draws fake ones", () => {
		const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, props));
		expect(html.includes('class="pa-window-controls"')).toBe(isMacOS);
		expect(html.includes("pa-dot red")).toBe(false);
		expect(html.includes("pa-dot yellow")).toBe(false);
		expect(html.includes("pa-dot green")).toBe(false);
	});

	it("shows attachment-only pending documents in the actual chat feed without exposing their body", () => {
		const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...props,
			optimisticMessage: { role: "user", content: '<aether-attachments><file name="会议记录.txt">PRIVATE_BODY_SHOULD_STAY_HIDDEN</file></aether-attachments>' },
		}));
		expect(html).toContain("reference-user-card pending");
		expect(html).toContain("会议记录.txt");
		expect(html).toContain("发送中");
		expect(html).not.toContain("PRIVATE_BODY_SHOULD_STAY_HIDDEN");
	});

	it("keeps mixed image and document attachments visible in a restored conversation", () => {
		const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...props,
			conversation: {
				instance: { id: "test", mode: "work", status: "online" },
				state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "test", messageCount: 1, pendingMessageCount: 0 },
				messages: [{ role: "user", content: [
					{ type: "text", text: '分析文件\n<aether-attachments><file name="saved.md">HIDDEN_BODY</file></aether-attachments>' },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				] }],
			},
		}));
		expect(html).toContain("saved.md");
		expect(html).toContain("随消息附加");
		expect(html).toContain("data:image/png;base64,AAAA");
		expect(html).not.toContain("HIDDEN_BODY");
	});

	it("renders user message actions below the bubble with copy and resend, without save-to-memory", () => {
		const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...props,
			conversation: {
				instance: { id: "test", mode: "work", status: "online" },
				state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "test", messageCount: 1, pendingMessageCount: 0 },
				messages: [{ role: "user", content: "测试重新发送" }],
			},
		}));
		const cardIdx = html.indexOf("reference-user-card");
		const actionsIdx = html.indexOf("reference-user-actions");
		expect(cardIdx).toBeGreaterThan(-1);
		expect(actionsIdx).toBeGreaterThan(cardIdx);
		const actionsHtml = html.slice(actionsIdx, actionsIdx + 900);
		expect(actionsHtml).toContain('aria-label="复制"');
		expect(actionsHtml).toContain('aria-label="重新发送"');
		expect(actionsHtml).not.toContain("存为记忆");
		expect(actionsHtml).not.toContain("存为长期记忆");
	});

	it("renders assistant message actions with copy and quote, without save-to-memory", () => {
		const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
			...props,
			conversation: {
				instance: { id: "test", mode: "work", status: "online" },
				state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "test", messageCount: 2, pendingMessageCount: 0 },
				messages: [
					{ role: "user", content: "hi" },
					{ role: "assistant", content: "这是一条助理回复" },
				],
			},
		}));
		const actionsIdx = html.indexOf("reference-assistant-actions");
		expect(actionsIdx).toBeGreaterThan(-1);
		const actionsHtml = html.slice(actionsIdx, actionsIdx + 1200);
		expect(actionsHtml).toContain('aria-label="复制 Markdown"');
		expect(actionsHtml).toContain('aria-label="引用回复"');
		expect(actionsHtml).not.toContain("存为记忆");
		expect(actionsHtml).not.toContain("存为长期记忆");
	});
});
