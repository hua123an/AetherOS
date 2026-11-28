import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GeneralTab } from "./tabs/general-tab";
import { ModelsTab } from "./tabs/models-tab";
import { ExtensionsTab } from "./tabs/extensions-tab";
import { AboutTab } from "./tabs/about-tab";
import { SettingsSidebar, type SettingsTabId } from "./settings-sidebar";

const seededState = vi.hoisted(() => ({ next: undefined as unknown }));
vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return { ...actual, useState: ((initial: unknown) => {
		if (seededState.next !== undefined) {
			const value = seededState.next;
			seededState.next = undefined;
			return actual.useState(value);
		}
		return actual.useState(initial);
	}) as typeof actual.useState };
});

vi.mock("../../../../lib/theme-manager", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../../lib/theme-manager")>();
	return { ...actual, useTheme: () => ({ mode: "system", effectiveMode: "light", setMode: vi.fn(), toggle: vi.fn() }) };
});

const renderGeneral = () => renderToStaticMarkup(createElement(GeneralTab));

describe("settings information hierarchy", () => {
	it("keeps everyday controls before the closed advanced section", () => {
		const html = renderGeneral();
		expect(html).toContain("自动压缩长会话");
		expect(html).toContain("自动记忆");
		expect(html).toContain("任务完成通知");
		expect(html.indexOf("自动记忆")).toBeLessThan(html.indexOf('data-testid="general-advanced"'));
		expect(html).toMatch(/<details[^>]*data-testid="general-advanced"[^>]*><summary>高级设置/);
		expect(html).not.toMatch(/<details[^>]*open=/);
	});

	it("offers only the three display modes, with no palette gallery", () => {
		const html = renderGeneral();
		expect(html).not.toContain("主题配色");
		expect(html).not.toContain("settings-palette-option");
		expect(html).not.toContain("极光冰蓝");
		expect(html).not.toContain("theme-flavor-preview");
		expect(html).not.toContain("Appearance &amp; Theme");
		expect(html).toContain('role="group" aria-label="显示模式"');
		expect(html).toContain("跟随系统");
		expect(html).toContain("浅色");
		expect(html).toContain("深色");
		expect(html).toContain('aria-pressed="true"');
	});

	it("retains labeled advanced controls and the explicit proxy save action", () => {
		const html = renderGeneral();
		expect(html).toContain('aria-label="上下文预留配额"');
		for (const value of [8192, 16384, 32768, 65536]) expect(html).toContain(`value="${value}"`);
		expect(html).toContain('for="settings-http-proxy"');
		expect(html).toContain('id="settings-http-proxy"');
		expect(html).toContain("保存代理");
		expect(html).toContain("HTTP / SOCKS");
	});

	it("puts provider management ahead of collapsed reviewer and vision settings", () => {
		const html = renderToStaticMarkup(createElement(ModelsTab));
		expect(html.indexOf("添加服务商")).toBeLessThan(html.indexOf("<summary>独立模型评审"));
		expect(html).toContain("<summary>视觉辅助回退");
		expect(html.match(/<details[^>]*settings-model-advanced[^>]*>/g)).toHaveLength(2);
		expect(html).not.toMatch(/<details[^>]*open=/);
		expect(html).toContain("选择独立评审模型");
		expect(html).toContain("等待评审通过");
		expect(html).toContain("智谱 API Key");
		expect(html).toContain("保存视觉配置");
	});

	it("shows configured provider credentials controls without expanding its model pool", () => {
		seededState.next = { example: { name: "回归服务商", models: [{ id: "hidden-model", name: "不应抢占首屏的模型" }] } };
		const html = renderToStaticMarkup(createElement(ModelsTab));
		expect(html).toContain("回归服务商");
		expect(html).toContain("1 个模型");
		expect(html).toContain('aria-label="展开回归服务商的模型列表" aria-expanded="false"');
		expect(html).toContain('title="编辑服务商"');
		expect(html).not.toContain('class="provider-item-body"');
		expect(html).toContain('<option value="hidden-model">');
	});

	it("opens installed skills by default, while keeping MCP, market and repository tabs", () => {
		const noop = () => {};
		const html = renderToStaticMarkup(createElement(ExtensionsTab, { onUseSkill: noop, onInstallPackage: noop }));
		expect(html).toContain("已安装技能");
		expect(html).toMatch(/class="segmented-pill-btn active"[^>]*>[\s\S]*?技能库/);
		expect(html).toContain("MCP 服务");
		expect(html).toContain("插件市场");
		expect(html).toContain("仓库源");
		expect(html).not.toContain("扩展仓库源</h3>");
	});

	it("keeps every settings destination including security reachable and selected", () => {
		for (const tab of ["general", "persona", "models", "extensions", "security", "data", "lan", "about"] as SettingsTabId[]) {
			const html = renderToStaticMarkup(createElement(SettingsSidebar, { activeTab: tab, onSelectTab: () => {} }));
			expect(html.match(/role="tab"/g)).toHaveLength(8);
			expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
			expect(html).toContain("安全与认证");
			expect(html).toContain("数据保留");
			expect(html).toContain("局域网遥控");
			expect(html).toContain("关于与诊断");
			expect(html).not.toContain("执行底座");
		}
	});

	it("keeps diagnostics collapsed on the about page rather than filling the initial view", () => {
		const html = renderToStaticMarkup(createElement(AboutTab));
		expect(html).toContain("关于 AetherOS");
		expect(html).toContain("高级与诊断");
		expect(html).toContain('aria-expanded="false"');
		expect(html).not.toContain("检查内核更新");
	});
});
