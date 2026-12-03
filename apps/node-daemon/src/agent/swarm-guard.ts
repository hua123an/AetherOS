import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/**
 * The coordinator read-only guard.
 *
 * Antigravity keeps "the coordinator does not do the work" as prose in a skill. That is cheap and
 * it mostly works, but a coordinator that ignores prose quietly burns the whole point of a swarm:
 * two agents on one file, or one agent doing everything while N workers sleep. This is the same
 * rule with teeth, behind a setting that is off by default.
 *
 * `bash` is deliberately not guarded: running the tests or reading a log is legitimate coordinator
 * work, and a guard you cannot work around is a guard that breaks the normal flow.
 */

export const MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set(["write", "edit"]);

export const GUARD_MESSAGE = [
	"Blocked: this conversation is a swarm coordinator and its swarm still has live workers.",
	"The coordinator does not edit files: delegate it instead.",
	'  · swarm{action:"add", name, brief} — hand the change to a worker (the brief must be self-contained)',
	'  · swarm{action:"kill", name} — if the user wants you to do it yourself, kill the workers first',
].join("\n");

export type MutationGuardState = { active: boolean; workers: number };

/**
 * The guard is on unless it was explicitly turned off.
 *
 * A safety rail that defaults to off is a rail nobody uses: by the time the coordinator has
 * already done the work itself, turning it on is cleanup, not prevention. `swarmCoordinatorReadOnly`
 * exists so the rail can be removed, not so it has to be discovered.
 */
export function isCoordinatorGuardEnabled(settings: Record<string, unknown>): boolean {
	return settings.swarmCoordinatorReadOnly !== false;
}

/**
 * Wrap mutating tools so they refuse instead of editing.
 *
 * Pure on purpose: the host decides `active`, so the guard is unit-testable without a service,
 * a model, or a workspace.
 */
export function applyMutationGuard(
	tools: ToolDefinition[],
	state: MutationGuardState,
	message = GUARD_MESSAGE,
): ToolDefinition[] {
	if (!state.active) return tools;
	return tools.map((tool) => {
		if (!MUTATING_TOOL_NAMES.has(tool.name)) return tool;
		return {
			...tool,
			execute: async () => {
				throw new Error(message);
			},
		} as ToolDefinition;
	});
}
