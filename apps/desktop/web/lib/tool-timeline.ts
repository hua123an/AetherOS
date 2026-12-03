import type { RunningTool } from "../types";

/**
 * How long a finished tool stays on screen after it left the "running" list.
 *
 * The daemon delivers the tool's real result as a `toolResult` message, which
 * arrives on its own schedule. Dropping the tool from the live list the
 * instant it ends leaves a hole: the card disappears, the thread collapses,
 * and nothing occupies that space until the message lands a moment later.
 * Keeping a completed card for a short while bridges the gap and — because
 * the card keeps its height — the collapse does not happen at all.
 */
export const SETTLED_TOOL_TTL_MS = 2_500;

/** A tool that has ended but is still being shown, pending its result message. */
export type SettledTool = RunningTool & { settledAt: number };

/**
 * A tool as it should be rendered: either still running, or just finished and
 * waiting for its result message to arrive.
 */
export type VisibleTool = RunningTool;

export type ToolTimelineState = {
	/** Tools that are still executing. */
	running: RunningTool[];
	/** Tools that finished recently and are still shown. */
	settled: SettledTool[];
};

/**
 * Fold a `tool_execution_end` event into the running list.
 *
 * The tool is not removed — it moves to `settled` with its duration already
 * measured. Removing it outright is what produced the gap.
 */
export function markToolEnded(
	running: readonly RunningTool[],
	toolCallId: string,
	now: number,
): ToolTimelineState {
	const existing = running.find((tool) => tool.toolCallId === toolCallId);
	if (!existing) return { running: [...running], settled: [] };
	const completed: SettledTool = {
		...existing,
		status: existing.status === "failed" ? "failed" : "completed",
		completedAt: now,
		settledAt: now,
	};
	return {
		running: running.filter((tool) => tool.toolCallId !== toolCallId),
		settled: [completed],
	};
}

/**
 * Drop settled tools whose grace period has passed.
 *
 * A settled tool is removed early once its result message has landed, which
 * is signalled by the caller passing `settledToolIds` — the ids of tools whose
 * result the thread has already received.
 */
export function pruneSettledTools(
	settled: readonly SettledTool[],
	now: number,
	settledToolIds: ReadonlySet<string> = new Set(),
): SettledTool[] {
	return settled.filter(
		(tool) => !settledToolIds.has(tool.toolCallId) && now - tool.settledAt < SETTLED_TOOL_TTL_MS,
	);
}

/**
 * The tools to render, running first then settled.
 *
 * Both groups keep their identity across the transition, so the card that was
 * running becomes the card that finished instead of being replaced by a new
 * element — which is what kept the height stable.
 */
export function visibleTools(state: ToolTimelineState): VisibleTool[] {
	return [...state.running, ...state.settled];
}
