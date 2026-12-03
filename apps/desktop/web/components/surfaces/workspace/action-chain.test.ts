import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentActionChain, ExecutionGroupDetails } from "./action-chain";

describe("ExecutionGroupDetails", () => {
	it("opens automatically while the turn is actively executing and folds once settled", () => {
		const liveHtml = renderToStaticMarkup(
			createElement(
				ExecutionGroupDetails,
				{ isLive: true, summary: createElement("span", null, "正在处理") },
				createElement("div", null, "live tool output"),
			),
		);
		expect(liveHtml).toContain("<details class=\"chat-execution-group\" open=\"\">");
		expect(liveHtml).toContain("live tool output");

		const settledHtml = renderToStaticMarkup(
			createElement(
				ExecutionGroupDetails,
				{ isLive: false, summary: createElement("span", null, "已运行命令") },
				createElement("div", null, "settled tool output"),
			),
		);
		expect(settledHtml).not.toContain("open=\"\"");
	});
});

describe("AgentActionChain live streaming output", () => {
	it("auto-displays streaming output for a matched running tool without requiring a manual click", () => {
		const html = renderToStaticMarkup(
			createElement(AgentActionChain, {
				defaultOpen: true,
				isWorking: true,
				actions: [
					{
						id: "call-bash-1",
						name: "bash",
						summary: "npm test",
						iconName: "terminal",
						actionType: "bash",
						verb: "Ran",
						target: "npm test",
					},
				],
				runningTools: [
					{
						toolCallId: "call-bash-1",
						toolName: "bash",
						status: "updating",
						args: { command: "npm test" },
						partialResult: { content: [{ type: "text", text: "PASS src/app.test.ts" }] },
						startedAt: Date.now() - 2_000,
						updatedAt: Date.now(),
					},
				],
			}),
		);

		expect(html).toContain("实时输出流");
		expect(html).toContain("PASS src/app.test.ts");
	});
});
