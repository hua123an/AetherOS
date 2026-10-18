import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInstance, RunningTool, TaskRun } from "../../../types";
import type { PersonalGoalRecord } from "../../../lib/app-types";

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
	loading: false,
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
import { activeTools, goalPercent, projectGoals } from "./now-model";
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
	instances: [] as AgentInstance[],
	taskRuns: [] as TaskRun[],
	runningTools: [] as RunningTool[],
};
function html(
	overrides: Partial<
		typeof baseProps & {
			workspace?: string;
			gitStatus?: any;
			isStreaming?: boolean;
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
	agentState.loading = false;
	draftStore.clearDraft("__today_draft__");
});

describe("Now model contracts", () => {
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
	it("renders truthful empty state without implying background observation", () => {
		const output = html({
			workspace: "/repo",
			gitStatus: { isRepo: false, files: [], branch: "" },
		});
		expect(output).toContain("当前目录不是 Git 仓库");
		expect(output).toContain("没有正在执行的任务。你可以随时交代下一步。");
		expect(output).not.toContain("后台观察");
		expect(output).toContain("当前项目尚未关联目标");
	});

	it("distinguishes Git and non-Git status and renders an unlinked goal disclosure", () => {
		agentState.goals = [goal("unlinked", "elsewhere")];
		const nonGit = html({
			workspace: "/repo",
			gitStatus: { isRepo: false, files: [], branch: "" },
		});
		const git = html({
			workspace: "/repo",
			gitStatus: {
				isRepo: true,
				branch: "main",
				files: [{ path: "a.ts" }],
				ahead: 1,
				behind: 0,
			},
		});
		expect(nonGit).toContain("当前目录不是 Git 仓库");
		expect(git).toContain("main · 1 个文件有变更 · 领先 1");
		expect(git).toContain("其他个人目标");
		expect(git).toContain("未关联当前项目");
	});

	it("renders running, queued, and completed tool/run states truthfully", () => {
		agentState.activity = [
			{ id: "ok", time: "10:00", label: "已完成任务", detail: "结果：完成" },
			{ id: "bad", time: "09:59", label: "失败任务", detail: "错误：权限不足" },
		];
		const output = html({
			workspace: "/repo",
			runningTools: [
				tool("running", "shell"),
				tool("completed", "old"),
				tool("failed", "bad"),
			],
			taskRuns: [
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
			],
		});
		expect(output).toContain("shell · 执行中");
		expect(output).not.toContain("old ·");
		expect(output).not.toContain("bad ·");
		expect(output).toContain("任务 build");
		expect(output).toContain("任务 deploy");
		expect(output).toContain("排队中 · 尚未开始");
		expect(output).toContain("已完成任务");
		expect(output).toContain("错误：权限不足");
		expect(output).not.toContain("任务 test");
	});

	it("does not describe queued-only work as executing", () => {
		const output = html({
			taskRuns: [
				{
					id: "queue-only",
					taskId: "waiting",
					status: "queued",
					trigger: "manual",
					createdAt: "2026-10-18T10:00:00Z",
				},
			],
		});
		expect(output).toContain("有任务排队");
		expect(output).not.toContain("正在处理");
		expect(output).toContain("排队中 · 尚未开始");
	});

	it("keeps full long explanations available behind an explicit disclosure", () => {
		const detail = "真实长回执".repeat(100);
		agentState.activity = [
			{ id: "long-receipt", time: "10:00", label: "执行记录", detail },
		];
		const output = html();
		expect(output).toContain("查看完整说明");
		expect(output).toContain(detail);
		expect(output).toContain("最近活动");
		expect(output).not.toContain("最近回执");
	});

	it("keeps SSR markup wired to navigation and draft-only shortcut language", () => {
		const output = html({ workspace: "/repo" });
		expect(output).toContain("一起梳理下一步");
		expect(output).toContain("填入下方，确认后再发送");
		expect(output).toContain("打开对话");
		expect(output).toContain("今日快捷导航");
		expect(output).toContain('aria-label="发送指令"');
	});
});

describe("Now workbench CSS structural contract", () => {
	it("locks responsive single-column and flex overflow safeguards (not browser geometry)", async () => {
		const css = await (
			await import("node:fs/promises")
		).readFile(new URL("./now-workbench.css", import.meta.url), "utf8");
		expect(css).toContain("container: today / inline-size");
		expect(css).toMatch(
			/@container today \(max-width: 680px\)[\s\S]*?\.now-columns\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/,
		);
		expect(css).toMatch(
			/\.now-workbench\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*hidden/,
		);
		expect(css).toMatch(
			/\.now-scroll\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/,
		);
		expect(css).toMatch(/\.now-input-row input\s*\{[^}]*min-width:\s*0/);
	});
});
