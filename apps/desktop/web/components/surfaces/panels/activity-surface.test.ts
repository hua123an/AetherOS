import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActivitySurface } from "./activity-surface";
import type { TaskRun } from "../../../types";

const noop = () => {};

describe("ActivitySurface causal timeline", () => {
	it("renders the real chain, never the old hardcoded demo events", () => {
		const html = renderToStaticMarkup(createElement(ActivitySurface, { onRefresh: noop }));
		expect(html).toContain("Agent Causal Chain");
		// 旧演示数据（写死的三条因果事件）必须彻底消失
		expect(html).not.toContain("溯源完整");
		expect(html).not.toContain("第三方模型独立评审机制被调用");
		expect(html).not.toContain("22:45");
	});

	it("renders a real task run as a causal entry", () => {
		const run: TaskRun = {
			id: "r1",
			taskId: "task-9",
			status: "succeeded",
			trigger: "scheduled",
			createdAt: "2026-10-11T13:00:00.000Z",
			result: "构建通过",
		};
		const html = renderToStaticMarkup(
			createElement(ActivitySurface, { onRefresh: noop, taskRuns: [run] }),
		);
		expect(html).toContain("任务运行 · succeeded");
		expect(html).toContain("构建通过");
		expect(html).toContain("✓ 已记录");
		// 系统没有沉淀学习结论的那一步要如实标注，而不是编一句话
			expect(html).toContain("未记录（系统暂不按事件沉淀学习结论）");
		});

		it("uses all runs for the activity overview even when the selected-task list is filtered", () => {
			const selectedRun: TaskRun = {
				id: "selected-run", taskId: "selected-task", status: "running", trigger: "manual",
				createdAt: "2026-10-11T13:00:00.000Z",
			};
			const otherRun: TaskRun = {
				id: "other-run", taskId: "other-task", status: "failed", trigger: "scheduled",
				createdAt: "2026-10-11T14:00:00.000Z", error: "网络错误",
			};
			const html = renderToStaticMarkup(
				createElement(ActivitySurface, {
					onRefresh: noop, taskRuns: [selectedRun], allTaskRuns: [selectedRun, otherRun],
				}),
			);
			expect(html).toContain("任务 selected-task");
			expect(html).toContain("任务 other-task");
		});

		it("shows all activity runs when no task is selected", () => {
			const allRuns: TaskRun[] = [
				{ id: "run-a", taskId: "task-a", status: "succeeded", trigger: "scheduled", createdAt: "2026-10-11T13:00:00.000Z" },
				{ id: "run-b", taskId: "task-b", status: "running", trigger: "manual", createdAt: "2026-10-11T14:00:00.000Z" },
			];
			const html = renderToStaticMarkup(
				createElement(ActivitySurface, { onRefresh: noop, taskRuns: [], allTaskRuns: allRuns }),
			);
			expect(html).toContain("任务 task-a");
			expect(html).toContain("任务 task-b");
		});
	});

	it("keeps multi-line result receipts readable", () => {
		const source = readFileSync(new URL("./activity-surface.tsx", import.meta.url), "utf8");
		expect(source).toContain('whiteSpace: "pre-wrap"');
		expect(source).toContain('overflowWrap: "anywhere"');
	});


describe("App activity/task data wiring", () => {
it("passes all snapshot runs only to the activity overview and keeps task detail filtered", () => {
const app = readFileSync(new URL("../../../App.tsx", import.meta.url), "utf8");
expect(app).toMatch(/<ActivitySurface[\s\S]*?allTaskRuns=\{snapshot\.runs\}/);
expect(app).toMatch(/<TasksSurface[\s\S]*?taskRuns=\{taskRuns\}/);
expect(app).toMatch(/const taskRuns = \(selectedTaskId[\s\S]*?snapshot\.runs\.filter/);
});
});
