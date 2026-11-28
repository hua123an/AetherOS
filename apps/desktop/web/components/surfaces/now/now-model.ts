import type { AgentInstance, RunningTool } from "../../../types";
import type { PersonalGoalRecord } from "../../../lib/app-types";
import type { WorkspaceWorldSummary, WorldEntityRecord } from "../../../api";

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

/** Convert observed workspace attributes into short, explicit facts for Now. */
export function workspaceFacts(entity: WorldEntityRecord | null | undefined): Array<{ label: string; value: string }> {
	const values = new Map((entity?.attributes ?? []).map(({ attribute, value }) => [attribute, value]));
	const facts: Array<{ label: string; value: string }> = [];
	const booleanFact = (key: string, label: string, yes: string, no: string) => {
		const value = values.get(key);
		if (typeof value === "boolean") facts.push({ label, value: value ? yes : no });
	};
	const countFact = (key: string, label: string) => {
		const value = values.get(key);
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) facts.push({ label, value: String(Math.trunc(value)) });
	};
	booleanFact("available", "路径", "可访问", "不可访问");
	booleanFact("isRepository", "仓库", "Git", "非 Git");
	const branch = values.get("branch");
	if (typeof branch === "string" && branch.trim()) facts.push({ label: "分支", value: branch.trim().slice(0, 80) });
	countFact("changedFileCount", "变更文件");
	countFact("activeSessionCount", "活跃会话");
	return facts;
}

const WORKSPACE_ATTRIBUTE_LABELS: Record<string, string> = {
	available: "路径",
	activeSessionCount: "活跃会话",
	isRepository: "仓库",
	branch: "分支",
	ahead: "领先提交",
	behind: "落后提交",
	changedFileCount: "变更文件",
	stagedFileCount: "暂存文件",
};

export function workspaceSummaryFacts(summary: WorkspaceWorldSummary): Array<{ label: string; value: string }> {
	const attributes = summary.attributes;
	const facts: Array<{ label: string; value: string }> = [];
	if (typeof attributes.available === "boolean") facts.push({ label: "路径", value: attributes.available ? "可访问" : "不可访问" });
	if (typeof attributes.isRepository === "boolean") facts.push({ label: "仓库", value: attributes.isRepository ? "Git" : "非 Git" });
	if (typeof attributes.branch === "string" && attributes.branch.trim()) facts.push({ label: "分支", value: attributes.branch.trim().slice(0, 80) });
	for (const key of ["changedFileCount", "stagedFileCount", "activeSessionCount", "ahead", "behind"] as const) {
		const value = attributes[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) facts.push({ label: WORKSPACE_ATTRIBUTE_LABELS[key]!, value: String(Math.trunc(value)) });
	}
	return facts;
}

function displayWorldValue(attribute: string, value: unknown): string {
	if (attribute === "available" && typeof value === "boolean") return value ? "可访问" : "不可访问";
	if (attribute === "isRepository" && typeof value === "boolean") return value ? "Git" : "非 Git";
	if (typeof value === "string") return value.trim().slice(0, 80) || "（空）";
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return "未知";
}

export function workspaceChangeFacts(summary: WorkspaceWorldSummary): string[] {
	return summary.changes.flatMap(({ attribute, from, to }) => {
		const label = WORKSPACE_ATTRIBUTE_LABELS[attribute];
		return label ? [`${label} ${displayWorldValue(attribute, from)} → ${displayWorldValue(attribute, to)}`] : [];
	});
}

/** Render only the World Model relation types explicitly supported by Now. */
export function workspaceSummaryRelations(summary: WorkspaceWorldSummary): string[] {
	return (summary.relations ?? []).flatMap((relation) => relation.predicate === "has_active_session"
		&& relation.objectType === "agent_session" && Number.isSafeInteger(relation.count) && relation.count > 0
		? [`工作区 → 活动会话（${relation.count}）`]
		: []);
}
