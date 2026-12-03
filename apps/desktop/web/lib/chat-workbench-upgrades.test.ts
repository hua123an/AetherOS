import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildStageScenes } from "./living-stage";
import { searchStageScenes, toggleBookmarkedKey } from "./chat-search-bookmarks";
import { highlightCodeLine } from "./code-highlight";
import { formatMessageExportMarkdown } from "./message-export";
import { ReferenceWorkspacePreview } from "../components/surfaces/workspace/workspace-preview";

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
	onForkConversation: noop,
	onOpenSettings: noop,
	onSend: async () => {},
	onAbort: noop,
	onRemember: noop,
	onCreateTaskFromChat: noop,
	onModelChange: noop,
	onThinkingLevelChange: noop,
	onAppModeChange: noop,
	onNavigate: noop,
};

describe("Message workbench upgrades (search, bookmarks, actions, highlight, export)", () => {
	it("searches across all scenes and returns exact scene indices with snippets", () => {
		const scenes = buildStageScenes(
			[
				{ kind: "user", message: { role: "user", content: "检查内存占用" }, index: 0 },
				{ kind: "assistant", message: { role: "assistant", content: "目前内存剩余 67%，非常健康。" }, index: 1, isLastAssistantMessage: false, isLatestAssistant: false },
				{ kind: "user", message: { role: "user", content: "优化后端延迟" }, index: 2 },
				{ kind: "assistant", message: { role: "assistant", content: "已启用预热 worker 池，延迟降到 350ms。" }, index: 3, isLastAssistantMessage: true, isLatestAssistant: true },
			],
			(_m, idx) => `k-${idx}`,
		);

		const matches = searchStageScenes(scenes, "延迟");
		expect(matches).toHaveLength(2);
		expect(matches[0]?.sceneNumber).toBe(2);
		expect(matches[0]?.role).toBe("user");
		expect(matches[1]?.sceneNumber).toBe(2);
		expect(matches[1]?.role).toBe("assistant");
		expect(matches[1]?.match).toBe("延迟");

		const toggled = toggleBookmarkedKey([], scenes[0]!.id);
		expect(toggled).toEqual([scenes[0]!.id]);
		expect(toggleBookmarkedKey(toggled, scenes[0]!.id)).toEqual([]);
	});

	it("tokenizes multiple languages accurately and formats markdown exports cleanly", () => {
		const py = highlightCodeLine('def calc(n): return n * 2 # double', "python");
		expect(py.some((t) => t.kind === "keyword" && t.text === "def")).toBe(true);
		expect(py.some((t) => t.kind === "fn" && t.text === "calc")).toBe(true);
		expect(py.some((t) => t.kind === "comment")).toBe(true);

		const diffAdd = highlightCodeLine("+const fast = true;", "diff");
		expect(diffAdd[0]?.kind).toBe("diff-add");

		const exported = formatMessageExportMarkdown("## 结论\n一切顺利。", {
			title: "性能验收",
			assistantName: "Sakurana",
			model: "deepseek-v4",
			timestamp: 1795750000000,
		});
		expect(exported).toContain("# 性能验收");
		expect(exported).toContain("Sakurana · deepseek-v4");
		expect(exported).toContain("## 结论");
	});

	it("renders enhanced assistant actions, telemetry badge, fork button, and header search trigger", () => {
		const html = renderToStaticMarkup(
			createElement(ReferenceWorkspacePreview, {
				...baseProps,
				defaultChatViewMode: "stage",
				conversation: {
					instance: { id: "s1", mode: "work", status: "online" },
					state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 2, pendingMessageCount: 0 },
					messages: [
						{ role: "user", entryId: "u1", content: "优化后端速度", timestamp: 1_700_000_000_000 },
						{
							role: "assistant",
							entryId: "a1",
							content: "已完成预热池优化，预览地址：http://127.0.0.1:8791",
							timestamp: 1_700_000_004_200,
							usage: { input: 1200, output: 600, cacheRead: 800, cacheWrite: 0, cost: { total: 0.0042 } },
						},
					],
				},
			}),
		);

		expect(html).toContain('aria-label="在当前会话中搜索"');
		expect(html).toContain('aria-label="项目在线预览"');
		expect(html).toContain("md-local-preview-link");
		expect(html).toContain("http://127.0.0.1:8791");
		expect(html).toContain('aria-label="存入长期记忆"');
		expect(html).toContain('aria-label="收藏此幕"');
		expect(html).toContain('aria-label="转为待办任务"');
		expect(html).toContain('aria-label="从本条回复后分叉新会话"');
		expect(html).toContain('aria-label="导出本条回复"');
		expect(html).toContain("ref-turn-telemetry");
		expect(html).toContain("tok");
	});
});
