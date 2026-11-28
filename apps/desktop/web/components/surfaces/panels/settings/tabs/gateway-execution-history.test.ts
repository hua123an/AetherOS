import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CapabilitySecurityRecords, GatewayExecutionHistoryRecord } from "../../../../../api";
import { GatewayExecutionHistoryPanel } from "./gateway-execution-history";

const execution: GatewayExecutionHistoryRecord = {
	id: "execution-1", status: "interrupted", mandateId: "parent", sessionId: "session-1",
	workspaceRoot: "/workspace", createdAt: "2026-11-14T10:00:00Z", updatedAt: "2026-11-14T10:00:01Z", result: null,
};

describe("gateway execution history", () => {
	it("shows interruption evidence and actions inherited by the Pi child mandate", () => {
		const records: CapabilitySecurityRecords = {
			principals: [], grants: [], approvals: [], audit: [],
			mandates: [{ id: "child", parentMandateId: "parent", principalId: "pi-worker", ownerId: "local-user", source: "gateway_write", objectiveDigest: "digest", workspaceRoot: "/workspace", policyRevision: 1, state: "expired", issuedAt: execution.createdAt, expiresAt: execution.updatedAt }],
			actions: [{ id: "action-1", mandateId: "child", capability: "workspace.write", action: "write_file", resource: "/workspace/report.md", argumentsDigest: "digest", policyRevision: 1, state: "succeeded", decisionReason: "File written", requestedAt: execution.createdAt, decidedAt: execution.createdAt, completedAt: execution.updatedAt }],
		};
		const html = renderToStaticMarkup(createElement(GatewayExecutionHistoryPanel, { executions: [execution], records, error: null }));
		expect(html).toContain("已中断，待核验");
		expect(html).toContain("核对下面的动作结果和工作区变化");
		expect(html).toContain("/workspace/report.md");
		expect(html).toContain("File written");
	});
	it("renders saved results as text and displays loading failures", () => {
		const result = { success: true, message: "<script>unsafe()</script>", result: null, tokensUsed: 20, durationMs: 10 };
		const html = renderToStaticMarkup(createElement(GatewayExecutionHistoryPanel, { executions: [{ ...execution, status: "succeeded", result }], records: null, error: null }));
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("<script>");
		const failed = renderToStaticMarkup(createElement(GatewayExecutionHistoryPanel, { executions: [], records: null, error: "Connection unavailable" }));
		expect(failed).toContain('role="alert"');
		expect(failed).toContain("Connection unavailable");
		expect(failed).not.toContain("暂无网关执行记录");
	});
});
