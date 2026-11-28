import { describe, expect, it, vi } from "vitest";
import { actionCardPrompt, buildAgentActivity, buildCausalChain, getAgentOSSnapshot, reloadAgentOSState, setAgentOSLiveSession, subscribeAgentOS } from "./agent-os";
import { desktopApi } from "../api";
import type { ActionCardRecord } from "./app-types";
import type { TaskRun } from "../types";
import type { RunningTool } from "../types";
import type { RuntimeActivityEvent } from "./agent-os";

function card(overrides: Partial<ActionCardRecord> = {}): ActionCardRecord {
	return {
		id: "card-git_uncommitted-abc",
		title: "检测到工作区存在未提交变动",
		summary: "检测到 73 个文件有未提交改动，建议审查后再继续",
		actionType: "git_uncommitted",
		payload: JSON.stringify({ changedFiles: 73, cwd: "/Users/huaan/aether-next" }),
		status: "open",
		createdAt: "2026-10-11T12:12:09.183275+00:00",
		...overrides,
	};
}

function run(overrides: Partial<TaskRun> = {}): TaskRun {
	return {
		id: "run-1",
		taskId: "task-1",
		status: "succeeded",
		trigger: "scheduled",
		createdAt: "2026-10-11T13:00:00.000Z",
		startedAt: "2026-10-11T13:00:01.000Z",
		finishedAt: "2026-10-11T13:05:00.000Z",
		result: "构建通过",
		...overrides,
	};
}

describe("buildAgentActivity", () => {
	it("includes persisted runtime bus events without inventing a decision", () => {
		const event: RuntimeActivityEvent = {
			id: "event-1", topic: "runtime.trigger.fired", aggregateId: "rule-1",
			createdAt: "2026-10-11T13:06:00.000Z", deliveredAt: "2026-10-11T13:06:01.000Z",
			payload: { ruleName: "Workspace changed", sourceTopic: "workspace.changed", coalescedEventCount: 3 },
		};
		const [activity] = buildAgentActivity([], [], 6, [event]);
		expect(activity.kind).toBe("event");
		expect(activity.label).toBe("触发规则：Workspace changed");
		expect(activity.detail).toContain("合并 3 个事件");
		const [chain] = buildCausalChain([], [], 20, [event]);
		expect(chain.source).toBe("event");
		expect(chain.decision).toBe("未单独记录决策");
		expect(chain.result).toContain("已投递");
	});

	it("projects Task Run traces as activity without treating them as outbox deliveries", () => {
		const trace: RuntimeActivityEvent = {
			id: "tre-1", kind: "trace", topic: "task.run.trace", aggregateId: "run-1",
			createdAt: "2026-10-11T13:07:00.000Z",
			payload: { eventType: "tool_execution_end", summary: "工具 workspace_read_file执行完成（27 ms）", stepRunId: "step-1", details: { toolName: "workspace_read_file", durationMs: 27, isError: false } },
		};
		const [activity] = buildAgentActivity([], [], 6, [trace]);
		expect(activity.kind).toBe("trace");
		expect(activity.label).toContain("workspace_read_file");
		const [chain] = buildCausalChain([], [], 20, [trace]);
		expect(chain.source).toBe("trace");
		expect(chain.result).toContain("27 ms");
		expect(chain.result).not.toContain("等待投递");
		const [conversation] = buildAgentActivity([], [], 6, [{ ...trace, id: "cte-1", topic: "conversation.trace", aggregateId: "conversation-1", payload: { eventType: "agent_start", summary: "Agent 已启动", details: {} } }]);
		expect(conversation.kind).toBe("trace");
		expect(conversation.label).toBe("Agent 已启动");
		const [authorization] = buildCausalChain([], [], 20, [{ ...trace, id: "audit-1", topic: "security.action", aggregateId: "conversation-1", payload: { eventType: "action.authorized", summary: "workspace.write · edit_file · authorized", details: { authorizationId: "auth-1", capability: "workspace.write", action: "edit_file" } } }]);
		expect(authorization.source).toBe("trace");
		expect(authorization.action).toContain("安全授权");
		expect(authorization.understood).toContain("auth-1");
	});

	it("merges action cards and task runs in reverse chronological order", () => {
		const activity = buildAgentActivity([card()], [run()]);
		expect(activity).toHaveLength(2);
		// 13:05 的运行晚于 12:12 的卡片，必须排在前面。
		expect(activity[0].kind).toBe("run");
		expect(activity[0].label).toBe("任务运行 · succeeded");
		expect(activity[1].kind).toBe("card");
		expect(activity[1].label).toBe("检测到工作区存在未提交变动");
	});

	it("keeps the newest `limit` items only", () => {
		const runs = Array.from({ length: 5 }, (_, index) =>
			run({
				id: `run-${index}`,
				createdAt: `2026-10-11T1${index}:00:00.000Z`,
				startedAt: `2026-10-11T1${index}:00:00.000Z`,
				finishedAt: `2026-10-11T1${index}:30:00.000Z`,
			}),
		);
		const activity = buildAgentActivity([card()], runs, 3);
		expect(activity).toHaveLength(3);
		expect(activity.map((item) => item.id)).toEqual(["run-run-4", "run-run-3", "run-run-2"]);
	});

	it("falls back to error text when a run has no result", () => {
		const activity = buildAgentActivity(
			[],
			[run({ id: "run-failed", status: "failed", result: undefined, error: "exit 101" })],
		);
		expect(activity[0].detail).toBe("exit 101");
	});

	it("returns an empty list for empty input (no demo data)", () => {
		expect(buildAgentActivity([], [])).toEqual([]);
	});
});

describe("shared Agent OS snapshot", () => {
	it("publishes the selected live session once and ignores identical snapshots", () => {
		let updates = 0;
		const unsubscribe = subscribeAgentOS(() => { updates += 1; });
		try {
			const runningTools: RunningTool[] = [];
			const session = { instanceId: "conversation-1", workspace: "/repo", isStreaming: true, runningTools };
			setAgentOSLiveSession(session);
			setAgentOSLiveSession(session);
			expect(getAgentOSSnapshot().liveSession).toBe(session);
			expect(updates).toBe(1);
		} finally { unsubscribe(); }
	});

	it("publishes one daemon snapshot to every subscriber and deduplicates concurrent refreshes", async () => {
		const goals = vi.spyOn(desktopApi, "listPersonalGoals").mockResolvedValue({ goals: [{ id: "goal-shared" }] } as never);
		const memories = vi.spyOn(desktopApi, "listPersonalMemories").mockResolvedValue({ memories: [] } as never);
		const cards = vi.spyOn(desktopApi, "listActionCards").mockResolvedValue({ cards: [] } as never);
		const summaries = vi.spyOn(desktopApi, "listWorkspaceWorldSummaries").mockResolvedValue([]);
		const events = vi.spyOn(desktopApi, "listRuntimeEvents").mockResolvedValue([]);
		let leftUpdates = 0;
		let rightUpdates = 0;
		const unsubscribeLeft = subscribeAgentOS(() => { leftUpdates += 1; });
		const unsubscribeRight = subscribeAgentOS(() => { rightUpdates += 1; });
		try {
			await Promise.all([reloadAgentOSState(), reloadAgentOSState()]);
			expect(getAgentOSSnapshot().goals).toEqual([{ id: "goal-shared" }]);
			expect(goals).toHaveBeenCalledTimes(1);
			expect(memories).toHaveBeenCalledTimes(1);
			expect(cards).toHaveBeenCalledTimes(1);
			expect(summaries).toHaveBeenCalledTimes(1);
			expect(events).toHaveBeenCalledTimes(1);
			expect(leftUpdates).toBeGreaterThan(0);
			expect(rightUpdates).toBe(leftUpdates);
			expect(getAgentOSSnapshot()).toBe(getAgentOSSnapshot());
		} finally {
			unsubscribeLeft();
			unsubscribeRight();
			vi.restoreAllMocks();
		}
	});

	it("stores workspace Git status in the shared snapshot and ignores stale refresh completion", async () => {
		const goals = vi.spyOn(desktopApi, "listPersonalGoals").mockResolvedValue({ goals: [] } as never);
		const memories = vi.spyOn(desktopApi, "listPersonalMemories").mockResolvedValue({ memories: [] } as never);
		const cards = vi.spyOn(desktopApi, "listActionCards").mockResolvedValue({ cards: [] } as never);
		const summaries = vi.spyOn(desktopApi, "listWorkspaceWorldSummaries").mockResolvedValue([]);
		const events = vi.spyOn(desktopApi, "listRuntimeEvents").mockResolvedValue([]);
		const world = vi.spyOn(desktopApi, "getWorkspaceWorldState").mockResolvedValue(null);
		let resolveFirst!: (value: { isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }) => void;
		let resolveSecond!: (value: { isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }) => void;
		const firstGit = new Promise<{ isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }>((resolve) => { resolveFirst = resolve; });
		const secondGit = new Promise<{ isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }>((resolve) => { resolveSecond = resolve; });
		const git = vi.spyOn(desktopApi, "getGitStatus").mockReturnValueOnce(firstGit as never).mockReturnValueOnce(secondGit as never);
		try {
			const workspace = "/workspace/shared-git-state";
			const firstRefresh = reloadAgentOSState(workspace);
			const secondRefresh = reloadAgentOSState(workspace);
			expect(git).toHaveBeenCalledTimes(2);
			expect(git).toHaveBeenNthCalledWith(1, workspace);
			expect(git).toHaveBeenNthCalledWith(2, workspace);
			resolveSecond({ isRepo: true, branch: "new", ahead: 0, behind: 0, files: [] });
			await secondRefresh;
			resolveFirst({ isRepo: true, branch: "stale", ahead: 0, behind: 0, files: [] });
			await firstRefresh;
			expect(getAgentOSSnapshot().workspaces[workspace]?.gitStatus?.branch).toBe("new");
			expect(getAgentOSSnapshot().workspaces[workspace]?.gitLoading).toBe(false);
			expect(world).toHaveBeenCalledWith(workspace);
			expect(goals).toHaveBeenCalled();
			expect(memories).toHaveBeenCalled();
			expect(cards).toHaveBeenCalled();
			expect(summaries).toHaveBeenCalled();
			expect(events).toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("keeps Git status isolated by workspace even when the slower workspace resolves last", async () => {
		vi.spyOn(desktopApi, "listPersonalGoals").mockResolvedValue({ goals: [] } as never);
		vi.spyOn(desktopApi, "listPersonalMemories").mockResolvedValue({ memories: [] } as never);
		vi.spyOn(desktopApi, "listActionCards").mockResolvedValue({ cards: [] } as never);
		vi.spyOn(desktopApi, "listWorkspaceWorldSummaries").mockResolvedValue([]);
		vi.spyOn(desktopApi, "listRuntimeEvents").mockResolvedValue([]);
		vi.spyOn(desktopApi, "getWorkspaceWorldState").mockResolvedValue(null);
		let resolveA!: (value: { isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }) => void;
		let resolveB!: (value: { isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }) => void;
		const gitA = new Promise<{ isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }>((resolve) => { resolveA = resolve; });
		const gitB = new Promise<{ isRepo: boolean; branch: string; ahead: number; behind: number; files: [] }>((resolve) => { resolveB = resolve; });
		const getGitStatus = vi.spyOn(desktopApi, "getGitStatus").mockReturnValueOnce(gitA as never).mockReturnValueOnce(gitB as never);
		try {
			const refreshA = reloadAgentOSState("/workspace/A");
			const refreshB = reloadAgentOSState("/workspace/B");
			expect(getGitStatus).toHaveBeenNthCalledWith(1, "/workspace/A");
			expect(getGitStatus).toHaveBeenNthCalledWith(2, "/workspace/B");
			resolveB({ isRepo: true, branch: "branch-B", ahead: 0, behind: 0, files: [] });
			await refreshB;
			resolveA({ isRepo: true, branch: "branch-A", ahead: 0, behind: 0, files: [] });
			await refreshA;
			expect(getAgentOSSnapshot().workspaces["/workspace/A"]?.gitStatus?.branch).toBe("branch-A");
			expect(getAgentOSSnapshot().workspaces["/workspace/B"]?.gitStatus?.branch).toBe("branch-B");
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("actionCardPrompt", () => {
	it("prefers the explicit prompt inside the JSON payload", () => {
		expect(actionCardPrompt(card({ payload: JSON.stringify({ prompt: "审查未提交变更" }) }))).toBe(
			"审查未提交变更",
		);
	});

	it("falls back to the summary when the payload has no prompt", () => {
		expect(actionCardPrompt(card())).toBe("检测到 73 个文件有未提交改动，建议审查后再继续");
	});

	it("survives a non-JSON payload", () => {
		expect(actionCardPrompt(card({ payload: "not json" }))).toBe(
			"检测到 73 个文件有未提交改动，建议审查后再继续",
		);
	});
});

describe("buildCausalChain", () => {
	it("builds the chain only from fields the system actually records", () => {
		const chain = buildCausalChain([card()], [run()]);
		expect(chain).toHaveLength(2);
		// 时间倒序：任务运行(13:05) 比卡片(12:12) 新
		expect(chain[0].id).toBe("run-run-1");
		expect(chain[1].id).toBe("card-card-git_uncommitted-abc");

		const fromRun = chain[0];
		expect(fromRun.observed).toBe("任务运行 · succeeded");
		expect(fromRun.understood).toContain("计划调度");
		expect(fromRun.action).toBe("启动执行进程（未记录 PID）");
		expect(fromRun.result).toBe("构建通过");

		const fromCard = chain[1];
		expect(fromCard.observed).toBe("检测到工作区存在未提交变动");
		expect(fromCard.understood).toContain("73 个文件");
		expect(fromCard.pending).toBe(true);
		expect(fromCard.learned).toBeUndefined();
	});

	it("reflects the card's real status instead of a fixed story", () => {
		const acted = buildCausalChain([card({ status: "acted" })])[0];
		expect(acted.pending).toBe(false);
		expect(acted.decision).toContain("统一网关");
		expect(acted.action).toContain("git_uncommitted");

		const dismissed = buildCausalChain([card({ status: "dismissed" })])[0];
		expect(dismissed.action).toBe("未执行任何动作");
		expect(dismissed.result).toContain("已忽略");
	});

	it("surfaces a failed run's error rather than its status", () => {
		const failed = buildCausalChain([], [run({ status: "failed", error: "exit code 1" })])[0];
		expect(failed.result).toBe("失败：exit code 1");
	});

	it("shows execution receipts and uses the receipt timestamp", () => {
		const succeeded = card({
			status: "acted",
			execution: {
				status: "succeeded",
				startedAt: "2026-10-11T12:13:00.000Z",
				finishedAt: "2026-10-11T12:14:00.000Z",
				result: "已创建审查任务",
				tokensUsed: 123,
				durationMs: 456,
			},
		});
		const activity = buildAgentActivity([succeeded]);
		const chain = buildCausalChain([succeeded]);
		expect(activity[0].time).toBe(buildAgentActivity([succeeded])[0].time);
		expect(activity[0].time).not.toBe(buildAgentActivity([card()])[0].time);
		expect(activity[0].detail).toBe("已创建审查任务");
		expect(chain[0].result).toBe("已创建审查任务");

		const running = card({
			status: "running",
			execution: { status: "running", startedAt: "2026-10-11T12:15:00.000Z" },
		});
		expect(buildCausalChain([running])[0].result).toContain("执行中");
	});

	it("surfaces card execution failures without implying dismissal", () => {
		const failed = card({
			status: "failed",
			execution: {
				status: "failed",
				startedAt: "2026-10-11T12:13:00.000Z",
				finishedAt: "2026-10-11T12:14:00.000Z",
				error: "权限不足",
			},
		});
		const [entry] = buildCausalChain([failed]);
		expect(entry.decision).toContain("执行失败");
		expect(entry.result).toBe("失败：权限不足");
		expect(buildAgentActivity([failed])[0].detail).toBe("失败：权限不足");
	});

	it("returns nothing when there is no real activity (no demo fallback)", () => {
		expect(buildCausalChain()).toEqual([]);
		expect(buildCausalChain([], [], 5)).toEqual([]);
	});

	it("honours the limit after sorting by recency", () => {
		const many = [1, 2, 3].map((i) =>
			card({ id: `c${i}`, createdAt: `2026-10-11T1${i}:00:00.000Z` }),
		);
		const chain = buildCausalChain(many, [], 2);
		expect(chain.map((e) => e.id)).toEqual(["card-c3", "card-c2"]);
	});
});
