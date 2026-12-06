import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { getAppSettings } from "../conversation-config.js";
import { appendCompaction, readAgentHistory } from "../journal.js";
import { loadAetherPiModelConfig, parseModelReference, type AetherPiModelEntry } from "./model-config.js";
import { compactPiHistory } from "./pi.js";

/**
 * Compaction of long conversations, driven by the `autoCompact` setting.
 *
 * The switch has existed in Settings for a while but nothing read it, so histories only grew and
 * every turn shipped a bigger prompt — which is exactly what makes an upstream slow enough to look
 * dead. The budget combines model capacity with measured history characters and previous provider
 * input usage. Previous cached input is included when estimating hidden prompt overhead.
 *
 * Compaction is best-effort: a failure logs and lets the turn proceed with the history it had.
 */

/** Character fallback used when model context metadata is unavailable. */
export const DEFAULT_AUTO_COMPACT_CHARS = 150_000;
/** Pi refuses to compact at four turns or fewer, and a short chat does not need a summary. */
const MIN_USER_TURNS = 5;

export type AutoCompactSession = { cwd: string; model?: string; thinkingLevel?: string };

/** Text pressure of one message. Images are skipped: their base64 payload is not prompt growth. */
export function messageChars(message: unknown): number {
	if (!message || typeof message !== "object") return 0;
	const value = message as Record<string, unknown>;
	let total = 0;
	if (typeof value.content === "string") total += value.content.length;
	else if (Array.isArray(value.content)) {
		for (const block of value.content) {
			if (!block || typeof block !== "object") continue;
			const part = block as Record<string, unknown>;
			if (part.type === "image") continue;
			if (typeof part.text === "string") total += part.text.length;
			if (typeof part.thinking === "string") total += part.thinking.length;
			if (typeof part.arguments === "string") total += part.arguments.length;
			else if (part.arguments && typeof part.arguments === "object") total += JSON.stringify(part.arguments).length;
		}
	}
	if (Array.isArray(value.toolCalls)) {
		for (const call of value.toolCalls) {
			const args = (call as { function?: { arguments?: unknown } } | null)?.function?.arguments;
			if (typeof args === "string") total += args.length;
		}
	}
	return total;
}

export function historyChars(history: readonly unknown[]): number {
	return history.reduce<number>((total, message) => total + messageChars(message), 0);
}

export type ContextBudgetOptions = {
	thresholdChars?: number;
	contextWindow?: number;
	maxHistoryBytes?: number;
	reserveTokens?: number;
	prompt?: string;
	modelId?: string;
	providerId?: string;
};

/** Mixed-language estimate, including CJK text and tool JSON. */
function estimatedTokens(chars: number): number { return Math.ceil(chars / 2); }

export function autoCompactPlan(history: readonly unknown[], options: ContextBudgetOptions = {}) {
	const chars = historyChars(history);
	const userTurns = history.filter((message) => Boolean(message) && typeof message === "object" && (message as { role?: unknown }).role === "user").length;
	const toolResults = history.filter((message) => Boolean(message) && typeof message === "object" && (message as { role?: unknown }).role === "toolResult").length;
	let overheadTokens = 0;
	let prefixChars = 0;
	for (const message of history) {
		const assistant = message as { role?: string; model?: string; provider?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } | null;
		if (assistant?.role === "assistant" && assistant.usage
			&& (!options.modelId || assistant.model === options.modelId)
			&& (!options.providerId || assistant.provider === options.providerId)) {
			const usage = assistant.usage;
			const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
			if (Number.isFinite(input) && input > 0) overheadTokens = Math.max(overheadTokens, input - estimatedTokens(prefixChars));
		}
		prefixChars += messageChars(message);
	}
	const window = options.contextWindow;
	const contextThreshold = window && Number.isFinite(window) && window > 0
		? Math.max(0, Math.floor((window * 0.8 - Math.max(overheadTokens, window * 0.1)
			- (options.reserveTokens ?? 8192) - estimatedTokens(options.prompt?.length ?? 0)) * 2))
		: DEFAULT_AUTO_COMPACT_CHARS;
	const threshold = Math.min(options.thresholdChars ?? contextThreshold, contextThreshold);
	const bytes = Buffer.byteLength(JSON.stringify(history, (_key, value) =>
		value && typeof value === "object" && value.type === "image" ? { type: "image" } : value), "utf8");
	const byteLimit = options.maxHistoryBytes;
	const bytePressure = byteLimit !== undefined && byteLimit > 0 && bytes + Buffer.byteLength(options.prompt ?? "", "utf8") > byteLimit;
	const overBudget = chars > threshold || bytePressure;
	return {
		chars, bytes, byteLimit, userTurns, toolResults, threshold, overheadTokens,
		needed: overBudget && userTurns > MIN_USER_TURNS,
		trimNeeded: overBudget && userTurns <= MIN_USER_TURNS && toolResults > 0,
	};
}

/**
 * Compact when the conversation outgrew the budget, and hand back the history to run the turn with.
 * The caller must use the returned array: a successful compaction rewrites the journal.
 */
export async function autoCompactIfNeeded(
	sessionId: string,
	session: AutoCompactSession,
	history: AgentMessage[],
	options: ContextBudgetOptions & { onEvent?: (event: Record<string, unknown>) => void } = {},
): Promise<AgentMessage[]> {
	let enabled = true;
	let configuredThreshold = options.thresholdChars;
	try {
		const settings = await getAppSettings();
		if (settings.autoCompact === false) enabled = false;
		if (configuredThreshold === undefined && typeof settings.autoCompactChars === "number" && settings.autoCompactChars > 0) {
			configuredThreshold = settings.autoCompactChars;
		}
	} catch (error) {
		console.warn(`[auto-compact] could not read settings for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!enabled) return history;

	const config = await loadAetherPiModelConfig();
	const candidates = config.providers.flatMap((provider) => provider.models
		.filter((model) => model.id === session.model)
		.map((model) => ({ providerId: provider.providerId, modelId: model.id })));
	const reference = session.model
		? parseModelReference(session.model, config.providers) ?? (candidates.length === 1 ? candidates[0] : undefined)
		: config.defaultModel;
	const provider = config.providers.find((entry) => entry.providerId === reference?.providerId);
	const model = provider?.models.find((entry) => entry.id === reference?.modelId);
	const plan = autoCompactPlan(history, {
		...options,
		contextWindow: model?.contextWindow,
		maxHistoryBytes: model?.maxHistoryBytes,
		reserveTokens: model?.maxTokens,
		modelId: model?.id,
		providerId: provider?.providerId,
		...(configuredThreshold !== undefined ? { thresholdChars: configuredThreshold } : {}),
	});
	if (!plan.needed && !plan.trimNeeded) return history;

	// Few user turns (<= 5) bloated by dozens of bulky tool outputs: Pi's branch summarizer
	// refuses to compact <= 4 user turns, so elide older tool payloads while preserving recent tail.
	if (plan.trimNeeded) {
		const targetChars = Math.max(1_000, Math.round(Math.min(plan.threshold * 0.75, plan.byteLimit ? plan.byteLimit / 4 : Infinity)));
		const diet = trimLaneHistory(history, { maxChars: targetChars });
		if (diet.elided > 0 && diet.after < diet.before) {
			options.onEvent?.({ type: "compaction_finished", mode: "tool_trim", chars: diet.before, summaryChars: diet.after, elided: diet.elided, auto: true });
			console.warn(`[auto-compact] ${sessionId}: tool-heavy session trimmed ${diet.before} → ${diet.after} chars (${diet.elided} elided, ${plan.userTurns} user turns, ${plan.toolResults} tool results)`);
			return diet.history;
		}
		return history;
	}

	options.onEvent?.({ type: "compaction_started", chars: plan.chars, bytes: plan.bytes, byteLimit: plan.byteLimit, threshold: plan.threshold, auto: true });
	try {
		const config = await loadAetherPiModelConfig();
		const model = session.model ? parseModelReference(session.model, config.providers) ?? session.model : undefined;
		const result = await compactPiHistory({
			cwd: session.cwd,
			history,
			...(model ? { model } : {}),
			...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
			customInstructions: "Summarize this long working session for a coding agent that must continue it: keep decisions, file paths, commands, unresolved problems and user preferences; drop pleasantries and restatements.",
		});
		if (result.status !== "compacted") return history;
		await appendCompaction(sessionId, result.summary, result.droppedUserTurns);
		const compacted = await readAgentHistory(sessionId);
		options.onEvent?.({ type: "compaction_finished", summaryChars: result.summaryChars, droppedUserTurns: result.droppedUserTurns, chars: plan.chars, auto: true });
		console.warn(`[auto-compact] ${sessionId}: ${plan.chars} chars → ${result.summaryChars} char summary, dropped ${result.droppedUserTurns} turns`);

		// Pi decides how many turns to drop, and its choice does not have to close the gap to the
		// budget. This session hit that repeatedly: 1.2M chars, Pi dropped 19 turns each time leaving
		// ~477k, the budget was ~167k — so every turn compacted again, each one an LLM call that froze
		// the UI for ~30s. Close the remaining gap mechanically: trim older tool payloads until the
		// result fits, keeping the recent tail intact. Summary (semantics) first, trim (arithmetic)
		// second, and the loop is guaranteed to converge.
		// `model` here may be the raw "provider/model" string; the plan needs the catalogue entry.
		const fullModel: AetherPiModelEntry | undefined =
			reference ? provider?.models.find((entry) => entry.id === reference.modelId) : undefined;
		const afterPlan = autoCompactPlan(compacted, {
			...options,
			contextWindow: fullModel?.contextWindow,
			maxHistoryBytes: fullModel?.maxHistoryBytes,
			reserveTokens: fullModel?.maxTokens,
			modelId: fullModel?.id,
			providerId: provider?.providerId,
			...(configuredThreshold !== undefined ? { thresholdChars: configuredThreshold } : {}),
		});
		if (!afterPlan.needed && !afterPlan.trimNeeded) return compacted;
		const targetChars = Math.max(1_000, Math.round(Math.min(afterPlan.threshold * 0.75, afterPlan.byteLimit ? afterPlan.byteLimit / 4 : Infinity)));
		const diet = trimLaneHistory(compacted, { maxChars: targetChars });
		if (diet.elided > 0 && diet.after < diet.before) {
			console.warn(`[auto-compact] ${sessionId}: summary still over budget (${afterPlan.chars} chars), trimmed to ${diet.after}`);
			return diet.history;
		}
		return compacted;
	} catch (error) {
		// A failed compaction must not cost the user their turn: fall through with the old history.
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[auto-compact] ${sessionId}: compaction failed, continuing uncompacted: ${message}`);
		options.onEvent?.({ type: "compaction_failed", message, auto: true });
		return history;
	}
}

/* ------------------------------------------------------------------ */
/* Prompt diet: bound what a long-running lane re-sends on every wake  */
/* ------------------------------------------------------------------ */

/**
 * A swarm lane has no user turns, so Pi's compaction (which needs a user-anchored branch) can
 * never shrink it: the journal grows one assistant/tool pair per tool call and every wake ships
 * the whole thing again. A 700KB lane meant ~40 tool calls, each resending a quarter of a million
 * characters — which is the real reason a swarm "takes forever".
 *
 * The diet keeps the tail intact — the current assignment is what matters — and replaces the
 * payload of older tool results with a one-line marker. Structure is preserved (toolCall ids still
 * pair with their results), nothing is deleted from disk, and the model can still re-run a command
 * if it needs the output again.
 */
export const LANE_PROMPT_CHARS = 90_000;
/**
 * Messages at the end that are never touched: the turn it is in, not the history behind it.
 *
 * Kept tight on purpose. With the per-result cap at 12k characters a 24-message tail can still be
 * a quarter of a megabyte, which is exactly the size that makes a step slow.
 */
const LANE_KEEP_TAIL = 14;
/** Long assistant prose is the second-largest block after tool output. */
const LANE_TEXT_KEEP = 400;
/** Arguments above this are elided: a whole-file write is not worth re-sending on every wake. */
const LANE_ARGS_KEEP = 300;

export type LaneDiet = {
	history: AgentMessage[];
	before: number;
	after: number;
	/** content blocks whose payload was replaced with a marker */
	elided: number;
};

export function trimLaneHistory(
	history: readonly AgentMessage[],
	options: { maxChars?: number; keepTail?: number } = {},
): LaneDiet {
	const maxChars = options.maxChars ?? LANE_PROMPT_CHARS;
	const keepTail = options.keepTail ?? LANE_KEEP_TAIL;
	const before = historyChars(history);
	const untouched: AgentMessage[] = [...history];
	if (before <= maxChars) return { history: untouched, before, after: before, elided: 0 };

	const cut = Math.max(0, history.length - keepTail);
	let elided = 0;
	const next = history.map((message, index) => {
		if (index >= cut || !message || typeof message !== "object") return message;
		const value = message as Record<string, unknown>;
		const role = value.role;

		if (role === "toolResult") {
			const chars = messageChars(message);
			if (chars <= 240) return message;
			elided += 1;
			return {
				...value,
				content: [{ type: "text", text: `[${String(value.toolName ?? "tool")} output elided: ${chars} chars]` }],
			} as unknown as AgentMessage;
		}

		if (role !== "assistant" || !Array.isArray(value.content)) return message;
		let changed = false;
		const blocks = (value.content as unknown[]).flatMap((block) => {
			if (!block || typeof block !== "object") return [block];
			const part = block as Record<string, unknown>;
			if (part.type === "text" && typeof part.text === "string" && part.text.length > LANE_TEXT_KEEP) {
				changed = true;
				elided += 1;
				return [{ ...part, text: `${part.text.slice(0, LANE_TEXT_KEEP)}…` }];
			}
			if (part.type === "toolCall") {
				const args = part.arguments;
				const size = args === undefined ? 0 : JSON.stringify(args).length;
				if (size > LANE_ARGS_KEEP) {
					changed = true;
					elided += 1;
					return [{ ...part, arguments: { elided: `${size} chars of arguments omitted` } }];
				}
			}
			return [block];
		});
		if (!changed) return message;
		return { ...value, content: blocks } as unknown as AgentMessage;
	});

	let after = 0;
	let start = next.length;
	while (start > 0) {
		const size = messageChars(next[start - 1]);
		if (after + size > maxChars) break;
		after += size;
		start -= 1;
	}
	// A suffix may start halfway through a tool exchange. Drop its orphan results.
	while (next[start]?.role === "toolResult") {
		after -= messageChars(next[start]);
		start += 1;
	}
	const retained = next.slice(start);
	return { history: retained, before, after: historyChars(retained), elided: elided + start };
}
