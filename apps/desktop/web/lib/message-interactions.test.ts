import { describe, expect, it, vi } from "vitest";
import {
	countDiffLineChanges,
	detectInlineOptionChips,
	extractTableChartData,
	parseMermaidFlowchart,
	parseWidgetSpec,
} from "./message-interactions";

describe("message-interactions parsers", () => {
	it("parses aether-widget metrics, chart, choice, steps, cards, and html specs", () => {
		const metrics = parseWidgetSpec(
			"aether-widget",
			JSON.stringify({
				type: "metrics",
				title: "构建健康度",
				items: [
					{ label: "单测通过率", value: 99.4, unit: "%", delta: 1.2, series: [95, 97, 99.4] },
					{ label: "首帧耗时", value: 142, unit: "ms", delta: -12.5 },
				],
			}),
		);
		expect(metrics?.type).toBe("metrics");
		if (metrics?.type === "metrics") {
			expect(metrics.items).toHaveLength(2);
			expect(metrics.items[0]?.series).toEqual([95, 97, 99.4]);
		}

		const chart = parseWidgetSpec(
			"chart",
			JSON.stringify({
				chartType: "donut",
				title: "Token 分布",
				unit: "K",
				data: [
					{ label: "输入", value: 120 },
					{ label: "输出", value: 45 },
				],
			}),
		);
		expect(chart?.type).toBe("chart");
		if (chart?.type === "chart") {
			expect(chart.chartType).toBe("donut");
			expect(chart.data).toHaveLength(2);
		}

		const choice = parseWidgetSpec(
			"choice",
			JSON.stringify({
				title: "先落地哪一块？",
				multiSelect: true,
				options: [
					{ label: "划词浮层", description: "选中即追问", recommended: true },
					{ label: "交互图表", description: "消息内联渲染" },
				],
			}),
		);
		expect(choice?.type).toBe("choice");
		if (choice?.type === "choice") {
			expect(choice.multiSelect).toBe(true);
			expect(choice.options[0]?.recommended).toBe(true);
		}

		const steps = parseWidgetSpec(
			"steps",
			JSON.stringify({
				title: "重构路线",
				current: 1,
				steps: [
					{ title: "拆解协议", status: "done" },
					{ title: "内联卡片", status: "current", description: "渲染到消息流" },
				],
			}),
		);
		expect(steps?.type).toBe("steps");

		const cards = parseWidgetSpec(
			"cards",
			JSON.stringify({
				title: "方案对比",
				cards: [
					{ title: "方案 A", recommended: true, points: ["零外部依赖", "加载快"] },
					{ title: "方案 B", points: ["功能重"] },
				],
			}),
		);
		expect(cards?.type).toBe("cards");

		const html = parseWidgetSpec(
			"aether-widget",
			JSON.stringify({ type: "html", title: "计算器", html: "<button>Click</button>" }),
		);
		expect(html?.type).toBe("html");
	});

	it("returns null on malformed JSON or unsupported widget languages", () => {
		expect(parseWidgetSpec("aether-widget", "{not valid json")).toBeNull();
		expect(parseWidgetSpec("typescript", '{"type":"metrics","items":[]}')).toBeNull();
		expect(parseWidgetSpec("aether-widget", '{"type":"metrics","items":[]}')).toBeNull();
	});

	it("parses mermaid flowcharts with labeled and dashed arrows and ignores unsupported types", () => {
		const flow = parseMermaidFlowchart(`
			flowchart LR
				A([用户提问]) --> B[Agent 推理]
				B -->|需要决策| C{弹交互卡}
				C -.-> D(继续执行)
		`);
		expect(flow).not.toBeNull();
		expect(flow?.direction).toBe("LR");
		expect(flow?.nodes).toHaveLength(4);
		expect(flow?.edges).toHaveLength(3);
		expect(flow?.edges[1]?.label).toBe("需要决策");
		expect(flow?.edges[2]?.dashed).toBe(true);

		expect(parseMermaidFlowchart("sequenceDiagram\nAlice->>Bob: Hi")).toBeNull();
	});

	it("extracts numeric chart data from GFM tables and ignores text-only tables", () => {
		const data = extractTableChartData(
			["模块", "耗时", "状态"],
			[
				["路由", "120 ms", "正常"],
				["渲染", "45 ms", "正常"],
				["持久化", "80 ms", "正常"],
			],
		);
		expect(data).not.toBeNull();
		expect(data?.valueHeader).toBe("耗时");
		expect(data?.unit).toBe("ms");
		expect(data?.data.map((d) => d.value)).toEqual([120, 45, 80]);

		expect(
			extractTableChartData(
				["模块", "负责人"],
				[
					["前端", "Alice"],
					["后端", "Bob"],
				],
			),
		).toBeNull();
	});

	it("detects inline scheme choice chips only when asking the user to choose", () => {
		const reply = [
			"我整理了两个方向：",
			"- **方案 A**：保持极简基调，按需浮出交互控件",
			"- **方案 B**：富交互工作台，把图表和卡片直接铺在消息流里",
			"",
			"你更偏向选哪个方向？",
		].join("\n");
		const chips = detectInlineOptionChips(reply);
		expect(chips).toHaveLength(2);
		expect(chips[0]?.label).toContain("方案 A");
		expect(chips[1]?.label).toContain("方案 B");

		const statementOnly = "- 方案 A：旧实现\n- 方案 B：新实现\n以上是历史背景说明。";
		expect(detectInlineOptionChips(statementOnly)).toHaveLength(0);

		const lettered = [
			"要我执行哪一条，Darling?",
			"- A: 只删 Downloads 里的两个 dmg (880 MB, 零风险)",
			"- B: A + `brew cleanup`",
			"- C: 什么都不动 (我的推荐)",
			"你确认一条我再动手。",
		].join("\n");
		const letterChips = detectInlineOptionChips(lettered);
		expect(letterChips).toHaveLength(3);
		expect(letterChips[0]?.label).toContain("A · 只删 Downloads");
		expect(letterChips[2]?.recommended).toBe(true);
	});

	it("truncates overflowing widget arrays at their render limit and warns about the drop", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const metrics = parseWidgetSpec(
				"aether-widget",
				JSON.stringify({
					type: "metrics",
					items: Array.from({ length: 11 }, (_, i) => ({ label: `m${i}`, value: i })),
				}),
			);
			expect(metrics?.type).toBe("metrics");
			if (metrics?.type === "metrics") expect(metrics.items).toHaveLength(8);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0]?.[0]).toContain("metrics.items");
			expect(warn.mock.calls[0]?.[0]).toContain("kept first 8 of 11, dropped 3");

			const cards = parseWidgetSpec(
				"cards",
				JSON.stringify({ cards: Array.from({ length: 9 }, (_, i) => ({ title: `c${i}` })) }),
			);
			if (cards?.type === "cards") expect(cards.cards).toHaveLength(6);
			expect(warn).toHaveBeenCalledTimes(2);
			expect(warn.mock.calls[1]?.[0]).toContain("cards.cards");
		} finally {
			warn.mockRestore();
		}
	});

	it("does not warn when widget arrays stay within their render limit", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const steps = parseWidgetSpec(
				"steps",
				JSON.stringify({ steps: Array.from({ length: 12 }, (_, i) => ({ title: `s${i}` })) }),
			);
			if (steps?.type === "steps") expect(steps.steps).toHaveLength(12);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it("counts unified diff additions and deletions without counting file headers", () => {
		const diff = [
			"--- a/foo.ts",
			"+++ b/foo.ts",
			"@@ -1,3 +1,4 @@",
			" const a = 1;",
			"-const b = 2;",
			"+const b = 3;",
			"+const c = 4;",
		].join("\n");
		expect(countDiffLineChanges(diff)).toEqual({ additions: 2, deletions: 1 });
	});
});
