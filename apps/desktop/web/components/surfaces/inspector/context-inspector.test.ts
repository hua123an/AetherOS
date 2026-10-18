import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ContextInspector } from "./context-inspector";

const state = vi.hoisted(() => ({ tab: "context", setTab: vi.fn() }));
vi.mock("react", async (original) => ({
	...await original<typeof import("react")>(),
	useState: () => [state.tab, state.setTab],
}));

const css = readFileSync(new URL("../../../styles/context-inspector.css", import.meta.url), "utf8");
const source = readFileSync(new URL("./context-inspector.tsx", import.meta.url), "utf8");
const layout = readFileSync(new URL("../../../styles/personal-assistant.css", import.meta.url), "utf8");
function rule(selector: string) {
	const start = css.indexOf(`${selector} {`);
	expect(start).toBeGreaterThanOrEqual(0);
	return css.slice(start, css.indexOf("}", start));
}
function render() {
	return renderToStaticMarkup(createElement(ContextInspector, { workspace: "C:\\Users\\test\\项目名称很长的工作区", onClose: () => {} }));
}

describe("context inspector presentation", () => {
	it("ships dedicated styles with the component instead of relying on the legacy panel", () => {
		expect(source).toContain('import "../../../styles/context-inspector.css"');
	});
	it("resets native buttons and styles the selected view", () => {
		expect(rule(".pa-inspector-sidebar button")).toContain("appearance: none");
		expect(rule(".pa-inspector-sidebar .pa-inspector-tab")).toContain("border: 0");
		expect(rule(".pa-inspector-sidebar .pa-inspector-tab.active")).toContain("var(--accent-soft)");
		expect(rule(".pa-inspector-sidebar button:focus-visible")).toContain("outline: 2px solid var(--accent)");
	});
	it("keeps the header stationary and allows the content to scroll in short windows", () => {
		expect(rule(".pa-inspector-sidebar .pa-inspector-header")).toContain("flex: 0 0 auto");
		const content = rule(".pa-inspector-sidebar .pa-inspector-content");
		expect(content).toContain("flex: 1 1 0");
		expect(content).toContain("min-height: 0");
		expect(content).toContain("overflow-y: auto");
		expect(content).toContain("overflow-wrap: anywhere");
	});
	it("keeps long project names and narrow main columns shrinkable", () => {
		expect(rule(".pa-inspector-sidebar .pa-memory-title")).toContain("min-width: 0");
		const start = layout.indexOf(".personal-assistant-theme > .reference-main {");
		expect(layout.slice(start, layout.indexOf("}", start))).toContain("min-width: 0 !important");
	});
	it("shows labelled controls and exposes the active view", () => {
		state.tab = "context";
		const html = render();
		expect(html).toContain('aria-label="上下文与检查器"');
		expect(html).toContain('aria-pressed="true">上下文</button>');
		expect(html).toContain('aria-pressed="false">检查器</button>');
		expect(html).toContain('aria-label="关闭侧边栏"');
		expect(html).toContain('aria-label="查看智能体"');
		expect(html).toContain("项目名称很长的工作区");
		expect(html).toContain('<button type="button" class="pa-project-card"');
		expect(html).toContain('<button type="button" class="pa-activity-link-card"');
	});
	it("renders diagnostics in the same styled shell when switching views", () => {
		state.tab = "inspector";
		const html = render();
		expect(html).toContain('aria-pressed="true">检查器</button>');
		expect(html).toContain('class="pa-inspector-card"');
		expect(html).toContain("运行时诊断");
		expect(html).not.toContain("pa-goal-card");
		state.tab = "context";
	});
});
