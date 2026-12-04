export type TurnProgressStage = "submitted" | "starting" | "thinking" | "responding" | "tool" | "reviewing" | "settled" | "error";

export interface TurnProgress {
	instanceId: string;
	stage: TurnProgressStage;
	label: string;
	startedAt: number;
	step?: number;
	maxSteps?: number;
	model?: string;
	toolName?: string;
	toolCount?: number;
	lastToolName?: string;
	/** 当前工具开始执行的时间；用于把工具等待与整轮耗时区分开。 */
	toolStartedAt?: number;
	/** 最近一次实际模型/工具进展；执行器心跳不会刷新它。 */
	lastEventAt?: number;
	/** 最近一次执行器心跳，仅表示进程仍在线。 */
	lastHeartbeatAt?: number;
	/** 引擎侧护栏（工具预算 / 重复操作）给出的一句话。 */
	guardMessage?: string;
}

export type TurnProgressEvent = {
	instanceId: string;
	type?: string;
	assistantMessageEvent?: { type?: string };
	toolName?: unknown;
	toolCallId?: unknown;
	step?: number;
	maxSteps?: number;
	model?: string;
	error?: unknown;
	reviewer?: unknown;
	status?: unknown;
	attempt?: unknown;
	mode?: unknown;
	/** `turn_guard` 事件：本轮工具调用次数 / 预算 / 提示语。 */
	toolCalls?: unknown;
	budget?: unknown;
	level?: unknown;
	message?: unknown;
};

const TOOL_LABELS: Record<string, string> = {
	read: "读取文件",
	grep: "搜索内容",
	find: "查找文件",
	glob: "匹配文件",
	search: "搜索",
	bash: "运行命令",
	edit: "编辑文件",
	write: "写入文件",
	apply_patch: "应用补丁",
	subagent: "调度子代理",
	subagent_status: "检查子代理状态",
	subagent_stop: "终止子代理",
	subagent_risk: "评估子代理风险",
	browser: "浏览器操作",
	web_search: "网络搜索",
	web_fetch: "获取网页",
	task: "任务规划",
	mcp: "调用 MCP",
	mcp_script: "执行 MCP 脚本",
};

export function toolLabel(toolName: string): string {
	const normalized = toolName.toLowerCase().replace(/[-\s]/g, "_");
	const mcpParts = normalized.split("__");
	if (mcpParts.length >= 3 && mcpParts[0] === "mcp") {
		const server = mcpParts[1];
		const tool = mcpParts.slice(2).join("__");
		return `调用 MCP · ${server} / ${tool}`;
	}
	return TOOL_LABELS[normalized] ?? `使用 ${toolName}`;
}

export function initialTurnProgress(instanceId: string, now = Date.now()): TurnProgress {
	return { instanceId, stage: "submitted", label: "已提交，正在连接代理…", startedAt: now, toolCount: 0 };
}

export function submittedTurnProgress(instanceId: string, now = Date.now()): TurnProgress {
	return initialTurnProgress(instanceId, now);
}

/** Keep non-successful terminal reasons visible after the live progress row clears. */
export function terminalTurnNotice(status: unknown, reason: unknown): string | undefined {
	if (typeof reason !== "string" || !reason.trim() || status === "succeeded") return undefined;
	const label = status === "interrupted" ? "本轮已中断" : status === "failed" ? "本轮执行失败" : "本轮未完成";
	return `${label}：${reason.trim()}`;
}

/** An interrupted turn already has a persistent recovery notice under the composer. */
export function shouldDismissInterruptedStreamError(
	status: unknown,
	turnError: string | undefined,
	bannerError: string | undefined,
): boolean {
	return status === "interrupted" && !!turnError && turnError === bannerError;
}

/** Pi turn_end closes one model/tool round. Only the daemon settlement closes the request. */
export function isTerminalTurnEvent(type: string | undefined, status: unknown): boolean {
	return type === "agent_settled" || (type === "turn_end" &&
		["succeeded", "failed", "cancelled", "interrupted"].includes(String(status)));
}

/** Explicit terminal signals can share a settlement key. */
export function isDuplicateTurnSettlement(turnKey: unknown, lastSettledTurnKey?: string): boolean {
	return typeof turnKey === "string" && turnKey.length > 0 && turnKey === lastSettledTurnKey;
}

/**
 * A settlement event can be lost, so a marked instance is reconciled against the
 * daemon's own run state. Two consecutive "not streaming" snapshots settle it: a
 * single one can be read before the daemon registers the turn.
 */
export function reconcileStaleTurnStreak(previousMisses: number | undefined, isStreaming: boolean): { misses: number; settle: boolean } {
	if (isStreaming) return { misses: 0, settle: false };
	const misses = (previousMisses ?? 0) + 1;
	return { misses, settle: misses >= 2 };
}

export function reduceTurnProgress(
	current: TurnProgress | undefined,
	event: TurnProgressEvent,
	now = Date.now(),
): TurnProgress | undefined {
	if (event.type === "heartbeat") {
		if (!current || current.instanceId !== event.instanceId) return current;
		return { ...current, lastHeartbeatAt: now };
	}
	if (!isProgressEvent(event)) return current;
	const next = reduceTurnProgressInner(current, event, now);
	// 只让可见的模型、工具和状态事件更新时间；heartbeat 在上面单独处理。
	if (!next || next === current) return next;
	return { ...next, lastEventAt: now };
}

function isProgressEvent(event: TurnProgressEvent): boolean {
	switch (event.type) {
		case "turn_guard":
		case "watchdog_intervention":
		case "agent_start":
		case "turn_start":
		case "message_start":
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
		case "review_start":
		case "review_result":
		case "turn_end":
		case "agent_end":
		case "pi_turn_complete":
		case "agent_settled":
		case "pi_error":
		case "stream_error":
		case "stream_closed":
		case "abort":
		case "send_error":
			return true;
		case "message_update":
			return [
				"thinking_delta",
				"thinking_start",
				"reasoning_delta",
				"reasoning_start",
				"text_delta",
				"toolcall_delta",
			].includes(event.assistantMessageEvent?.type ?? "");
		default:
			return false;
	}
}

function reduceTurnProgressInner(
	current: TurnProgress | undefined,
	event: TurnProgressEvent,
	now = Date.now(),
): TurnProgress | undefined {
	const instanceId = event.instanceId;
	if (!current || current.instanceId !== instanceId) return current;
	const type = event.type;
	if (type === "turn_guard") {
		const message = typeof event.message === "string" ? event.message : undefined;
		const toolCalls = typeof event.toolCalls === "number" ? event.toolCalls : current.toolCount;
		return {
			...current,
			toolCount: toolCalls ?? current.toolCount,
			guardMessage: message ?? current.guardMessage,
		};
	}
	if (type === "watchdog_intervention") {
		const message = typeof event.message === "string" ? event.message : undefined;
		const aborted = event.level === "abort";
		return {
			...current,
			stage: aborted ? "error" : current.stage,
			label: aborted ? "Watchdog 正在终止无响应操作并结算状态…" : current.label,
			guardMessage: message ?? current.guardMessage,
		};
	}
	if (type === "agent_start") return { ...current, stage: "starting", label: "代理已启动，准备处理中…" };
	if (type === "turn_start") {
		const explicitStep = typeof event.step === "number" ? event.step : undefined;
		const inFollowUpRound =
			current.stage !== "submitted" &&
			current.stage !== "starting" &&
			(current.step !== undefined || (current.toolCount ?? 0) > 0);
		const step = explicitStep ?? (inFollowUpRound ? (current.step ?? 1) + 1 : 1);
		const model = typeof event.model === "string" ? event.model : current.model;
		const isInitial = step <= 1 && !inFollowUpRound;
		return {
			...current,
			stage: "thinking",
			label: isInitial ? "正在思考…" : `第 ${step} 步思考与规划中…`,
			step,
			maxSteps: typeof event.maxSteps === "number" ? event.maxSteps : current.maxSteps,
			model,
			toolCount: isInitial ? 0 : current.toolCount,
		};
	}
	if (type === "message_start") {
		const hasExecutedTools = (current.toolCount ?? 0) > 0;
		return {
			...current,
			stage: "thinking",
			label: hasExecutedTools ? "已完成工具调用，正在分析结果并规划下一步…" : (current.label === "代理已启动，准备处理中…" ? "正在思考…" : (current.label || "正在思考…")),
		};
	}
	if (type === "tool_execution_start" || type === "tool_execution_update") {
		const name = typeof event.toolName === "string" ? event.toolName : undefined;
		const isSubagent = name === "subagent";
		return {
			...current,
			stage: "tool",
			label: isSubagent ? "🤖 正在执行独立子任务…" : name ? toolLabel(name) : "正在执行工具…",
			toolName: name,
			toolStartedAt: type === "tool_execution_start" ? now : current.toolStartedAt ?? now,
			lastToolName: name ?? current.lastToolName,
		};
	}
	if (type === "tool_execution_end") {
		const count = (current.toolCount ?? 0) + 1;
		const lastLabel = current.toolName ? toolLabel(current.toolName) : current.lastToolName ? toolLabel(current.lastToolName) : undefined;
		return {
			...current,
			stage: "thinking",
			label: lastLabel ? `已完成${lastLabel}，分析结果中…` : "继续处理中…",
			toolName: undefined,
			toolStartedAt: undefined,
			toolCount: count,
		};
	}
	if (type === "message_update") {
		const messageType = event.assistantMessageEvent?.type;
		if (
			messageType === "thinking_delta" ||
			messageType === "thinking_start" ||
			messageType === "reasoning_delta" ||
			messageType === "reasoning_start"
		) {
			const hasExecutedTools = (current.toolCount ?? 0) > 0;
			const label = hasExecutedTools ? "结合执行结果深入思考中…" : "正在思考…";
			if (current.stage === "thinking" && current.label === label) return current;
			return {
				...current,
				stage: "thinking",
				label,
			};
		}
		if (messageType === "text_delta") {
			if (current.stage === "responding" && current.label === "正在组织回复…") return current;
			return { ...current, stage: "responding", label: "正在组织回复…" };
		}
		if (messageType === "toolcall_delta") {
			if (current.stage === "tool" && current.label === "正在准备下一步操作…") return current;
			return { ...current, stage: "tool", label: "正在准备下一步操作…" };
		}
	}
	if (type === "review_start") {
		const reviewer = typeof event.reviewer === "string" ? event.reviewer : "第三方独立模型";
		const attempt = typeof event.attempt === "number" ? ` (第 ${event.attempt} 轮)` : "";
		const isAsync = event.mode === "async";
		return {
			...current,
			stage: "reviewing",
			label: isAsync
				? `🧐 ${reviewer} 正在后台质检… (不阻塞交互)`
				: `🧐 ${reviewer} 正在对方案与修改进行双盲质检${attempt}…`,
		};
	}
	if (type === "review_result") {
		const status = event.status;
		const reviewer = typeof event.reviewer === "string" ? event.reviewer : "评审模型";
		const isAsync = event.mode === "async";
		if (status === "rejected") {
			return {
				...current,
				stage: "reviewing",
				label: isAsync
					? `⚠️ ${reviewer} 质检提示已记录至对话`
					: `⚠️ ${reviewer} 质检驳回，主模型正在重新修正缺陷…`,
			};
		}
		if (status === "approved") {
			return {
				...current,
				stage: "responding",
				label: isAsync
					? `✅ ${reviewer} 质检通过`
					: `✅ ${reviewer} 质检通过，正在完成本轮交付…`,
			};
		}
	}
	if (type === "agent_end") {
		return {
			...current,
			stage: "responding",
			label: "正在整理结果并收尾…",
			toolName: undefined,
			toolStartedAt: undefined,
		};
	}
	if (type === "pi_turn_complete") {
		return {
			...current,
			stage: "responding",
			label: "回复已完成，正在同步状态…",
			toolName: undefined,
			toolStartedAt: undefined,
		};
	}
	if (isTerminalTurnEvent(type, event.status)) return undefined;
	if (type === "stream_error" || type === "pi_error") {
		return { ...current, stage: "error", label: "执行遇到问题，正在收尾…" };
	}
	if (type === "stream_closed") {
		return { ...current, stage: "error", label: "连接中断，正在恢复执行状态…" };
	}
	if (type === "abort" || type === "send_error") return undefined;
	return { ...current, startedAt: current.startedAt || now };
}

export function turnProgressFromEvent(
	current: TurnProgress | undefined,
	event: TurnProgressEvent,
	now = Date.now(),
): TurnProgress | undefined {
	return reduceTurnProgress(current, event, now);
}

/**
 * The short English activity verb for a turn. Both the main window's progress row
 * and the island render this, so the two surfaces always name the same activity
 * the same way — the Chinese `label` above is diagnostic copy, not display copy.
 */
export function turnVerb(progress: TurnProgress | undefined, seconds: number): string {
	if (!progress) return "Reasoning";
	if (progress.stage === "reviewing") return "Reviewing";
	if (progress.stage === "tool") {
		const tool = (progress.toolName || "").toLowerCase();
		if (tool.includes("bash") || tool.includes("terminal") || tool.includes("exec")) return "Executing";
		if (tool.includes("read") || tool.includes("find") || tool.includes("grep") || tool.includes("search"))
			return "Investigating";
		if (tool.includes("edit") || tool.includes("write") || tool.includes("patch")) return "Refactoring";
		if (tool.includes("subagent")) return "Orchestrating";
		if (tool.includes("mcp")) return "Interfacing";
		return "Operating";
	}
	if (progress.stage === "responding") return "Formulating";
	if (seconds >= 12) return "Illuminating";
	if (seconds >= 6) return "Synthesizing";
	if (seconds >= 3) return "Analyzing";
	return "Reasoning";
}

/**
 * How long the current model call has been waiting with no output.
 *
 * A turn spends real time with nothing to draw: the request is in flight and the provider has not
 * streamed a first token yet. The row shows a spinner, so without an explicit clock that wait reads
 * as "nothing happened". Measured from the last turn boundary rather than the submit, because a
 * long turn would otherwise report an ever-growing number that says nothing about this call.
 */
export function awaitingFirstTokenMs(progress: TurnProgress | undefined, now = Date.now()): number | undefined {
	if (!progress) return undefined;
	// Once output is streaming, or a tool is running, there is no silence to explain.
	if (progress.stage !== "submitted" && progress.stage !== "starting" && progress.stage !== "thinking") return undefined;
	const since = progress.lastEventAt ?? progress.startedAt;
	return Math.max(0, now - since);
}

/**
 * Name the wait honestly, and say which side owns it once the wait stops looking like normal latency.
 * The threshold is a display choice: below it a spinner is enough, above it the user deserves a number.
 */
export function awaitingFirstTokenLabel(waitedMs: number | undefined, showAfterMs = 2_000): string {
	if (waitedMs === undefined || waitedMs < showAfterMs) return "";
	const seconds = Math.floor(waitedMs / 1_000);
	if (waitedMs >= 15_000) return `已等待 ${seconds}s，模型仍未开始输出（请求已发出，可能是模型服务排队）`;
	return `已等待 ${seconds}s，等待模型响应`;
}
