import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatStatusBar } from "./chat-status-bar";
import type { AgentPresenceStatus } from "./personal-agent-blocks";

function renderStatus(status: AgentPresenceStatus, options: { detail?: string; notice?: string } = {}) {
	return renderToStaticMarkup(
		createElement(
			ChatStatusBar,
			{
				status,
				detail: options.detail,
				notice: options.notice,
				onNavigate: () => {},
				children: createElement(
				"div",
				{ className: "long-detail" },
				"目标长文本不应在默认状态行挂载",
				createElement("button", { type: "button" }, "查看活动长文本"),
				),
			},
		),
	);
}

describe("ChatStatusBar", () => {
	it.each([
		["idle", "待命"],
		["working", "执行中"],
		["confirm", "待你确认"],
	] as const)("renders the %s status in the compact accessible row", (status, label) => {
		const html = renderStatus(status, { detail: "很长的执行详情" });

		expect(html).toContain(`pa-chat-status-${status}`);
		expect(html).toContain(`AetherOS · ${label}`);
		expect(html).toContain(`aria-label="AetherOS ${label}，查看状态详情"`);
		expect(html).not.toContain("目标长文本不应在默认状态行挂载");
		expect(html).not.toContain("查看活动长文本");
		expect(html).not.toContain("查看活动");
		expect(html).not.toContain("打开今日");
	});

	it("shows a pending notice without mounting detail content", () => {
		const html = renderStatus("confirm", { notice: "需要确认删除" });

		expect(html).toContain("待处理");
		expect(html).toContain('title="需要确认删除"');
		expect(html).toContain("有待处理事项");
		expect(html).not.toContain("目标长文本不应在默认状态行挂载");
	});

	it("keeps the selected chat boundary on the status bar and does not reintroduce head collapse scrolling", () => {
		const source = readFileSync(new URL("./workspace-preview.tsx", import.meta.url), "utf8");

		expect(source).toContain('<ChatStatusBar key={selectedInstanceId ?? "new-chat"}');
		expect(source).not.toContain("headCollapsed");
		expect(source).toContain("<div className=\"workspace-preview-split-container\">");
	});
});
