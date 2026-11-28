import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInstance, RunningTool, TaskRun } from "../../../types";
import type { PersonalGoalRecord } from "../../../lib/app-types";
import type { WorkspaceWorldSummary, WorldEntityRecord } from "../../../api";

const agentState = {
	goals: [] as PersonalGoalRecord[],
	memories: [] as unknown[],
	openCards: [] as unknown[],
	activity: [] as Array<{
		id: string;
		time?: string;
		label: string;
		detail?: string;
	}>,
	workspaceWorldState: null as WorldEntityRecord | null,
	workspaceSummaries: [] as WorkspaceWorldSummary[],
	workspaceWorldLoading: false,
	workspaceWorldError: null as string | null,
	loading: false,
	runtimeSnapshot: {
		daemonRunning: false,
		instances: [],
		tasks: [],
		runs: [] as TaskRun[],
		health: {},
	},
	liveSession: { instanceId: undefined as string | undefined, workspace: undefined as string | undefined, isStreaming: false, runningTools: [] as RunningTool[] },
};
vi.mock("../../../lib/agent-os", () => ({
	useAgentOS: () => ({
		...agentState,
		reload: vi.fn(async () => {}),
		executeCard: vi.fn(async () => ({ success: true, message: "" })),
		dismissCard: vi.fn(async () => true),
	}),
}));

import { NowSurface } from "./now-surface";
import { activeTools, goalPercent, projectGoals, workspaceChangeFacts, workspaceFacts, workspaceSummaryFacts, workspaceSummaryRelations } from "./now-model";
import { draftStore } from "../../../lib/draft-store";

const goal = (
	id: string,
	activeSessionId: string | null,
	progress = 0.5,
): PersonalGoalRecord => ({
	id,
	title: id,
	status: "active",
	priority: 1,
	source: "test",
	progress,
	constraints: [],
	successCriteria: [],
	activeSessionId,
	createdAt: "2025-01-01",
	updatedAt: "2025-01-01",
});
const instance = (
	id: string,
	cwd: string,
	sessionId?: string,
): AgentInstance => ({ id, cwd, sessionId, status: "online", mode: "work" });
const tool = (
	status: RunningTool["status"],
	toolName: string = status,
): RunningTool => ({
	toolCallId: `${toolName}-${status}`,
	toolName,
	status,
	startedAt: 0,
	updatedAt: 0,
});
const baseProps = {
	onNavigate: vi.fn(),
	onSendPrompt: vi.fn(async () => {}),
	onOpenSettings: vi.fn(),
};
function html(
	overrides: Partial<
		typeof baseProps & {
			workspace?: string;
			instanceId?: string;
			gitStatus?: any;
		}
	> = {},
) {
	return renderToStaticMarkup(
		createElement(NowSurface, { ...baseProps, ...overrides }),
	);
}

beforeEach(() => {
	agentState.goals = [];
	agentState.memories = [];
	agentState.openCards = [];
	agentState.activity = [];
	agentState.workspaceWorldState = null;
	agentState.workspaceSummaries = [];
	agentState.workspaceWorldLoading = false;
	agentState.workspaceWorldError = null;
	agentState.loading = false;
	agentState.runtimeSnapshot = {
		daemonRunning: false,
		instances: [],
		tasks: [],
		runs: [],
		health: {},
	};
	agentState.liveSession = { instanceId: undefined, workspace: undefined, isStreaming: false, runningTools: [] };
	draftStore.clearDraft("__today_draft__");
});

describe("Now model contracts", () => {
	it("formats cross-project state and only explains recorded field changes", () => {
		const summary: WorkspaceWorldSummary = {
			workspace: "/projects/repo", displayName: "repo", observedAt: "2026-11-22T00:00:00.000Z", comparedWith: "2026-11-21T23:59:00.000Z",
			attributes: { available: true, isRepository: true, branch: "main", changedFileCount: 4, privateToken: "hidden" },
			changes: [{ attribute: "changedFileCount", from: 1, to: 4 }, { attribute: "privateToken", from: "a", to: "hidden" }],
			relations: [{ predicate: "has_active_session", objectType: "agent_session", count: 2 }],
		};
		expect(workspaceSummaryFacts(summary)).toEqual([
			{ label: "路径", value: "可访问" }, { label: "仓库", value: "Git" }, { label: "分支", value: "main" }, { label: "变更文件", value: "4" },
		]);
		expect(workspaceChangeFacts(summary)).toEqual(["变更文件 1 → 4"]);
		expect(workspaceSummaryRelations(summary)).toEqual(["工作区 → 活动会话（2）"]);
		expect(workspaceSummaryRelations({ ...summary, relations: [{ predicate: "has_active_session", objectType: "agent_session", count: 0 }] })).toEqual([]);
	});

	it("renders only validated, observed workspace facts", () => {
		expect(workspaceFacts({ id: "workspace", entityType: "workspace", attributes: [
			{ attribute: "available", value: true },
			{ attribute: "isRepository", value: true },
			{ attribute: "branch", value: "main" },
			{ attribute: "changedFileCount", value: 4 },
			{ attribute: "activeSessionCount", value: "unknown" },
			{ attribute: "secret", value: "do not render" },
		] })).toEqual([
			{ label: "路径", value: "可访问" },
			{ label: "仓库", value: "Git" },
			{ label: "分支", value: "main" },
			{ label: "变更文件", value: "4" },
		]);
	});

	it("links goals only through an instance id/sessionId in the exact workspace", () => {
		const instances = [
			instance("instance-a", "/repo", "session-a"),
			instance("other-project", "/other", "session-other"),
		];
		const goals = [
			goal("by-instance", "instance-a"),
			goal("by-session", "session-a"),
			goal("wrong-project", "session-other"),
			goal("unknown", "not-connected"),
			goal("missing", null),
		];
		expect(projectGoals(goals, instances, "/repo").map(({ id }) => id)).toEqual(
			["by-instance", "by-session"],
		);
		expect(projectGoals(goals, instances, "/different")).toEqual([]);
	});

	it.each([
		[undefined, undefined],
		[null, undefined],
		[Number.NaN, undefined],
		[Infinity, undefined],
		[-Infinity, undefined],
		[0, 0],
		[1, 100],
		[-0.2, 0],
		[1.7, 100],
		[0.125, 13],
	])("normalizes goal progress %p to %p", (value, expected) =>
		expect(goalPercent(value as number | null | undefined)).toBe(expected),
	);

	it("keeps only running and updating tools active", () => {
		expect(
			activeTools([
				tool("running", "run"),
				tool("updating", "update"),
				tool("completed", "done"),
				tool("failed", "error"),
			]).map((item) => item.toolName),
		).toEqual(["run", "update"]);
	});
});

describe("NowSurface SSR contract", () => {
	it("renders minimalist editorial launcher with centered composer and 2-column summary", () => {
		const output = html({
			workspace: "/repo",
			gitStatus: { isRepo: false, files: [], branch: "" },
		});
		expect(output).toContain("个人助理首页");
		expect(output).toContain("直接输入想推进的事，交给 Aether 拆解并执行。");
		expect(output).toContain("新建项目");
		expect(output).toContain("执行任务");
		expect(output).toContain("开始会话");
		expect(output).toContain("正在进行");
		expect(output).toContain("项目与动态");
		expect(output).toContain("工作区：repo");
	});

	it("shows projects, goals, and live workspace context when data exists", () => {
		agentState.goals = [goal("personal-goal", "elsewhere")];
		agentState.workspaceWorldState = {
			id: "workspace-entity",
			entityType: "workspace",
			lastObservedAt: "2026-11-22T00:00:00.000Z",
			attributes: [
				{ attribute: "available", value: true },
				{ attribute: "isRepository", value: true },
				{ attribute: "branch", value: "main" },
				{ attribute: "changedFileCount", value: 4 },
			],
		};
		const output = html({
			workspace: "/repo",
			gitStatus: {
				isRepo: true,
				branch: "main",
				files: [{ path: "a.ts" }],
				ahead: 1,
				behind: 0,
			},
		});
		expect(output).toContain("personal-goal");
		expect(output).toContain("工作区：repo");
		expect(output).toContain("main");
		expect(output).toContain("1 变更");
		expect(output).toContain("我知道");
		expect(output).toContain("可访问");
		expect(output).toContain("变更文件");
		expect(output).toContain("main");
	});

	it("renders running, queued, and completed tool/run states truthfully", () => {
		agentState.activity = [
			{ id: "ok", time: "10:00", label: "已完成任务", detail: "结果：完成" },
			{ id: "bad", time: "09:59", label: "失败任务", detail: "错误：权限不足" },
		];
		agentState.runtimeSnapshot.runs = [
			{
				id: "run",
				taskId: "build",
				status: "running",
				trigger: "manual",
				createdAt: "2025-01-01",
				startedAt: new Date().toISOString(),
			},
			{
				id: "queued",
				taskId: "deploy",
				status: "queued",
				trigger: "scheduled",
				createdAt: "2025-01-01",
			},
			{
				id: "done",
				taskId: "test",
				status: "succeeded",
				trigger: "manual",
				createdAt: "2025-01-01",
				result: "完成",
			},
		];
		agentState.liveSession = { instanceId: "active", workspace: "/repo", isStreaming: true, runningTools: [
			tool("running", "shell"),
			tool("completed", "old"),
			tool("failed", "bad"),
		] };
		const output = html({
			instanceId: "active",
			workspace: "/repo",
		});
		expect(output).toContain("shell · 执行中");
		expect(output).not.toContain("old ·");
		expect(output).not.toContain("bad ·");
		expect(output).toContain("任务 build");
		expect(output).toContain("任务 deploy");
		expect(output).toContain("排队中 · 尚未开始");
		expect(output).toContain("已完成任务");
		expect(output).not.toContain("任务 test");
	});

	it("does not describe queued-only work as executing", () => {
		agentState.runtimeSnapshot.runs = [{
			id: "queue-only",
			taskId: "waiting",
			status: "queued",
			trigger: "manual",
			createdAt: "2026-10-18T10:00:00Z",
		}];
		const output = html();
		expect(output).toContain("排队中 · 尚未开始");
		expect(output).not.toContain("执行中 · 已运行");
	});

	it("does not leak another conversation's live stream into the selected workspace", () => {
		agentState.liveSession = { instanceId: "conversation-A", workspace: "/repo", isStreaming: true, runningTools: [tool("running", "shell")] };
		const output = html({ instanceId: "conversation-B", workspace: "/repo" });
		expect(output).not.toContain("正在组织回复");
		expect(output).not.toContain("shell · 执行中");
	});

	it("renders recent activity items accurately", () => {
		agentState.activity = [
			{ id: "recent-1", time: "10:00", label: "执行记录", detail: "更新了架构设计" },
		];
		const output = html();
		expect(output).toContain("执行记录");
		expect(output).toContain("近期动态");
	});

	it("keeps SSR markup wired to navigation and input prompt", () => {
		const output = html({ workspace: "/repo" });
		expect(output).toContain("新建项目");
		expect(output).toContain("执行任务");
		expect(output).toContain("开始会话");
		expect(output).toContain("今日快捷导航");
		expect(output).toContain('aria-label="发送指令"');
	});
});

describe("Now workbench CSS structural contract", () => {
	it("locks responsive grid and flex overflow safeguards", async () => {
		const css = await (
			await import("node:fs/promises")
		).readFile(new URL("./now-workbench.css", import.meta.url), "utf8");
		expect(css).toContain("container: today / inline-size");
		expect(css).toMatch(
			/@container today \(max-width: 980px\)[\s\S]*?\.now-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/,
		);
		expect(css).toMatch(
			/\.now-workbench\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*hidden/,
		);
		expect(css).toMatch(
			/\.now-scroll\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/,
		);
		expect(css).toMatch(/\.now-search-pill input\s*\{[^}]*min-width:\s*0/);
	});
});
