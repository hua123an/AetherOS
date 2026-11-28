import { describe, expect, it } from "vitest";
import { taskRunDuration, taskRunResourceSummary } from "./tasks-surface";
import type { TaskRun } from "../../../types";

const run: TaskRun = {
	id: "run-1",
	taskId: "task-1",
	status: "running",
	trigger: "manual",
	createdAt: "2026-11-21T10:00:00.000Z",
	startedAt: "2026-11-21T10:00:00.000Z",
};

describe("taskRunDuration", () => {
	it("updates elapsed time for a running task", () => {
		expect(taskRunDuration(run, Date.parse("2026-11-21T10:01:05.000Z"))).toBe("1m 5s");
	});

	it("uses the durable finish timestamp for completed runs", () => {
		expect(taskRunDuration({ ...run, status: "succeeded", finishedAt: "2026-11-21T10:00:42.000Z" }, Date.parse("2026-11-21T10:05:00.000Z"))).toBe("42.0s");
	});
});

describe("taskRunResourceSummary", () => {
	it("shows actual use alongside persisted per-run quotas", () => {
		expect(taskRunResourceSummary({ ...run, totalTokensUsed: 1200, totalToolCallsUsed: 4, usageRecorded: true, maxTotalTokens: 70000, maxToolCalls: 60, maxDurationMs: 1800000, maxMemoryMb: 512, peakRssBytes: 256 * 1024 * 1024, maxCpuSeconds: 1800, totalCpuMillisUsed: 12300 }, Date.parse("2026-11-21T10:02:00.000Z")))
			.toContain("1,200 / 70,000 tokens · 4 / 60 次工具调用 · 2m 0s / 30m 0s · CPU 时间 12.3 / 1,800 秒 · 峰值内存 256 MiB / 512 MiB");
	});

	it("labels runs without RSS samples instead of reporting zero memory", () => {
		const summary = taskRunResourceSummary({ ...run, maxTotalTokens: 70000, maxToolCalls: 60, maxDurationMs: 1800000, maxMemoryMb: 512, maxCpuSeconds: 1800 });
		expect(summary).toContain("CPU 时间 未采样 / 1,800 秒");
		expect(summary).toContain("峰值内存 未采样 / 512 MiB");
	});

	it("does not present unknown legacy usage as zero", () => {
		expect(taskRunResourceSummary({ ...run, maxTotalTokens: 70000, maxToolCalls: 60, maxDurationMs: 1800000 }))
			.toContain("该运行没有可用用量记录");
	});
});
