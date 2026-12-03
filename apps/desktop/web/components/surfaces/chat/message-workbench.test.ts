import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownText } from "../../../lib/markdown";
import { blockingConversationUiRequest } from "../../../lib/helpers";
import { MessageInteractionContext } from "../../../lib/message-interactions";
import { InlineUiRequestCard } from "./message-widgets";
import { extractChangedFiles } from "./message-workbench-controls";
import { ReferenceWorkspacePreview } from "../workspace/workspace-preview";

const noop = () => {};

const baseWorkspaceProps: ComponentProps<typeof ReferenceWorkspacePreview> = {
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
	onAbort: noop,
	onRemember: noop,
	onCreateTaskFromChat: noop,
	onModelChange: noop,
	onThinkingLevelChange: noop,
	onAppModeChange: noop,
	onNavigate: noop,
};

describe("Rich interactive message workbench rendering", () => {
	it("renders aether-widget metrics, charts, choice cards, mermaid flowcharts, task checklists, and interactive tables in MarkdownText", () => {
		const markdown = [
			"```aether-widget",
			JSON.stringify({
				type: "metrics",
				title: "核心指标",
				items: [{ label: "响应速度", value: 180, unit: "ms", delta: -15.2 }],
			}),
			"```",
			"",
			"```choice",
			JSON.stringify({
				title: "选择发布策略",
				options: [
					{ label: "灰度发布", description: "先放 10% 流量", recommended: true },
					{ label: "全量发布", description: "直接切换" },
				],
			}),
			"```",
			"",
			"```mermaid",
			"flowchart TD",
			"  A[提交 PR] --> B{单测通过}",
			"  B -->|是| C([合并上线])",
			"```",
			"",
			"- [x] 完成接口对齐",
			"- [ ] 补充端到端验证",
			"",
			"| 方案 | 延迟 |",
			"| --- | --- |",
			"| 本地 | 12 ms |",
			"| 远程 | 95 ms |",
		].join("\n");

		const html = renderToStaticMarkup(
			createElement(
				MessageInteractionContext.Provider,
				{ value: { onSendPrompt: noop, onPrefillPrompt: noop } },
				createElement(MarkdownText, { text: markdown }),
			),
		);

		expect(html).toContain("核心指标");
		expect(html).toContain("mw-metrics-card");
		expect(html).toContain("选择发布策略");
		expect(html).toContain("灰度发布");
		expect(html).toContain("mw-flow-svg");
		expect(html).toContain("提交 PR");
		expect(html).toContain("mw-checklist-card");
		expect(html).toContain("清单 1 / 2");
		expect(html).toContain("md-table-sort-btn");
		expect(html).toContain("柱状图");
	});

	it("renders InlineUiRequestCard cleanly for select requests with rich option details", () => {
		const html = renderToStaticMarkup(
			createElement(InlineUiRequestCard, {
				request: {
					type: "extension_ui_request",
					id: "ui-1",
					method: "select",
					title: "需要我如何处理现有改动？",
					description: "检测到当前分支有 3 个未提交文件",
					options: ["先提交再重构", "直接基于当前改动继续"],
					optionDetails: [
						{ label: "先提交再重构", description: "保留清晰回滚点", recommended: true },
						{ label: "直接基于当前改动继续", description: "省一次 commit" },
					],
					allowCustom: true,
				},
				busy: false,
				onRespond: async () => {},
			}),
		);

		expect(html).toContain("等待你的决定");
		expect(html).toContain("需要我如何处理现有改动？");
		expect(html).toContain("保留清晰回滚点");
		expect(html).toContain("推荐");
		expect(html).toContain("自定义想法");
	});

	it("renders inline UI request, minimap rail (3+ turns), inline edit button, and empty workbench in ReferenceWorkspacePreview", () => {
		const emptyHtml = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, baseWorkspaceProps));
		expect(emptyHtml).toContain("mw-starter-grid");
		expect(emptyHtml).toContain("对比多个方案并让我拍板");

		const multiTurnHtml = renderToStaticMarkup(
			createElement(ReferenceWorkspacePreview, {
				...baseWorkspaceProps,
				pendingUiRequest: {
					type: "extension_ui_request",
					id: "ui-inline-1",
					method: "confirm",
					title: "确认写入配置？",
					message: "即将更新本地配置文件",
				},
				onRespondUiRequest: async () => {},
				conversation: {
					instance: { id: "s1", mode: "work", status: "online" },
					state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 6, pendingMessageCount: 0 },
					messages: [
						{ role: "user", entryId: "u1", content: "第一轮问题" },
						{ role: "assistant", entryId: "a1", content: "第一轮回复" },
						{ role: "user", entryId: "u2", content: "第二轮问题" },
						{ role: "assistant", entryId: "a2", content: "第二轮回复" },
						{ role: "user", entryId: "u3", content: "第三轮问题" },
						{ role: "assistant", entryId: "a3", content: "第三轮回复" },
					],
				},
			}),
		);

		expect(multiTurnHtml).toContain("mw-minimap-rail");
		expect(multiTurnHtml).toContain("展开对话目录（共 3 轮）");
		expect(multiTurnHtml).not.toContain("mw-minimap-popover");
		expect(multiTurnHtml).toContain("确认写入配置？");
		expect(multiTurnHtml).toContain('aria-label="编辑并重发"');
	});

	it("extracts and deduplicates changed files with diff line counts from action chain items", () => {
		const files = extractChangedFiles([
			{ id: "1", name: "read", summary: "src/a.ts", target: "src/a.ts", actionType: "read", iconName: "file" },
			{
				id: "2",
				name: "edit",
				summary: "src/b.ts",
				target: "src/b.ts",
				actionType: "edit",
				iconName: "file",
				output: "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more",
			},
			{
				id: "3",
				name: "edit",
				summary: "src/b.ts",
				target: "src/b.ts",
				actionType: "edit",
				iconName: "file",
				output: "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -5 +5 @@\n+extra",
			},
		]);
		expect(files).toHaveLength(1);
		expect(files[0]?.basename).toBe("b.ts");
		expect(files[0]?.additions).toBe(3);
		expect(files[0]?.deletions).toBe(1);
	});

	it("prefers rawPath/args.path over shortened target to prevent workspace/workspace duplication", () => {
		const files = extractChangedFiles(
			[
				{
					id: "w1",
					name: "write",
					summary: "写入 /Users/huaan/.aether/workspace/pelican-bike/index.html",
					target: "workspace/pelican-bike/index.html",
					rawPath: "/Users/huaan/.aether/workspace/pelican-bike/index.html",
					args: { path: "/Users/huaan/.aether/workspace/pelican-bike/index.html" },
					actionType: "write",
					iconName: "file",
				},
			],
			"/Users/huaan/.aether/workspace",
		);
		expect(files).toHaveLength(1);
		expect(files[0]?.path).toBe("pelican-bike/index.html");
		expect(files[0]?.displayPath).toBe("pelican-bike/index.html");
		expect(files[0]?.basename).toBe("index.html");
	});

	it("parses and renders Pi 1.6.1 blockedKind semantics (permission, auth, question)", () => {
		const permReq = blockingConversationUiRequest({
			type: "extension_ui_request",
			id: "ui-perm",
			method: "confirm",
			title: "允许删除缓存？",
			message: "将清空临时构建目录",
		});
		expect(permReq?.blockedKind).toBe("permission");

		const authReq = blockingConversationUiRequest({
			type: "extension_ui_request",
			id: "ui-auth",
			method: "input",
			title: "输入 API Token",
			blockedKind: "auth",
		});
		expect(authReq?.blockedKind).toBe("auth");

		const permHtml = renderToStaticMarkup(
			createElement(InlineUiRequestCard, { request: permReq!, busy: false, onRespond: async () => {} }),
		);
		expect(permHtml).toContain("is-kind-permission");
		expect(permHtml).toContain("需要授权确认");

		const authHtml = renderToStaticMarkup(
			createElement(InlineUiRequestCard, { request: authReq!, busy: false, onRespond: async () => {} }),
		);
		expect(authHtml).toContain("is-kind-auth");
		expect(authHtml).toContain("需要登录认证");
	});
});
