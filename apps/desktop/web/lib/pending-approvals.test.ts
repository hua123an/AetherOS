import { describe, expect, it } from "vitest";
import type { JevConfirmationRequest } from "../components/jev-confirmation-card";
import { mergePendingApprovals } from "./pending-approvals";

const NOW = Date.parse("2026-11-30T00:30:00Z");

function approval(requestId: string, expiresInMs: number, overrides: Partial<JevConfirmationRequest> = {}): JevConfirmationRequest {
	return {
		requestId,
		sessionId: "session-1",
		toolName: "bash",
		prompt: "运行 kill 87940",
		reasons: ["命中高危命令"],
		arguments: { command: "kill 87940" },
		riskScore: 0.95,
		allowRemember: false,
		expiresAt: NOW + expiresInMs,
		...overrides,
	};
}

describe("mergePendingApprovals", () => {
	it("surfaces a polled approval that the event stream missed", () => {
		const merged = mergePendingApprovals([], [approval("req-1", 120_000)], NOW);
		expect(merged.map((request) => request.requestId)).toEqual(["req-1"]);
	});

	it("keeps the existing entry when the event and the poll describe the same request", () => {
		const existing = approval("req-1", 120_000, { prompt: "来自事件" });
		const merged = mergePendingApprovals([existing], [approval("req-1", 120_000, { prompt: "来自轮询" })], NOW);
		expect(merged[0].prompt).toBe("来自事件");
		expect(merged).toHaveLength(1);
	});

	it("returns the same array reference when nothing changed", () => {
		const current = [approval("req-1", 120_000)];
		expect(mergePendingApprovals(current, [approval("req-1", 120_000)], NOW)).toBe(current);
	});

	it("drops entries that already expired instead of showing a dead card", () => {
		const merged = mergePendingApprovals([approval("old", -1_000)], [approval("req-2", 60_000)], NOW);
		expect(merged.map((request) => request.requestId)).toEqual(["req-2"]);
		expect(mergePendingApprovals([approval("old", -1_000)], [], NOW)).toEqual([]);
	});
});
