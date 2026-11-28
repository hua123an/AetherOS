import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { desktopApi } from "../api.ts";
import type { WorkspaceWorldSummary, WorldEntityRecord } from "../api.ts";
import type { DesktopSnapshot, GitStatusResult, RunningTool, TaskRun } from "../types.ts";
import type {
	ActionCardRecord,
	PersonalGoalRecord,
	PersonalMemoryRecord,
} from "./app-types.ts";

/**
 * 一条「最近活动」条目 —— 个人层事件流的统一形状。
 * Now / Activity / 常驻形象卡共用同一条实现，避免同一事实出现多个版本。
 */
export interface AgentActivityItem {
	id: string;
	time: string;
	label: string;
	detail?: string;
	kind: "card" | "run" | "goal" | "event" | "trace";
}

export interface RuntimeActivityEvent {
	id: string;
	kind?: "event" | "trace";
	topic: string;
	aggregateId: string;
	createdAt: string;
	payload: unknown;
	deliveredAt?: string | null;
}

export interface AgentOSState {
	loading: boolean;
	goals: PersonalGoalRecord[];
	memories: PersonalMemoryRecord[];
	actionCards: ActionCardRecord[];
	runtimeEvents: RuntimeActivityEvent[];
	/** 待用户处理的建议卡片（status === "open"）。 */
	openCards: ActionCardRecord[];
	/** 「行动卡片 + 任务运行」合并出的真实活动流（时间倒序）。 */
	activity: AgentActivityItem[];
	workspaceWorldState: WorldEntityRecord | null;
	workspaceSummaries: WorkspaceWorldSummary[];
	workspaceWorldLoading: boolean;
	workspaceWorldError: string | null;
	gitStatus: GitStatusResult | null;
	gitLoading: boolean;
	runtimeSnapshot: DesktopSnapshot;
	liveSession: LiveSessionSnapshot;
	reload: () => Promise<void>;
	refreshRuntimeEvents: () => Promise<void>;
	refreshGitStatus: () => Promise<void>;
	executeCard: (card: ActionCardRecord) => Promise<{ success: boolean; message: string }>;
	dismissCard: (card: ActionCardRecord) => Promise<boolean>;
}

function formatClock(iso?: string | null): string {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 把行动卡片、任务运行和持久化运行时事件合并成按时间倒序的活动流。
 * 这是 Activity / Now / 常驻形象卡共用的唯一投影实现。
 */
export function buildAgentActivity(
	actionCards: ActionCardRecord[] = [],
	taskRuns: TaskRun[] = [],
	limit = 6,
	runtimeEvents: RuntimeActivityEvent[] = [],
): AgentActivityItem[] {
	const raw: Array<{ ts: number; item: AgentActivityItem }> = [];
	for (const card of actionCards) {
		const execution = card.execution;
		const when = execution?.finishedAt || execution?.startedAt || card.createdAt;
		const detail = execution?.status === "failed"
			? `失败：${execution.error || execution.result || "执行失败"}`
			: execution?.status === "running"
				? `执行中：${execution.result || card.actionType}`
				: execution?.status === "succeeded"
					? execution.result || "执行成功"
					: card.status === "dismissed"
						? "已忽略，无执行结果"
						: card.status === "acted"
							? "已提交执行（网关回执未单独回写到卡片）"
							: card.summary;
		raw.push({
			ts: new Date(when).getTime() || 0,
			item: {
				id: `card-${card.id}`,
				time: formatClock(when),
				label: card.title,
				detail,
				kind: "card",
			},
		});
	}
	for (const run of taskRuns) {
		const when = run.finishedAt || run.startedAt || run.createdAt;
		raw.push({
			ts: new Date(when).getTime() || 0,
			item: {
				id: `run-${run.id}`,
				time: formatClock(when),
				label: `任务运行 · ${run.status}`,
				detail: run.result || run.error || undefined,
				kind: "run",
			},
		});
	}
	for (const event of runtimeEvents) {
		const when = event.createdAt;
		const payload = eventPayload(event.payload);
		raw.push({
			ts: new Date(when).getTime() || 0,
			item: {
				id: `event-${event.id}`,
				time: formatClock(when),
				label: runtimeEventLabel(event.topic, payload),
				detail: runtimeEventDetail(event.topic, payload),
				kind: isTraceEvent(event) ? "trace" : "event",
			},
		});
	}
	raw.sort((a, b) => b.ts - a.ts);
	return raw.slice(0, limit).map((row) => row.item);
}

/**
 * 行动卡片要交给统一网关执行时用的上下文。
 * `payload` 是后端存的 JSON 字符串（例如 git_uncommitted 卡片会带 cwd/changedFiles）。
 */
export function actionCardPrompt(card: ActionCardRecord): string {
	try {
		const parsed = typeof card.payload === "string" ? JSON.parse(card.payload) : card.payload;
		const prompt = (parsed as { prompt?: unknown } | null)?.prompt;
		if (typeof prompt === "string" && prompt.trim()) return prompt.trim();
	} catch {
		// payload 不是 JSON 时静默回落到 summary
	}
	return card.summary || card.title;
}

/**
 * 一条「因果链」记录（Observed → Understood → Decision → Action → Result → Learned）。
 *
 * 只填**系统真的记录过**的字段：行动卡片只有 title/summary/actionType/status，
 * 任务运行只有 status/trigger/pid/result/error。没有任何一步是编的 ——
 * 系统没沉淀的那一步就留空，由 UI 显示「未记录」，而不是拿演示文案糊上去。
 */
export interface CausalChainEntry {
	id: string;
	time: string;
	observed: string;
	understood: string;
	decision: string;
	action: string;
	result: string;
	/** 系统目前不按事件沉淀学习结论，所以恒为空；保留字段是为了 UI 能如实标注。 */
	learned?: string;
	source: "card" | "run" | "event" | "trace";
	/** 等待用户裁决的建议（open 卡片）。 */
	pending?: boolean;
}

function clockOf(iso?: string | null): number {
	if (!iso) return 0;
	const t = new Date(iso).getTime();
	return Number.isNaN(t) ? 0 : t;
}

function eventPayload(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try { value = JSON.parse(value) as unknown; } catch { return {}; }
	}
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalizeRuntimeEvents(values: unknown[]): RuntimeActivityEvent[] {
	return values.flatMap((value) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return [];
		const event = value as Record<string, unknown>;
	if (typeof event.id !== "string" || typeof event.topic !== "string" || typeof event.aggregateId !== "string" || typeof event.createdAt !== "string") return [];
		return [{
			id: event.id,
			...(event.kind === "trace" ? { kind: "trace" as const } : { kind: "event" as const }),
			topic: event.topic,
			aggregateId: event.aggregateId,
			createdAt: event.createdAt,
			payload: event.payload,
			...(typeof event.deliveredAt === "string" || event.deliveredAt === null ? { deliveredAt: event.deliveredAt } : {}),
		}];
	});
}

function eventText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isTraceTopic(topic: string): boolean {
	return topic === "task.run.trace" || topic === "conversation.trace" || topic === "security.action";
}

function isTraceEvent(event: RuntimeActivityEvent): boolean {
	return event.kind === "trace" || isTraceTopic(event.topic);
}

function runtimeEventLabel(topic: string, payload: Record<string, unknown>): string {
	if (isTraceTopic(topic)) return eventText(payload.summary) ?? "运行轨迹事件";
	if (topic === "world.observation.recorded") return `已观察：${eventText(payload.source) ?? "世界状态"}`;
	if (topic === "runtime.trigger.fired") return `触发规则：${eventText(payload.ruleName) ?? eventText(payload.ruleId) ?? "未命名"}`;
	if (topic === "runtime.trigger.action_failed") return `触发动作失败：${eventText(payload.ruleId) ?? "规则"}`;
	return `运行时事件：${topic}`;
}

function runtimeEventDetail(topic: string, payload: Record<string, unknown>): string {
	if (isTraceTopic(topic)) {
		const details = eventPayload(payload.details);
		const segments: string[] = [];
		const eventType = eventText(payload.eventType);
		const toolName = eventText(details.toolName);
		const stepRunId = eventText(payload.stepRunId);
		if (eventType) segments.push(eventType);
		if (toolName) segments.push(toolName);
		if (details.isError === true) segments.push("失败");
		if (typeof details.durationMs === "number") segments.push(`${details.durationMs} ms`);
		if (stepRunId) segments.push(`步骤 ${stepRunId}`);
		if (topic === "security.action") {
			const authorizationId = eventText(details.authorizationId);
			const capability = eventText(details.capability);
			const action = eventText(details.action);
			if (capability) segments.push(capability);
			if (action) segments.push(action);
			if (authorizationId) segments.push(`授权 ${authorizationId}`);
			return segments.join(" · ") || "安全授权记录";
		}
		return segments.join(" · ") || "任务运行轨迹";
	}
	if (topic === "world.observation.recorded") {
		const entity = eventText(payload.entityId);
		return entity ? `实体 ${entity} · 修订 ${typeof payload.revision === "number" ? payload.revision : "未记录"}` : "世界观察已写入事件总线";
	}
	if (topic === "runtime.trigger.fired") {
		const source = eventText(payload.sourceTopic);
		const count = typeof payload.coalescedEventCount === "number" ? payload.coalescedEventCount : 1;
		return `${source ? `来源 ${source} · ` : ""}合并 ${count} 个事件后触发`;
	}
	if (topic === "runtime.trigger.action_failed") return eventText(payload.error) ?? "触发动作失败，未记录原因";
	return eventText(payload.aggregateId) ? `聚合对象 ${eventText(payload.aggregateId)}` : "事件已持久化";
}

function cardDecision(card: ActionCardRecord): string {
	if (card.status === "running") return "正在执行该建议（不会自动重试）";
	if (card.status === "failed") return "该建议执行失败（不会自动重试）";
	if (card.status === "acted") return "已通过统一网关执行该建议";
	if (card.status === "dismissed") return "用户已忽略，归档不再提醒";
	return "等待用户裁决（尚未执行）";
}

function cardAction(card: ActionCardRecord): string {
	if (card.status === "running") return `正在执行动作：${card.actionType}`;
	if (card.status === "failed") return `执行动作：${card.actionType}（失败）`;
	if (card.status === "acted") return `执行动作：${card.actionType}`;
	if (card.status === "dismissed") return "未执行任何动作";
	return `建议动作：${card.actionType}（未执行）`;
}

function cardResult(card: ActionCardRecord): string {
	if (card.execution?.status === "running") return card.execution.result || "执行中，尚无最终结果";
	if (card.execution?.status === "failed") return `失败：${card.execution.error || card.execution.result || "执行失败"}`;
	if (card.execution?.status === "succeeded") return card.execution.result || "执行成功";
	if (card.status === "failed") return "失败：执行失败（未记录具体错误）";
	if (card.status === "acted") return "已提交执行（网关回执未单独回写到卡片）";
	if (card.status === "dismissed") return "已忽略，无执行结果";
	return "尚无结果";
}

/**
 * 把行动卡片、任务运行和持久化运行时事件整理成因果链（时间倒序）。
 * Activity 的因果时间线用它，替代此前写死的演示数据。
 */
export function buildCausalChain(
	actionCards: ActionCardRecord[] = [],
	taskRuns: TaskRun[] = [],
	limit = 20,
	runtimeEvents: RuntimeActivityEvent[] = [],
): CausalChainEntry[] {
	const rows: Array<{ ts: number; item: CausalChainEntry }> = [];

		for (const card of actionCards) {
			const execution = card.execution;
			const when = execution?.finishedAt || execution?.startedAt || card.createdAt;
			rows.push({
				ts: clockOf(when),
				item: {
					id: `card-${card.id}`,
					time: formatClock(when),
				observed: card.title,
				understood: card.summary || "（后端未附说明）",
				decision: cardDecision(card),
				action: cardAction(card),
				result: cardResult(card),
				source: "card",
					pending: card.status === "open",
			},
		});
	}

	for (const run of taskRuns) {
		const when = run.finishedAt || run.startedAt || run.createdAt;
		rows.push({
			ts: clockOf(when),
			item: {
				id: `run-${run.id}`,
				time: formatClock(when),
				observed: `任务运行 · ${run.status}`,
				understood: `任务 ${run.taskId}，触发方式：${run.trigger === "scheduled" ? "计划调度" : "用户手动"}`,
				decision: run.trigger === "scheduled" ? "按既定计划放行执行" : "响应用户手动触发",
				action: run.pid ? `启动子进程 PID ${run.pid}` : "启动执行进程（未记录 PID）",
				result: run.error ? `失败：${run.error}` : run.result || `状态：${run.status}`,
				source: "run",
			},
		});
	}

	for (const event of runtimeEvents) {
		const payload = eventPayload(event.payload);
		const when = event.createdAt;
		rows.push({
			ts: clockOf(when),
			item: {
				id: `event-${event.id}`,
				time: formatClock(when),
				observed: runtimeEventLabel(event.topic, payload),
				understood: runtimeEventDetail(event.topic, payload),
				decision: "未单独记录决策",
				action: isTraceEvent(event) ? `${event.topic === "task.run.trace" ? "任务运行" : event.topic === "security.action" ? "安全授权" : "交互会话"}轨迹 · ${eventText(payload.eventType) ?? "事件"}` : `事件总线 · ${event.topic}`,
				result: isTraceEvent(event)
					? runtimeEventDetail(event.topic, payload)
					: event.deliveredAt ? `已投递 · ${event.deliveredAt}` : "已持久化，等待投递",
				source: isTraceEvent(event) ? "trace" : "event",
			},
		});
	}

	rows.sort((a, b) => b.ts - a.ts);
	return rows.slice(0, limit).map((row) => row.item);
}

/**
 * Layer 3 · OS State Tree —— 个人智能层的单一真源。
 *
 * 订阅 `aether:proactive` 事件，合并 active 目标 / 高置信记忆 / 行动卡片，
 * 输出一棵供 Now、Activity、常驻形象卡共同消费的状态树。
 * 注意：`list_personal_*` 返回的是 `{ goals }` / `{ memories }` / `{ cards }` 包装对象，
 * 不是裸数组（历史上有三处按裸数组解析，导致数据永远为空）。
 */
type WorkspaceSnapshot = {
	state: WorldEntityRecord | null;
	loading: boolean;
	error: string | null;
	gitStatus: GitStatusResult | null;
	gitLoading: boolean;
};
export interface LiveSessionSnapshot {
	instanceId?: string;
	workspace?: string;
	isStreaming: boolean;
	runningTools: RunningTool[];
}
type AgentOSSnapshot = {
	loading: boolean;
	goals: PersonalGoalRecord[];
	memories: PersonalMemoryRecord[];
	actionCards: ActionCardRecord[];
	runtimeEvents: RuntimeActivityEvent[];
	workspaceSummaries: WorkspaceWorldSummary[];
	workspaces: Record<string, WorkspaceSnapshot>;
	runtimeSnapshot: DesktopSnapshot;
	liveSession: LiveSessionSnapshot;
};

const emptyWorkspace: WorkspaceSnapshot = { state: null, loading: false, error: null, gitStatus: null, gitLoading: false };
const emptyRuntimeSnapshot: DesktopSnapshot = { daemonRunning: false, instances: [], tasks: [], runs: [], health: {} };
const emptyLiveSession: LiveSessionSnapshot = { isStreaming: false, runningTools: [] };
let agentOSSnapshot: AgentOSSnapshot = { loading: true, goals: [], memories: [], actionCards: [], runtimeEvents: [], workspaceSummaries: [], workspaces: {}, runtimeSnapshot: emptyRuntimeSnapshot, liveSession: emptyLiveSession };
const agentOSListeners = new Set<() => void>();
let activeConsumers = 0;
let proactiveListener: (() => void) | undefined;
let baseLoad: Promise<void> | undefined;
const workspaceLoads = new Map<string, Promise<void>>();
const workspaceGitLoads = new Map<string, Promise<void>>();
const workspaceGitRequestIds = new Map<string, number>();
let eventLoad: Promise<void> | undefined;
let hasLoadedBase = false;

function publishAgentOS(patch: Partial<AgentOSSnapshot>): void {
	agentOSSnapshot = { ...agentOSSnapshot, ...patch };
	for (const listener of agentOSListeners) listener();
}

export function subscribeAgentOS(listener: () => void): () => void {
	agentOSListeners.add(listener);
	return () => agentOSListeners.delete(listener);
}

export function getAgentOSSnapshot(): AgentOSSnapshot {
	return agentOSSnapshot;
}

/** Keep the daemon runtime snapshot in the same OS state tree as personal/world data. */
export function setAgentOSRuntimeSnapshot(snapshot: DesktopSnapshot): void {
	if (agentOSSnapshot.runtimeSnapshot === snapshot) return;
	publishAgentOS({ runtimeSnapshot: snapshot });
}

/** Publish the active Pi stream projection alongside the daemon OS snapshot. */
export function setAgentOSLiveSession(session: LiveSessionSnapshot): void {
	const current = agentOSSnapshot.liveSession;
	if (current.instanceId === session.instanceId && current.workspace === session.workspace && current.isStreaming === session.isStreaming && current.runningTools === session.runningTools) return;
	publishAgentOS({ liveSession: session });
}

function patchWorkspace(workspace: string, patch: Partial<WorkspaceSnapshot>): void {
	const current = agentOSSnapshot.workspaces[workspace] ?? emptyWorkspace;
	publishAgentOS({ workspaces: { ...agentOSSnapshot.workspaces, [workspace]: { ...current, ...patch } } });
}

async function loadWorkspaceGitStatus(workspace: string, force = false): Promise<void> {
	const existing = workspaceGitLoads.get(workspace);
	if (existing && !force) return existing;
	const requestId = (workspaceGitRequestIds.get(workspace) ?? 0) + 1;
	workspaceGitRequestIds.set(workspace, requestId);
	patchWorkspace(workspace, { gitLoading: true });
	const request = (async () => {
		try {
			const gitStatus = await desktopApi.getGitStatus(workspace);
			if (workspaceGitRequestIds.get(workspace) === requestId) patchWorkspace(workspace, { gitStatus, gitLoading: false });
		} catch {
			if (workspaceGitRequestIds.get(workspace) === requestId) patchWorkspace(workspace, { gitStatus: null, gitLoading: false });
		} finally {
			if (workspaceGitRequestIds.get(workspace) === requestId) workspaceGitLoads.delete(workspace);
		}
	})();
	workspaceGitLoads.set(workspace, request);
	return request;
}

async function refreshSharedRuntimeEvents(): Promise<void> {
	if (eventLoad) return eventLoad;
	eventLoad = (async () => {
		try {
			const events = await desktopApi.listRuntimeEvents(100);
			if (Array.isArray(events)) publishAgentOS({ runtimeEvents: normalizeRuntimeEvents(events) });
		} catch { /* Keep the last known event snapshot visible during transient IPC errors. */ }
	})();
	try { await eventLoad; } finally { eventLoad = undefined; }
}

async function loadWorkspaceWorld(workspace: string): Promise<void> {
	const existing = workspaceLoads.get(workspace);
	if (existing) return existing;
	const current = agentOSSnapshot.workspaces[workspace] ?? emptyWorkspace;
	agentOSSnapshot = { ...agentOSSnapshot, workspaces: { ...agentOSSnapshot.workspaces, [workspace]: { ...current, loading: true, error: null } } };
	for (const listener of agentOSListeners) listener();
	const request = (async () => {
		try {
			const state = await desktopApi.getWorkspaceWorldState(workspace);
			const latest = agentOSSnapshot.workspaces[workspace] ?? emptyWorkspace;
			agentOSSnapshot = { ...agentOSSnapshot, workspaces: { ...agentOSSnapshot.workspaces, [workspace]: { ...latest, state, loading: false, error: null } } };
		} catch (error) {
			const latest = agentOSSnapshot.workspaces[workspace] ?? emptyWorkspace;
			agentOSSnapshot = { ...agentOSSnapshot, workspaces: { ...agentOSSnapshot.workspaces, [workspace]: { ...latest, loading: false, error: error instanceof Error ? error.message : String(error) } } };
		} finally {
			workspaceLoads.delete(workspace);
			for (const listener of agentOSListeners) listener();
		}
	})();
	workspaceLoads.set(workspace, request);
	return request;
}

async function loadSharedAgentOS(): Promise<void> {
	if (baseLoad) return baseLoad;
	const request = (async () => {
		const [goals, memories, cards, summaries, events] = await Promise.allSettled([
			desktopApi.listPersonalGoals("active"),
			desktopApi.listPersonalMemories(undefined, 0.7, 20),
			desktopApi.listActionCards(undefined, 20),
			desktopApi.listWorkspaceWorldSummaries(50),
			desktopApi.listRuntimeEvents(100),
		]);
		publishAgentOS({
			...(goals.status === "fulfilled" && Array.isArray(goals.value?.goals) ? { goals: goals.value.goals } : {}),
			...(memories.status === "fulfilled" && Array.isArray(memories.value?.memories) ? { memories: memories.value.memories } : {}),
			...(cards.status === "fulfilled" && Array.isArray(cards.value?.cards) ? { actionCards: cards.value.cards } : {}),
			...(summaries.status === "fulfilled" && Array.isArray(summaries.value) ? { workspaceSummaries: summaries.value } : {}),
			...(events.status === "fulfilled" && Array.isArray(events.value) ? { runtimeEvents: normalizeRuntimeEvents(events.value) } : {}),
			loading: false,
		});
		hasLoadedBase = true;
	})();
	baseLoad = request;
	try { await request; } finally { baseLoad = undefined; }
}

async function ensureSharedAgentOS(workspace?: string, force = false): Promise<void> {
	const loads: Promise<void>[] = [];
	if (force || !hasLoadedBase) loads.push(loadSharedAgentOS());
	const needsWorkspaceLoad = Boolean(workspace && (force || !agentOSSnapshot.workspaces[workspace]));
	if (workspace && needsWorkspaceLoad) {
		loads.push(loadWorkspaceWorld(workspace));
		loads.push(loadWorkspaceGitStatus(workspace, force));
	}
	await Promise.all(loads);
}

/** Refresh the shared OS snapshot; imperative consumers and hook instances observe the same commit. */
export async function reloadAgentOSState(workspace?: string): Promise<void> {
	await ensureSharedAgentOS(workspace, true);
}

function retainAgentOSConsumer(): () => void {
	activeConsumers += 1;
	if (activeConsumers === 1 && typeof window !== "undefined") {
		proactiveListener = () => {
			void Promise.all([
				ensureSharedAgentOS(undefined, true),
				...Object.keys(agentOSSnapshot.workspaces).map((workspace) => loadWorkspaceWorld(workspace)),
			]);
		};
		window.addEventListener("aether:proactive", proactiveListener);
	}
	return () => {
		activeConsumers = Math.max(0, activeConsumers - 1);
		if (activeConsumers === 0 && proactiveListener && typeof window !== "undefined") {
			window.removeEventListener("aether:proactive", proactiveListener);
			proactiveListener = undefined;
		}
	};
}

/** All Now/Activity consumers observe one cached daemon snapshot; only workspace and run projections are scoped. */
export function useAgentOS(options: { workspace?: string; enabled?: boolean } = {}): AgentOSState {
	const { workspace, enabled = true } = options;
	const snapshot = useSyncExternalStore(subscribeAgentOS, getAgentOSSnapshot, getAgentOSSnapshot);
	useEffect(() => {
		if (!enabled) return;
		const release = retainAgentOSConsumer();
		void ensureSharedAgentOS(workspace);
		return release;
	}, [enabled, workspace]);
	const reload = useCallback(async () => { if (enabled) await reloadAgentOSState(workspace); }, [enabled, workspace]);
	const refreshRuntimeEvents = useCallback(async () => { if (enabled) await refreshSharedRuntimeEvents(); }, [enabled]);
	const refreshGitStatus = useCallback(async () => { if (enabled && workspace) await loadWorkspaceGitStatus(workspace, true); }, [enabled, workspace]);
	const executeCard = useCallback(async (card: ActionCardRecord): Promise<{ success: boolean; message: string }> => {
		try {
			const res = await desktopApi.executeActionCard(card.id);
			await ensureSharedAgentOS(workspace, true);
			return { success: Boolean(res?.success), message: res?.message ?? "" };
		} catch (error) { return { success: false, message: error instanceof Error ? error.message : String(error) }; }
	}, [workspace]);
	const dismissCard = useCallback(async (card: ActionCardRecord): Promise<boolean> => {
		try {
			const res = await desktopApi.dismissActionCard(card.id);
			if (!res?.success) return false;
		} catch { return false; }
		await ensureSharedAgentOS(workspace, true);
		return true;
	}, [workspace]);
	const world = workspace ? snapshot.workspaces[workspace] ?? emptyWorkspace : emptyWorkspace;
	const openCards = useMemo(() => snapshot.actionCards.filter((card) => card.status === "open"), [snapshot.actionCards]);
	const activity = useMemo(() => buildAgentActivity(snapshot.actionCards, snapshot.runtimeSnapshot.runs, 6, snapshot.runtimeEvents), [snapshot.actionCards, snapshot.runtimeSnapshot.runs, snapshot.runtimeEvents]);
	return {
		loading: snapshot.loading, goals: snapshot.goals, memories: snapshot.memories, actionCards: snapshot.actionCards,
		runtimeEvents: snapshot.runtimeEvents, openCards, activity, workspaceWorldState: world.state,
		workspaceSummaries: snapshot.workspaceSummaries, workspaceWorldLoading: world.loading, workspaceWorldError: world.error,
		gitStatus: world.gitStatus, gitLoading: workspace ? (world.gitLoading || (!snapshot.workspaces[workspace] && enabled)) : false,
		runtimeSnapshot: snapshot.runtimeSnapshot,
		liveSession: snapshot.liveSession,
		reload, refreshRuntimeEvents, refreshGitStatus, executeCard, dismissCard,
	};
}
