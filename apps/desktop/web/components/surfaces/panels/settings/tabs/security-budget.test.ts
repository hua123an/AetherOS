import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SecurityTab } from "./security-tab";

describe("Agent execution budget settings", () => {
	it("shows interactive tool and time budgets with next-turn application", () => {
		const html = renderToStaticMarkup(createElement(SecurityTab));
		expect(html).toContain("每轮工具调用预算");
		expect(html).toContain("每轮最长运行时间（秒）");
		expect(html).toContain('value="160"');
		expect(html).toContain('value="600"');
		expect(html).toContain("0 使用系统上限");
		expect(html).toContain("单轮始终有硬时限");
		expect(html).toContain("保存后从下一轮生效");
	});
});
