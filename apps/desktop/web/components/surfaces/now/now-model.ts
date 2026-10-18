import type { AgentInstance, RunningTool } from "../../../types";
import type { PersonalGoalRecord } from "../../../lib/app-types";

export function projectGoals(
	goals: PersonalGoalRecord[],
	instances: AgentInstance[],
	workspace?: string,
) {
	if (!workspace) return [];
	const sessions = new Set(
		instances
			.filter((item) => item.cwd === workspace)
			.flatMap((item) =>
				[item.id, item.sessionId].filter((id): id is string => Boolean(id)),
			),
	);
	return goals.filter(
		(goal) => goal.activeSessionId && sessions.has(goal.activeSessionId),
	);
}

export function goalPercent(
	progress: number | null | undefined,
): number | undefined {
	return typeof progress === "number" && Number.isFinite(progress)
		? Math.round(Math.min(1, Math.max(0, progress)) * 100)
		: undefined;
}

export function activeTools(tools: RunningTool[]) {
	return tools.filter(
		(tool) => tool.status === "running" || tool.status === "updating",
	);
}
