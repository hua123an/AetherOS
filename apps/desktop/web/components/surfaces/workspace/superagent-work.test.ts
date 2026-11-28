import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyCachedInboxProgress, applyInboxProgress, CurrentConversationWorkProgress, mergeInboxSnapshot, SuperagentInboxTicketRow } from "./superagent-inbox";
import { SuperagentWork, shouldShowWorkReceipt, workIsActive, workReceiptStatus, workReceipt, workProgress, workProgressLabel, workReceiptHeading, workAreaModeMessage, latestWorkProgress, applyWorkProgress, reconcileWorkReceipt, shouldAcceptWorkEvent, cacheWorkProgress, takeWorkProgress, type WorkProgress } from "./superagent-work";

describe("SuperAgent workspace controls", () => {
	it("keeps a stopped ticket terminal when late events arrive and allows another ticket", () => {
		const stopped = { ticketId: "ticket", status: "stopped" };
		for (const status of ["running", "queued", "failed", "waiting_for_person"]) expect(reconcileWorkReceipt(stopped, { ticketId: "ticket", status })).toBe(stopped);
		expect(reconcileWorkReceipt(stopped, { ticketId: "new-ticket", status: "running" }).status).toBe("running");
		expect(reconcileWorkReceipt({ ticketId: "ticket", status: "running" }, stopped)).toBe(stopped);
	});
	it("accepts progress keyed to the worker ticket but filters other worker events", () => {
		const progress = { type: "superagent_progress", ticketId: "ticket-1", progress: { phase: "执行工具", message: "bash", status: "running" } };
		expect(shouldAcceptWorkEvent("superagent-worker-ticket-1", "conversation-1", progress)).toBe(true);
		expect(shouldAcceptWorkEvent("superagent-worker-ticket-1", "conversation-1", { type: "message_update" })).toBe(false);
		expect(shouldAcceptWorkEvent("conversation-1", "conversation-1", { type: "message_update" })).toBe(true);
	});
	it("ignores stale or unversioned notifications after a newer durable revision", () => {
        const current={ticketId:"t",status:"waiting_for_person",sequence:12};
        expect(reconcileWorkReceipt(current,{ticketId:"t",status:"running",sequence:11})).toBe(current);
        expect(reconcileWorkReceipt(current,{ticketId:"t",status:"running"})).toBe(current);
        expect(reconcileWorkReceipt(current,{ticketId:"t",status:"in_review",sequence:13}).status).toBe("in_review");
    });
	it("retains fast worker progress until its ticket receipt arrives", () => {
		const progress = workProgress({ phase: "执行工具", message: "正在执行：bash", status: "running", updatedAt: "now" });
		expect(progress).toEqual({ phase: "执行工具", message: "正在执行：bash", status: "running", updatedAt: "now" });
		expect(workProgress({ phase: "执行工具", message: 42, status: "running" })).toBeUndefined();
		const receipt = { ticketId: "t", status: "queued" };
		expect(applyWorkProgress(undefined, "t", progress!)).toBeUndefined();
		expect(applyWorkProgress(receipt, "other", progress!)).toBe(receipt);
		expect(applyWorkProgress(receipt, "t", progress!)).toEqual({ ...receipt, progress });
		const withProgress = { ...receipt, progress: progress! };
		expect(reconcileWorkReceipt(withProgress, { ticketId: "t", status: "running" })).toEqual({ ...withProgress, status: "running" });
		const older = { ...progress!, updatedAt: "2026-11-04T00:00:00Z" };
		const newer = { ...progress!, message: "completed", updatedAt: "2026-11-04T00:00:01Z" };
		const latest = { ...progress!, updatedAt: "2026-11-04T00:00:02Z" };
		expect(latestWorkProgress(newer, older)).toBe(newer);
		expect(latestWorkProgress(newer, { ...progress!, message: "bad timestamp", updatedAt: "not-a-date" })).toBe(newer);
		expect(latestWorkProgress(newer, { ...progress!, message: "missing timestamp", updatedAt: undefined })).toBe(newer);
		expect(latestWorkProgress(older, { ...progress!, message: "valid timestamp", updatedAt: "2026-11-04T00:00:03Z" })?.message).toBe("valid timestamp");
		expect(applyWorkProgress({ ...receipt, progress: latest }, "t", older)?.progress).toBe(latest);
	});
	it("keeps the delegated worker phase visible in the active task heading", () => {
		expect(workReceiptHeading("running", { phase: "执行工具", message: "正在执行：bash", status: "running" }))
			.toBe("SuperAgent · 执行中 · 执行工具：正在执行：bash");
		expect(workReceiptHeading("running")).toBe("SuperAgent · 执行中 · 正在同步进度");
		expect(workReceiptHeading("failed")).toBe("SuperAgent · 执行失败");
	});
	it("shows the actual workspace isolation mode before delegation", () => {
		expect(workAreaModeMessage(true)).toContain("独立 worktree");
		expect(workAreaModeMessage(false)).toContain("没有 Git 回滚");
		const html = renderToStaticMarkup(createElement(SuperagentWork, { draft: "fix issue", isGitRepo: false, onSubmitted: () => {} }));
		expect(html).toContain("当前目录不是 Git 仓库：任务会直接修改此目录，且没有 Git 回滚。");
		expect(html).toContain("is-direct");
	});
	it("replays a progress event that arrives before the chat receipt", () => {
		const cache = new Map<string, WorkProgress>();
		const eventProgress = { phase: "准备工作区", message: "正在准备 Worker", status: "running", updatedAt: "2026-11-06T01:00:00Z" };
		cacheWorkProgress(cache, "ticket", eventProgress);
		const receipt = { ticketId: "ticket", status: "running", progress: takeWorkProgress(cache, "ticket") };
		const html = renderToStaticMarkup(createElement(CurrentConversationWorkProgress, { currentWork: receipt }));
		expect(html).toContain("准备工作区</strong> · 正在准备 Worker");
		expect(cache.has("ticket")).toBe(false);
	});
	it("keeps queued and running tickets stoppable until a terminal receipt", () => {
	for (const status of ["queued", "pending", "open", "dispatching", "running"]) expect(workIsActive(status)).toBe(true);
		for (const status of ["stopped", "waiting_for_person", "failed", "ended"]) expect(workIsActive(status)).toBe(false);
	});
	it("keeps a dismissed receipt hidden during snapshot polling but allows a new ticket", () => {
		expect(shouldShowWorkReceipt("ticket", "ticket")).toBe(false);
		expect(shouldShowWorkReceipt("next-ticket", "ticket")).toBe(true);
		expect(shouldShowWorkReceipt("ticket")).toBe(true);
	});
	it("uses assignment state when restoring the chat task card", () => {
		expect(workReceiptStatus("open", "pending")).toBe("queued");
		expect(workReceiptStatus("open", "dispatching")).toBe("dispatching");
		expect(workReceiptStatus("open", "running")).toBe("running");
		expect(workReceiptStatus("stopped", "running")).toBe("stopped");
		expect(workReceiptStatus("open", "failed", "worker failed")).toBe("failed");
	});
	it("shows an honest status when an active ticket has no stage progress yet", () => {
		expect(workProgressLabel(undefined, "open", "running")).toBe("Worker 正在运行，阶段进度尚未同步");
		expect(workProgressLabel(undefined, "running")).toBe("任务正在执行，阶段进度尚未同步");
		expect(workProgressLabel(undefined, "running", "claimed")).toBe("Worker 正在运行，等待最新阶段进度");
		expect(workProgressLabel(undefined, "open", "dispatching")).toBe("Worker 正在分配，准备执行");
		expect(workProgressLabel(undefined, "open", "dispatching")).toBe("Worker 正在分配，准备执行");
		expect(workProgressLabel(undefined, "queued", "pending")).toBe("任务已受理，等待 Worker 阶段进度");
		expect(workProgressLabel({ phase: "执行完成", message: "上一轮完成", status: "completed" }, "open", "dispatching"))
			.toBe("Worker 正在分配，准备执行");
		expect(workProgressLabel({ phase: "执行完成", message: "已完成", status: "completed" }, "waiting_for_person", "waiting"))
			.toBe("执行完成 · 已完成");
		expect(workProgressLabel({ phase: "执行工具", message: "正在执行：bash", status: "running" }, "open", "running"))
			.toBe("执行工具 · 正在执行：bash");
		expect(workProgressLabel(undefined, "ended", "ended")).toBeUndefined();
	});
	it("rejects incomplete receipts and preserves failure evidence", () => {
		expect(workReceipt({ status: "running" })).toBeUndefined();
		expect(workReceipt({ ticketId: "ticket", status: "failed", error: "worker interrupted", cwd: 42 })).toEqual({ ticketId: "ticket", status: "failed", error: "worker interrupted", cwd: undefined, report: undefined, sequence: undefined });
	});
	it("renders an explicit delegation action and requires a selected workspace", () => {
		const html = renderToStaticMarkup(createElement(SuperagentWork, { draft: "fix issue", onSubmitted: () => {} }));
		expect(html).toContain("委派给 SuperAgent");
		expect(html).toContain("Git 项目使用独立 worktree；非 Git 目录会直接修改当前工作区");
		expect(html).toContain("disabled");
	});
});

describe("task inbox", () => {
    it("keeps the active conversation's worker phase visible inside the expanded inbox", () => {
        const html = renderToStaticMarkup(createElement(CurrentConversationWorkProgress, {
            currentWork: { status: "running", cwd: "/workspace", progress: { phase: "执行工具", message: "正在执行：bash", status: "running" } },
            onStop: () => {},
        }));
        expect(html).toContain("当前对话任务 · 执行中");
        expect(html).toContain("执行工具</strong> · 正在执行：bash");
        expect(html).toContain("停止任务");
    });

    it("shows an explicit waiting status until the worker reports a phase", () => {
        const html = renderToStaticMarkup(createElement(CurrentConversationWorkProgress, {
            currentWork: { status: "running" },
        }));
        expect(html).toContain("Worker 正在运行，阶段进度尚未同步");
        expect(html).toContain('role="status"');
    });

    it("keeps progress and stop available while a worker is dispatching", () => {
        const html = renderToStaticMarkup(createElement(CurrentConversationWorkProgress, {
            currentWork: { status: "dispatching", progress: { phase: "分配工作区", message: "正在准备 Worker", status: "running" } },
            onStop: () => {},
        }));
        expect(html).toContain("分配工作区</strong> · 正在准备 Worker");
        expect(html).toContain("停止任务");
    });

    it("does not let a delayed progress event overwrite a newer snapshot", () => {
        const row = { ticket: { id: "t" }, progress: { phase: "执行工具", message: "新进度", status: "running", updatedAt: "2026-11-05T04:30:00Z" } };
        const rows = [row];
        expect(applyInboxProgress(rows, "t", { phase: "模型处理中", message: "旧进度", status: "running", updatedAt: "2026-11-05T04:29:00Z" })[0]).toBe(row);
        expect(applyInboxProgress(rows, "t", { phase: "错误", message: 42, status: "running" })).toBe(rows);
    });

    it("keeps a live progress event when an older inbox snapshot finishes afterward", () => {
        const live = { ticket: { id: "t" }, progress: { phase: "执行工具", message: "正在执行：bash", status: "running", updatedAt: "2026-11-05T04:30:00Z" } };
        const staleSnapshot = { ticket: { id: "t" }, progress: { phase: "模型处理中", message: "模型开始处理", status: "running", updatedAt: "2026-11-05T04:29:00Z" } };
        expect(mergeInboxSnapshot([live], [staleSnapshot])[0].progress).toBe(live.progress);
    });

    it("replays progress received before the new ticket appears in the inbox snapshot", () => {
        const progress = { phase: "执行工具", message: "正在执行：bash", status: "running", updatedAt: "2026-11-05T04:30:00Z" };
        const cached = new Map([["new-ticket", progress]]);
        const snapshot = [{ ticket: { id: "new-ticket" }, progress: null }];
        expect(applyCachedInboxProgress(snapshot, cached)[0].progress).toBe(progress);
    });

    it("renders a status line on an active ticket when no progress snapshot exists", () => {
        const html = renderToStaticMarkup(createElement(SuperagentInboxTicketRow, {
            title: "Inspect task", source: "desktop", stateLabel: "执行中",
            ticketState: "open", assignmentState: "running", selected: false, onSelect: () => {},
        }));
        expect(html).toContain("Worker 正在运行，阶段进度尚未同步");
        expect(html).toContain('role="status"');
    });

    it("renders the actual worker phase once its progress snapshot arrives", () => {
        const html = renderToStaticMarkup(createElement(SuperagentInboxTicketRow, {
            title: "Inspect task", source: "desktop", stateLabel: "执行中",
            ticketState: "open", assignmentState: "running", progress: { phase: "执行工具", message: "正在执行：bash", status: "running" },
            selected: false, onSelect: () => {},
        }));
        expect(html).toContain("执行工具 · 正在执行：bash");
    });

    it("renders the durable work inbox alongside delegation", () => {
        const html = renderToStaticMarkup(createElement(SuperagentWork, { draft: "review", onSubmitted: () => {} }));
        expect(html).toContain("任务收件箱");
        expect(html).toContain("aria-expanded=\"false\"");
    });
});
