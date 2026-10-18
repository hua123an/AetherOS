import { readFileSync } from "node:fs";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReferenceWorkspacePreview } from "./workspace-preview";

const noop = () => {};
const props: ComponentProps<typeof ReferenceWorkspacePreview> = {
	projectInstances: [], chatInstances: [], conversationTitles: {}, runningTools: [], memoryEntries: [], memoryCount: 0,
	modelOptions: [], loadingModels: false, configuring: false, sending: false, appMode: "chat", slashCommands: [],
	onSelectConversation: noop, onOpenProject: noop, onNewProjectSession: noop, onNewConversation: noop, onOpenSettings: noop,
	onSend: async () => {}, onAbort: noop, onRemember: noop, onCreateTaskFromChat: noop, onModelChange: noop,
	onThinkingLevelChange: noop, onAppModeChange: noop, onNavigate: noop,
};

function nav(activeView: string): string {
	const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, { ...props, activeView }));
	return html.match(/<nav class="pa-nav-group">([\s\S]*?)<\/nav>/)?.[1] ?? "";
}

describe("primary navigation keyboard accessibility", () => {
	it("renders all seven navigation actions as native focusable buttons", () => {
		const html = nav("today");
		expect(html.match(/<button type="button"/g)).toHaveLength(7);
		expect(html).not.toContain('<div class="pa-nav-item');
		expect(html).not.toContain('tabindex="-1"');
		for (const label of ["今日", "对话", "目标", "项目", "记忆", "活动", "智能体"]) expect(html).toContain(label);
	});

	it.each(["today", "chat", "projects", "git"])("marks exactly one current page for %s", (view) => {
		expect(nav(view).match(/aria-current="page"/g)).toHaveLength(1);
	});

	it("resets native button presentation and supplies a visible focus ring", () => {
		const css = readFileSync(new URL("../../../styles/personal-assistant.css", import.meta.url), "utf8");
		const rule = css.match(/\.pa-nav-item \{([^}]+)\}/)?.[1] ?? "";
		expect(rule).toContain("background: transparent");
		expect(rule).toContain("border: 0");
		expect(rule).toContain("font-family: inherit");
		expect(css).toMatch(/\.pa-nav-item:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)/);
	});
});
