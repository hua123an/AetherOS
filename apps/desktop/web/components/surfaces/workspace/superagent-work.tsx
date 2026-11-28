import { useEffect, useRef, useState } from "react";
import { desktopApi } from "../../../api";
import { SuperagentInbox } from "./superagent-inbox";

export interface WorkReceipt {
	ticketId: string;
	status: string;
	cwd?: string;
	report?: string;
	error?: string;
	assignmentState?: string;
	progress?: WorkProgress;
	sequence?: number;
}

export interface WorkProgress {
	phase: string;
	message: string;
	status: string;
	updatedAt?: string;
}

export function workIsActive(status: string): boolean {
	return status === "open" || status === "pending" || status === "queued" || status === "dispatching" || status === "running";
}

export function shouldShowWorkReceipt(ticketId: string, dismissedTicketId?: string): boolean {
	return ticketId.length > 0 && ticketId !== dismissedTicketId;
}

export function workReceiptStatus(ticketState: string, assignmentState?: string, error?: string | null): string {
	if (error || assignmentState === "failed") return "failed";
	if (ticketState === "stopped") return "stopped";
	if (assignmentState === "running" || assignmentState === "dispatching") return assignmentState;
	if (assignmentState === "pending") return "queued";
	return ticketState === "open" ? "running" : ticketState;
}

export function latestWorkProgress(current?: WorkProgress, incoming?: WorkProgress): WorkProgress | undefined {
	if (!current) return incoming;
	if (!incoming) return current;
	const currentTime = current.updatedAt ? Date.parse(current.updatedAt) : Number.NaN;
	const incomingTime = incoming.updatedAt ? Date.parse(incoming.updatedAt) : Number.NaN;
	if (Number.isFinite(currentTime) && !Number.isFinite(incomingTime)) return current;
	if (Number.isFinite(currentTime) && Number.isFinite(incomingTime)) return incomingTime > currentTime ? incoming : current;
	if (!Number.isFinite(currentTime) && Number.isFinite(incomingTime)) return incoming;
	return incoming;
}

export function reconcileWorkReceipt(current: WorkReceipt | undefined, next: WorkReceipt): WorkReceipt {
	if (current?.ticketId === next.ticketId && (current.status === "stopped" || (current.sequence !== undefined && (next.sequence === undefined || next.sequence < current.sequence)))) return current;
	const progress = current?.ticketId === next.ticketId ? latestWorkProgress(current.progress, next.progress) : next.progress;
	return progress !== next.progress
		? { ...next, progress }
		: next;
}

export function workProgress(value: unknown): WorkProgress | undefined {
	if (!value || typeof value !== "object") return;
	const progress = value as Record<string, unknown>;
	if (typeof progress.phase !== "string" || typeof progress.message !== "string" || typeof progress.status !== "string") return;
	return {
		phase: progress.phase,
		message: progress.message,
		status: progress.status,
		updatedAt: typeof progress.updatedAt === "string" ? progress.updatedAt : undefined,
	};
}

export function shouldAcceptWorkEvent(instanceId: string, sessionId: string | undefined, event: unknown): boolean {
	if (instanceId === sessionId) return true;
	if (!event || typeof event !== "object") return false;
	const value = event as Record<string, unknown>;
	return value.type === "superagent_progress" && typeof value.ticketId === "string" && workProgress(value.progress) !== undefined;
}

export function workProgressLabel(progress: WorkProgress | undefined, ticketState: string, assignmentState?: string): string | undefined {
	const assignmentActive = assignmentState === "pending" || assignmentState === "dispatching" || assignmentState === "running";
	const ticketActive = ticketState === "open" || ticketState === "pending" || ticketState === "queued" || ticketState === "running";
	const progressIsPreviousAttempt = Boolean(progress && (assignmentActive || (ticketActive && !assignmentState)) &&
		["completed", "failed", "stopped"].includes(progress.status));
	if (progress && !progressIsPreviousAttempt) return `${progress.phase} · ${progress.message}`;
	if (assignmentState === "running") return "Worker 正在运行，阶段进度尚未同步";
	if (assignmentState === "dispatching") return "Worker 正在分配，准备执行";
	if (ticketState === "running" && !assignmentState) return "任务正在执行，阶段进度尚未同步";
	if (ticketState === "open" || ticketState === "pending" || ticketState === "queued") {
		return assignmentState && assignmentState !== "pending"
			? "Worker 正在运行，等待最新阶段进度"
			: "任务已受理，等待 Worker 阶段进度";
	}
	// Ticket and assignment states can briefly disagree while the coordinator
	// dispatches or retries a worker. Keep a live status visible for every active
	// ticket even when its assignment state is new or not recognized here.
	if (ticketActive) return "Worker 正在运行，等待最新阶段进度";
	return undefined;
}

export function workReceiptHeading(status: string, progress?: WorkProgress): string {
	const label = status === "running" ? "执行中" : workIsActive(status) ? "排队中" : status === "stopped" ? "已停止" : status === "failed" ? "执行失败" : status === "ended" ? "已结束" : "待你审查";
	if (!workIsActive(status)) return `SuperAgent · ${label}`;
	return `SuperAgent · ${label} · ${progress ? `${progress.phase}：${progress.message}` : "正在同步进度"}`;
}

export function workAreaModeMessage(isGitRepo?: boolean): string {
	if (isGitRepo === true) return "当前 Git 仓库将用独立 worktree 执行，原工作目录不会直接修改。";
	if (isGitRepo === false) return "当前目录不是 Git 仓库：任务会直接修改此目录，且没有 Git 回滚。";
	return "Git 项目使用独立 worktree；非 Git 目录会直接修改当前工作区。";
}

export function applyWorkProgress(current: WorkReceipt | undefined, ticketId: string, progress: WorkProgress): WorkReceipt | undefined {
	return current?.ticketId === ticketId ? { ...current, progress: latestWorkProgress(current.progress, progress) } : current;
}

export function cacheWorkProgress(cache: Map<string, WorkProgress>, ticketId: string, incoming: WorkProgress): WorkProgress {
	const latest = latestWorkProgress(cache.get(ticketId), incoming)!;
	cache.set(ticketId, latest);
	if (cache.size > 16) {
		const oldest = cache.keys().next().value;
		if (oldest) cache.delete(oldest);
	}
	return latest;
}

export function takeWorkProgress(cache: Map<string, WorkProgress>, ticketId: string, durable?: WorkProgress): WorkProgress | undefined {
	const latest = latestWorkProgress(durable, cache.get(ticketId));
	cache.delete(ticketId);
	return latest;
}

export function workReceipt(value: Record<string, unknown>): WorkReceipt | undefined {
	if (typeof value.ticketId !== "string" || typeof value.status !== "string") return;
	const string = (key: string) => typeof value[key] === "string" ? value[key] as string : undefined;
	return { ticketId: value.ticketId, status: value.status, cwd: string("cwd"), report: string("report"), error: string("error"), sequence: typeof value.sequence === "number" ? value.sequence : undefined };
}

export function SuperagentWork({ sessionId, cwd, draft, disabled, isGitRepo, onSubmitted }: {
	sessionId?: string; cwd?: string; draft: string; disabled?: boolean; isGitRepo?: boolean; onSubmitted(text: string): void;
}) {
	const [receipt, setReceipt] = useState<WorkReceipt>();
	const [inboxOpen, setInboxOpen] = useState(false);
	// The strip costs one 22px pill when idle: delegation is a deliberate act, not a permanent toolbar.
	const [expanded, setExpanded] = useState(false);
	const [inboxSummary, setInboxSummary] = useState<{ total: number; attention: number }>({ total: 0, attention: 0 });
	const receiptRef = useRef(receipt);
	receiptRef.current = receipt;
	const [submitting, setSubmitting] = useState(false);
	const [profileId, setProfileId] = useState<"coding" | "review">("coding");
	const [profiles, setProfiles] = useState<Array<{ id: "coding" | "review"; label: string; instruction: string }>>([
		{ id: "coding", label: "编码实施", instruction: "Implement the requested change in the isolated Git worktree. Inspect relevant files, make the changes, and report what changed. Do not merge or modify the base checkout." },
		{ id: "review", label: "只读审查", instruction: "Review the repository in read-only mode. Identify concrete defects, risks, and missing tests. Do not edit files, run commands, or claim that changes were made." },
	]);
	const [profileDrafts, setProfileDrafts] = useState(profiles);
	const [savingProfiles, setSavingProfiles] = useState(false);
	const [notice, setNotice] = useState<string>();
	const [input, setInput] = useState<{ state: string; result?: string; body?: string }>();
	const inputRevision = useRef(0);
	const retryInput = useRef<{ text: string; ticketId: string; id: string } | undefined>(undefined);
	const revision = useRef(0);
	const sequences = useRef(new Map<string, number>());
	const pendingProgress = useRef(new Map<string, WorkProgress>());
	const dismissedReceiptId = useRef<string | undefined>(undefined);
	useEffect(() => {
		let active = true;
		void desktopApi.listSuperagentWorkerProfiles().then(({ profiles: loaded }) => {
			if (!active || !Array.isArray(loaded)) return;
			setProfiles(loaded);
			setProfileDrafts(loaded.map((profile) => ({ ...profile })));
		}).catch((error) => console.warn("Unable to load worker profiles:", error));
		return () => { active = false; };
	}, []);
	const saveProfiles = async () => {
		setSavingProfiles(true);
		try {
			const config = Object.fromEntries(profileDrafts.map(({ id, label, instruction }) => [id, { label, instruction }])) as Partial<Record<"coding" | "review", { label: string; instruction: string }>>;
			const saved = await desktopApi.saveSuperagentWorkerProfiles(config);
			setProfiles(saved.profiles);
			setProfileDrafts(saved.profiles.map((profile) => ({ ...profile })));
			setNotice("Worker Profile 名称和角色指令已保存。权限与执行预算仍由系统控制。");
		} catch (error) { setNotice(String(error instanceof Error ? error.message : error)); }
		finally { setSavingProfiles(false); }
	};
	useEffect(() => {
		let active = true;
		const version = ++revision.current;
		setReceipt(undefined);
		setNotice(undefined);
		setInput(undefined);
		retryInput.current = undefined;
		pendingProgress.current.clear();
		const dismissedKey = sessionId ? `aether.superagent.dismissed.${sessionId}` : undefined;
		dismissedReceiptId.current = dismissedKey && typeof window !== "undefined"
			? window.sessionStorage.getItem(dismissedKey) ?? undefined
			: undefined;
		const inputVersion = ++inputRevision.current;
		const unlisten = desktopApi.onConversationEvent(({ instanceId, event }) => {
			if (!active || !event || typeof event !== "object") return;
			const value = event as Record<string, unknown>;
			// Progress is keyed by its durable ticket id. Accept it even if the
			// event bridge labels it with the worker instance instead of the parent
			// conversation; the ticket id check below prevents cross-task updates.
			if (value.type === "superagent_progress" && typeof value.ticketId === "string" && value.progress && typeof value.progress === "object") {
				if (value.ticketId === dismissedReceiptId.current) return;
				const progress = workProgress(value.progress);
				if (!progress) return;
				pendingProgress.current.set(value.ticketId, latestWorkProgress(pendingProgress.current.get(value.ticketId), progress)!);
				if (pendingProgress.current.size > 16) {
					const oldest = pendingProgress.current.keys().next().value;
					if (oldest) pendingProgress.current.delete(oldest);
				}
				setReceipt(current => applyWorkProgress(current, value.ticketId as string, progress));
				return;
			}
			if (!shouldAcceptWorkEvent(instanceId, sessionId, value)) return;
			if (typeof value.notificationId === "number" && sessionId) void desktopApi.ackSuperagentNotification(value.notificationId, sessionId).catch(() => {});
			if (typeof value.sequence === "number" && typeof value.ticketId === "string") {
				if (value.sequence <= (sequences.current.get(value.ticketId) ?? 0)) return;
				sequences.current.set(value.ticketId,value.sequence);
			}
			if (value.type === "superagent_input_updated" && typeof value.status === "string") {
				if (receiptRef.current && receiptRef.current.ticketId !== value.ticketId) return;
				inputRevision.current += 1;
				setInput(current => current?.state === "stopped" ? current : { state: value.status as string, result: typeof value.message === "string" ? value.message : undefined, body: typeof value.body === "string" ? value.body : undefined });
				return;
			}
			if (value.type !== "superagent_ticket_updated") return;
			const next = workReceipt(value);
			if (next) {
				if (next.ticketId === dismissedReceiptId.current) return;
				if (dismissedReceiptId.current && next.ticketId !== dismissedReceiptId.current) {
					dismissedReceiptId.current = undefined;
					if (dismissedKey && typeof window !== "undefined") window.sessionStorage.removeItem(dismissedKey);
				}
				revision.current += 1;
				const progress = pendingProgress.current.get(next.ticketId);
				setReceipt(current => {
					const reconciled = reconcileWorkReceipt(current, next);
					return progress ? applyWorkProgress(reconciled, next.ticketId, progress) : reconciled;
				});
				if (next.status === "stopped") setInput(current => current && (current.state === "pending" || current.state === "dispatching") ? { ...current, state: "stopped", result: undefined } : current);
			}
		});
		if (sessionId) void desktopApi.listSuperagentTickets().then(({ tickets }) => {
			if (!active || revision.current !== version) return;
			const row = tickets.find(({ ticket }) => ticket.threadId === sessionId);
			if (!row) return;
			if (row.ticket.id === dismissedReceiptId.current) return;
			sequences.current.set(row.ticket.id,Math.max(sequences.current.get(row.ticket.id) ?? 0,row.revision ?? 0));
			const latestInput = row.inputs?.at(-1);
			if (latestInput && inputRevision.current === inputVersion) setInput({ state: latestInput.state, result: latestInput.result ?? undefined, body: latestInput.body });
			const assignmentState = row.assignment?.state ?? row.ticket.assignmentState;
			const restored = { ticketId: row.ticket.id, sequence: row.revision,
				status: workReceiptStatus(row.ticket.state, assignmentState, row.error),
				cwd: row.assignment?.cwd ?? row.ticket.cwd,
				report: row.assignment?.state === "failed" ? undefined : row.assignment?.report,
				error: row.error ?? (row.assignment?.state === "failed" ? row.assignment.report : undefined),
				assignmentState,
				progress: latestWorkProgress(workProgress(row.progress), pendingProgress.current.get(row.ticket.id)) } satisfies WorkReceipt;
			pendingProgress.current.delete(row.ticket.id);
			setReceipt(current => reconcileWorkReceipt(current, restored));
		}).catch(() => {});
		// Events are the fast path, but a reconnect or a WebView subscription
		// change can drop one. Re-read the durable ticket snapshot while this
		// conversation has an active delegated task so progress cannot get stuck
		// at the initial "running" receipt.
		const refreshProgress = async () => {
			const current = receiptRef.current;
			if (!active || !sessionId || !current || !workIsActive(current.status)) return;
			try {
				const { tickets } = await desktopApi.listSuperagentTickets();
				if (!active) return;
				const row = tickets.find(({ ticket }) => ticket.id === current.ticketId);
				if (!row) return;
				const assignmentState = row.assignment?.state ?? row.ticket.assignmentState;
				const restored: WorkReceipt = {
					ticketId: row.ticket.id,
					sequence: row.revision,
					status: workReceiptStatus(row.ticket.state, assignmentState, row.error),
					cwd: row.assignment?.cwd ?? row.ticket.cwd,
					report: row.assignment?.state === "failed" ? undefined : row.assignment?.report,
					error: row.error ?? (row.assignment?.state === "failed" ? row.assignment.report : undefined),
					assignmentState,
					progress: workProgress(row.progress),
				};
				setReceipt(previous => previous?.ticketId === current.ticketId ? reconcileWorkReceipt(previous, restored) : previous);
			} catch {
				// Keep the last known progress visible; the event stream may still be live.
			}
		};
		const progressTimer = setInterval(() => void refreshProgress(), 3000);
		return () => { active = false; clearInterval(progressTimer); unlisten(); };
	}, [sessionId]);

	const submit = async () => {
		const text = draft.trim();
		if (!sessionId || !cwd || !text || submitting) return;
		setSubmitting(true); setNotice(undefined);
		try {
			const accepted = await desktopApi.superagentSubmit(sessionId, text, cwd, profileId);
			if (!accepted?.accepted || !accepted.ticket?.id) throw new Error("任务未获得受理确认");
			revision.current += 1;
			dismissedReceiptId.current = undefined;
			if (typeof window !== "undefined") window.sessionStorage.removeItem(`aether.superagent.dismissed.${sessionId}`);
			inputRevision.current += 1;
			setInput(undefined);
			const progress = pendingProgress.current.get(accepted.ticket.id);
			setReceipt(current => current?.ticketId === accepted.ticket.id
				? (progress ? { ...current, progress } : current)
				: { ticketId: accepted.ticket.id, status: "queued", progress });
			onSubmitted(text);
		} catch (error) { setNotice(String(error instanceof Error ? error.message : error)); }
		finally { setSubmitting(false); }
	};
	const stop = async () => {
		if (!receipt) return;
		try {
			const result = await desktopApi.stopSuperagentTicket(receipt.ticketId);
			if (result.success) {
				setReceipt((current) => current?.ticketId === receipt.ticketId ? { ...current, status: "stopped" } : current);
				setInput(current => current && (current.state === "pending" || current.state === "dispatching") ? { ...current, state: "stopped", result: undefined } : current);
			}
		} catch (error) { setNotice(String(error instanceof Error ? error.message : error)); }
	};
	const followUp = async () => {
		const text = draft.trim();
		if (!sessionId || !receipt || receipt.status === "stopped" || !text || submitting) return;
		setSubmitting(true); setNotice(undefined);
		const inputVersion = inputRevision.current;
		if (!retryInput.current || retryInput.current.text !== text || retryInput.current.ticketId !== receipt.ticketId) retryInput.current = { text, ticketId: receipt.ticketId, id: crypto.randomUUID() };
		try {
			const result = await desktopApi.superagentFollowUp(sessionId, receipt.ticketId, text, retryInput.current.id);
			if (!result.accepted) throw new Error("追问未获受理");
			setNotice("追问已受理，将沿用原任务的授权范围和工作区。");
			if (inputRevision.current === inputVersion) setInput({ state: result.input?.state ?? "pending", body: text, result: result.input?.result ?? undefined });
			retryInput.current = undefined;
			onSubmitted(text);
		} catch (error) { setNotice(String(error instanceof Error ? error.message : error)); }
		finally { setSubmitting(false); }
	};
	const pendingCount = inboxSummary.attention;
	const activeReceipt = receipt !== undefined;
	return <>
		<details className="superagent-strip" open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
			<summary className="superagent-strip-summary" title="SuperAgent：后台工单、Worker Profile 与任务收件箱">
				<span className="superagent-strip-icon" aria-hidden="true">⚡</span>
				<span className="superagent-strip-title">SuperAgent</span>
				{pendingCount > 0 && <span className="superagent-strip-badge">{pendingCount} 待处理</span>}
				{inboxSummary.total > 0 && <span className="superagent-strip-meta">{inboxSummary.total} 工单</span>}
				{activeReceipt && workIsActive(receipt.status) && <span className="superagent-strip-live">执行中</span>}
				<span className="superagent-strip-chevron" aria-hidden="true">▾</span>
			</summary>
			<div className="superagent-strip-body">
				<SuperagentInbox currentWork={receipt} onOpenChange={setInboxOpen} onStopCurrent={() => void stop()} onSummary={setInboxSummary} />
				<button type="button" className="today-os-agent-action-pill" onClick={() => void submit()}
					disabled={disabled || submitting || !sessionId || !cwd || !draft.trim()}
					title="把文字任务交给 SuperAgent，在当前工作区执行并返回报告">
					{submitting ? "提交中…" : "委派给 SuperAgent"}
				</button>
				<label className="superagent-profile-picker">Worker Profile
					<select value={profileId} onChange={(event) => setProfileId(event.currentTarget.value as "coding" | "review")} disabled={submitting}>
						{profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
					</select>
				</label>
				<details className="superagent-profile-config">
					<summary>配置角色名称与指令</summary>
					{profileDrafts.map((profile, index) => <fieldset key={profile.id}>
						<legend>{profile.id === "coding" ? "编码权限档" : "只读权限档"}</legend>
						<label>显示名称<input value={profile.label} maxLength={80} onChange={(event) => { const label = event.currentTarget.value; setProfileDrafts((current) => current.map((item, i) => i === index ? { ...item, label } : item)); }} /></label>
						<label>角色指令<textarea value={profile.instruction} maxLength={4000} rows={3} onChange={(event) => { const instruction = event.currentTarget.value; setProfileDrafts((current) => current.map((item, i) => i === index ? { ...item, instruction } : item)); }} /></label>
					</fieldset>)}
					<button type="button" onClick={() => void saveProfiles()} disabled={savingProfiles || submitting}>{savingProfiles ? "保存中…" : "保存 Profile"}</button>
					<small>只能修改名称和角色指令；只读/编码权限、审批与预算不可在此放宽。</small>
				</details>
				<small className={`superagent-workspace-mode-note${isGitRepo === false ? " is-direct" : ""}`}>{workAreaModeMessage(isGitRepo)}</small>
				{notice && <p role="alert">{notice}</p>}
			</div>
		</details>
		{receipt && !inboxOpen && <section className="superagent-result-card" aria-live="polite">
			<div className="superagent-result-heading"><strong>{workReceiptHeading(receipt.status, receipt.progress)}</strong>
				{workIsActive(receipt.status) && <button type="button" onClick={() => void stop()}>停止任务</button>}
				{receipt.status !== "stopped" && <button type="button" onClick={() => void followUp()} disabled={disabled || submitting || !draft.trim()}>继续此任务</button>}
				{!workIsActive(receipt.status) && <button type="button" className="superagent-dismiss-button" aria-label="关闭 SuperAgent 回执" onClick={() => {
					dismissedReceiptId.current = receipt.ticketId;
					if (sessionId && typeof window !== "undefined") window.sessionStorage.setItem(`aether.superagent.dismissed.${sessionId}`, receipt.ticketId);
					setReceipt(undefined);
					setInput(undefined);
				}}>关闭</button>}
			</div>
			{input && <div aria-live="polite">
				<strong>{({ pending: "追问已排队", dispatching: "正在判断与处理追问", completed: "追问已完成", handed_back: "需要新任务", needs_clarification: "需要澄清", failed: "追问失败", stopped: "追问已停止" } as Record<string, string>)[input.state] ?? input.state}</strong>
				{input.body && <p>{input.body}</p>}
				{input.result && input.state !== "completed" && <pre style={{ maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap" }}>{input.result}</pre>}
			</div>}
			{receipt.error && <p role="alert">{receipt.error}</p>}
			{workIsActive(receipt.status) && (receipt.progress
				? <p className="superagent-progress" aria-live="polite"><strong>{receipt.progress.phase}</strong> · {receipt.progress.message}</p>
				: <p className="superagent-progress" aria-live="polite">正在获取任务进度…</p>)}
			{receipt.cwd && <div className="superagent-result-path"><code>{receipt.cwd}</code></div>}
			{receipt.report && <details open><summary>执行报告</summary><pre style={{ maxHeight: 240, overflow: "auto", whiteSpace: "pre-wrap" }}>{receipt.report}</pre></details>}
		</section>}
	</>;
}
