import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JevConfirmationCard, type JevConfirmationRequest } from "./jev-confirmation-card";

const request: JevConfirmationRequest = {
	requestId: "request-1",
	sessionId: "session-1",
	toolName: "bash",
	prompt: "允许执行此命令吗？",
	reasons: ["安全策略要求逐项确认"],
	arguments: { command: "echo hello" },
	riskScore: 0.7,
	expiresAt: 120_000,
};

describe("JevConfirmationCard", () => {
	it("keeps destructive system warnings explicit", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, { request: { ...request, allowRemember: false }, busy: false, now: 60000, onRespond: vi.fn() }));
		expect(html).toContain("需要本次明确确认");
		expect(html).not.toContain("以后都允许此工具");
	});
	it("shows the operation and one-shot approve/deny actions", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, {
			request,
			busy: false,
			now: 60_000,
			onRespond: vi.fn(),
		}));
		expect(html).toContain("允许执行此命令吗？");
		expect(html).toContain("bash");
		expect(html).toContain("echo hello");
		expect(html).toContain("安全策略要求逐项确认");
		expect(html).toContain("允许这一次");
		expect(html).toContain("以后都允许此工具");
		expect(html).toContain("重启后继续生效");
		expect(html).toContain("拒绝");
		expect(html).toContain("剩余 60 秒");
	});

	it("disables approval after expiry", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, {
			request,
			busy: false,
			now: 120_001,
			onRespond: vi.fn(),
		}));
		expect(html).toMatch(/class="primary" disabled="">允许这一次/);
		expect(html).toMatch(/disabled="">以后都允许此工具/);
	});
});
