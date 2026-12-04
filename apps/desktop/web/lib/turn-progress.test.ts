import { describe, expect, it } from "vitest";
import { awaitingFirstTokenLabel, awaitingFirstTokenMs, initialTurnProgress, isDuplicateTurnSettlement, reconcileStaleTurnStreak, reduceTurnProgress, shouldDismissInterruptedStreamError, terminalTurnNotice, toolLabel, type TurnProgress } from "./turn-progress";

describe("turn progress", () => {
	it("keeps interrupted and failed turn reasons available after progress settles", () => {
		expect(terminalTurnNotice("interrupted", "本轮达到执行预算，已保留进度和阶段汇报"))
			.toBe("本轮已中断：本轮达到执行预算，已保留进度和阶段汇报");
		expect(terminalTurnNotice("failed", "provider unavailable")).toBe("本轮执行失败：provider unavailable");
		expect(terminalTurnNotice("succeeded", undefined)).toBeUndefined();
		expect(terminalTurnNotice("interrupted", "  ")).toBeUndefined();
	});

	it("dismisses only the matching global error after an interrupted turn", () => {
		expect(shouldDismissInterruptedStreamError("interrupted", "time budget reached", "time budget reached")).toBe(true);
		expect(shouldDismissInterruptedStreamError("interrupted", "time budget reached", "another operation failed")).toBe(false);
		expect(shouldDismissInterruptedStreamError("failed", "provider unavailable", "provider unavailable")).toBe(false);
	});

	it("deduplicates terminal signals while accepting the first signal as a fallback", () => {
		expect(isDuplicateTurnSettlement("turn-1", undefined)).toBe(false);
		expect(isDuplicateTurnSettlement("turn-1", "turn-1")).toBe(true);
		expect(isDuplicateTurnSettlement("turn-2", "turn-1")).toBe(false);
		expect(isDuplicateTurnSettlement(undefined, undefined)).toBe(false);
	});

	it("starts submitted and maps lifecycle", () => {
		let progress = initialTurnProgress("one", 10) as ReturnType<typeof initialTurnProgress> | undefined;
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "agent_start" }, 20);
		expect(progress?.stage).toBe("starting");
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 30);
		progress = reduceTurnProgress(
			progress,
			{
				instanceId: "one",
				type: "message_update",
				assistantMessageEvent: { type: "text_delta" },
			},
			40,
		);
		expect(progress).toMatchObject({ stage: "responding", label: "正在组织回复…" });
	});

	it("labels common tools and clears on settle", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "tool_execution_start",
			toolName: "apply_patch",
		});
		expect(progress).toMatchObject({ stage: "tool", label: "应用补丁" });
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled" })).toBeUndefined();
	});

	it("clears progress when either terminal signal arrives first", () => {
		for (const type of ["turn_end", "agent_settled"]) {
			const progress = initialTurnProgress("one");
			expect(reduceTurnProgress(progress, { instanceId: "one", type, status: "succeeded" })).toBeUndefined();
		}
	});

	it("keeps a failed turn busy until its terminal settlement arrives", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "stream_error",
			error: "The runtime requested additional permissions",
		});
		expect(progress).toMatchObject({ stage: "error", label: "执行遇到问题，正在收尾…" });
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled" })).toBeUndefined();
	});

	it("treats a closed IPC stream as status recovery, not turn settlement", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "stream_closed",
		});
		expect(progress).toMatchObject({ stage: "error", label: "连接中断，正在恢复执行状态…" });
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "turn_end", status: "interrupted" })).toBeUndefined();
	});

	it("ignores events from another instance", () => {
		const progress = initialTurnProgress("one");
		expect(reduceTurnProgress(progress, { instanceId: "two", type: "agent_start" })).toBe(progress);
	});

	it("has a readable fallback tool label", () => {
		expect(toolLabel("custom_tool")).toBe("使用 custom_tool");
	});

	it("explains namespaced MCP tools while preserving the server and operation", () => {
		expect(toolLabel("mcp__filesystem__read_file")).toBe("调用 MCP · filesystem / read_file");
		expect(toolLabel("MCP__browser__search__docs")).toBe("调用 MCP · browser / search__docs");
	});

	it("provides contextual progress labels across multi-step tool execution", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("test", 100);
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "turn_start" }, 110);
		expect(progress?.label).toBe("正在思考…");

		// Tool 1 starts (bash)
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "tool_execution_start", toolName: "bash" }, 120);
		expect(progress?.label).toBe("运行命令");

		// Tool 1 ends
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "tool_execution_end" }, 130);
		expect(progress?.label).toBe("已完成运行命令，分析结果中…");

		// Model thinks about tool 1 results
		progress = reduceTurnProgress(progress, {
			instanceId: "test",
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta" },
		}, 140);
		expect(progress?.label).toBe("结合执行结果深入思考中…");

		// Prepares next tool
		progress = reduceTurnProgress(progress, {
			instanceId: "test",
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta" },
		}, 150);
		expect(progress?.label).toBe("正在准备下一步操作…");

		// Intermediate Pi turn_end closes one tool round, not the overall run.
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "turn_end" }, 155);
		expect(progress).toBeDefined();

		// Next model step increments step count and preserves accumulated toolCount.
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "turn_start" }, 160);
		expect(progress).toMatchObject({ stage: "thinking", step: 2, toolCount: 1, label: "第 2 步思考与规划中…" });

		// Post-LLM wrap-up and final settlement.
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "agent_end" }, 170);
		expect(progress).toMatchObject({ stage: "responding", label: "正在整理结果并收尾…" });
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "pi_turn_complete" }, 180);
		expect(progress).toMatchObject({ stage: "responding", label: "回复已完成，正在同步状态…" });
		expect(reduceTurnProgress(progress, { instanceId: "test", type: "agent_settled" }, 190)).toBeUndefined();
	});

	it("marks pi_error as wrapping up until agent_settled arrives", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one", 100), {
			instanceId: "one",
			type: "pi_error",
			message: "provider error",
		}, 200);
		expect(progress).toMatchObject({ stage: "error", label: "执行遇到问题，正在收尾…" });
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled", status: "failed" }, 300)).toBeUndefined();
	});

	it("stamps the last-event time on every real event so idleness is visible", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 5_000);
		expect(progress?.lastEventAt).toBe(5_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "tool_execution_start", toolName: "bash" }, 9_000);
		expect(progress?.lastEventAt).toBe(9_000);
		// 事件属于别的实例时不能改动本地状态（也不该盖时间戳）。
		expect(reduceTurnProgress(progress, { instanceId: "two", type: "turn_start" }, 20_000)).toBe(progress);
	});

	it("tracks executor heartbeats without treating them as model progress", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 2_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "heartbeat" }, 12_000);
		expect(progress).toMatchObject({ lastHeartbeatAt: 12_000, lastEventAt: 2_000 });
	});

	it("does not count unrelated or unknown message events as agent progress", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 2_000);
		const afterMetadata = reduceTurnProgress(progress, { instanceId: "one", type: "session_metadata" }, 12_000);
		const afterUnknownMessage = reduceTurnProgress(progress, {
			instanceId: "one",
			type: "message_update",
			assistantMessageEvent: { type: "metadata_update" },
		}, 13_000);
		expect(afterMetadata).toBe(progress);
		expect(afterUnknownMessage).toBe(progress);
		expect(afterUnknownMessage?.lastEventAt).toBe(2_000);
	});

	it("keeps the tool-call count from the engine guard event", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(
			progress,
			{ instanceId: "one", type: "turn_guard", level: "soft", toolCalls: 40, budget: 160, message: "本轮已执行 40 次工具调用，Agent 正在收敛" },
			2_000,
		);
		expect(progress?.toolCount).toBe(40);
		expect(progress?.guardMessage).toBe("本轮已执行 40 次工具调用，Agent 正在收敛");

		// 后续工具事件继续累加计数，且不会抹掉护栏提示。
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "tool_execution_end" }, 3_000);
		expect(progress?.toolCount).toBe(41);
		expect(progress?.guardMessage).toBe("本轮已执行 40 次工具调用，Agent 正在收敛");
	});

	it("shows watchdog warnings and termination reasons in turn progress", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "tool_execution_start", toolName: "bash" }, 2_000);
		progress = reduceTurnProgress(progress, {
			instanceId: "one",
			type: "watchdog_intervention",
			level: "soft",
			message: "Worker 暂无新事件；Watchdog 正在观察。",
		}, 3_000);
		expect(progress).toMatchObject({ stage: "tool", guardMessage: "Worker 暂无新事件；Watchdog 正在观察。" });

		progress = reduceTurnProgress(progress, {
			instanceId: "one",
			type: "watchdog_intervention",
			level: "abort",
			message: "Worker 心跳超时，Watchdog 已请求终止当前执行。",
		}, 4_000);
		expect(progress).toMatchObject({
			stage: "error",
			label: "Watchdog 正在终止无响应操作并结算状态…",
			guardMessage: "Worker 心跳超时，Watchdog 已请求终止当前执行。",
		});
	});

	it("clears the progress (and its guard notice) once the turn settles", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_guard", toolCalls: 160, message: "已达工具调用预算（160），正在生成最终汇报" }, 2_000);
		expect(progress?.guardMessage).toContain("最终汇报");
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled" }, 3_000)).toBeUndefined();
	});

	it("settles a marked instance only after two missing-run snapshots", () => {
		// A turn the daemon still runs resets the streak, so a first send is never settled early.
		expect(reconcileStaleTurnStreak(undefined, true)).toEqual({ misses: 0, settle: false });
		expect(reconcileStaleTurnStreak(3, true)).toEqual({ misses: 0, settle: false });
		// One snapshot without a run is not proof; the second settles the turn.
		expect(reconcileStaleTurnStreak(undefined, false)).toEqual({ misses: 1, settle: false });
		expect(reconcileStaleTurnStreak(1, false)).toEqual({ misses: 2, settle: true });
		expect(reconcileStaleTurnStreak(2, false)).toEqual({ misses: 3, settle: true });
	});
});

describe("waiting for the provider first token", () => {
	it("counts from the last turn boundary, not from the submit", () => {
		const submitted = initialTurnProgress("one", 1_000);
		expect(awaitingFirstTokenMs(submitted, 4_500)).toBe(3_500);
		let progress = reduceTurnProgress(submitted, { instanceId: "one", type: "turn_start" }, 4_000);
		expect(awaitingFirstTokenMs(progress, 5_000)).toBe(1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "message_update", assistantMessageEvent: { type: "text_delta" } }, 5_200);
		expect(awaitingFirstTokenMs(progress, 5_400)).toBeUndefined();
	});

	it("says nothing while a tool owns the wall clock", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one", 0), { instanceId: "one", type: "tool_execution_start", toolName: "bash" }, 10);
		expect(awaitingFirstTokenMs(progress, 20_000)).toBeUndefined();
	});

	it("stays quiet for normal latency and names the wait once it is long", () => {
		expect(awaitingFirstTokenLabel(undefined)).toBe("");
		expect(awaitingFirstTokenLabel(1_999)).toBe("");
		expect(awaitingFirstTokenLabel(2_000)).toBe("已等待 2s，等待模型响应");
		expect(awaitingFirstTokenLabel(12_400)).toBe("已等待 12s，等待模型响应");
		expect(awaitingFirstTokenLabel(16_000)).toBe("已等待 16s，模型仍未开始输出（请求已发出，可能是模型服务排队）");
	});
});
