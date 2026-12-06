import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { getAppSettings } from "../conversation-config.js";
import { appendCompaction, appendCompactionTrim, readAgentHistory } from "../journal.js";
import { historyChars, messageChars, trimLaneHistory } from "./history-trim.js";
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

export { messageChars, historyChars, trimLaneHistory } from "./history-trim.js";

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
			await appendCompactionTrim(sessionId, targetChars);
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
			// Persist the budget, not the trimmed array: without it the next read handed the same
			// 600k chars back and every turn compacted again.
			await appendCompactionTrim(sessionId, targetChars);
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
