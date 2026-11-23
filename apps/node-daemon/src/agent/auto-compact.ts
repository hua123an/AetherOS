import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { getAppSettings } from "../conversation-config.js";
import { appendCompaction, readAgentHistory } from "../journal.js";
import { loadAetherPiModelConfig, parseModelReference } from "./model-config.js";
import { compactPiHistory } from "./pi.js";

/**
 * Compaction of long conversations, driven by the `autoCompact` setting.
 *
 * The switch has existed in Settings for a while but nothing read it, so histories only grew and
 * every turn shipped a bigger prompt — which is exactly what makes an upstream slow enough to look
 * dead. The trigger is prompt *characters* rather than tokens: the daemon never sees a trustworthy
 * token count before the request is sent, while characters are measurable and stable.
 *
 * Compaction is best-effort: a failure logs and lets the turn proceed with the history it had.
 */

/** ~50–60k tokens for mixed Chinese/English text; well inside the context of every model here. */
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

export function autoCompactPlan(history: readonly unknown[], options: { thresholdChars?: number } = {}) {
	const chars = historyChars(history);
	const userTurns = history.filter((message) => Boolean(message) && typeof message === "object" && (message as { role?: unknown }).role === "user").length;
	const threshold = options.thresholdChars ?? DEFAULT_AUTO_COMPACT_CHARS;
	return {
		chars,
		userTurns,
		threshold,
		needed: chars > threshold && userTurns > MIN_USER_TURNS,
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
	options: { thresholdChars?: number; onEvent?: (event: Record<string, unknown>) => void } = {},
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

	const plan = autoCompactPlan(history, configuredThreshold !== undefined ? { thresholdChars: configuredThreshold } : {});
	if (!plan.needed) return history;

	options.onEvent?.({ type: "compaction_started", chars: plan.chars, threshold: plan.threshold, auto: true });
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
		options.onEvent?.({ type: "compaction_finished", summaryChars: result.summaryChars, droppedUserTurns: result.droppedUserTurns, chars: plan.chars, auto: true });
		console.warn(`[auto-compact] ${sessionId}: ${plan.chars} chars → ${result.summaryChars} char summary, dropped ${result.droppedUserTurns} turns`);
		return await readAgentHistory(sessionId);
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
