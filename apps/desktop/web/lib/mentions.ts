import type { ConversationModelOption } from "../types";

export interface MentionCandidate {
	label: string;
	model: string;
	all: boolean;
}

export interface MentionTarget {
	label: string;
	model: string;
}

/** @ 菜单的候选：第一项永远是「所有人」，其余按名字/模型键过滤。 */
export function mentionCandidates(
	models: Pick<ConversationModelOption, "provider" | "id" | "name">[],
	query: string,
	limit = 8,
): MentionCandidate[] {
	const needle = query.trim().toLowerCase();
	const all: MentionCandidate = { label: "所有人", model: "__all__", all: true };
	const matches = models
		.map((model) => ({ label: model.name, model: `${model.provider}/${model.id}`, all: false }))
		.filter(
			(candidate) =>
				!needle ||
				candidate.label.toLowerCase().includes(needle) ||
				candidate.model.toLowerCase().includes(needle),
		);
	return [all, ...matches].slice(0, Math.max(1, limit));
}

/** 把「所有人」展开成具体模型，并按模型键去重（重复 @ 不会重复请求）。 */
export function expandMentions(
	picked: MentionCandidate[],
	models: Pick<ConversationModelOption, "provider" | "id" | "name">[],
): MentionTarget[] {
	const targets = picked.flatMap((candidate) =>
		candidate.all
			? models.map((model) => ({ label: model.name, model: `${model.provider}/${model.id}` }))
			: [{ label: candidate.label, model: candidate.model }],
	);
	return targets.filter(
		(target, index) => targets.findIndex((other) => other.model === target.model) === index,
	);
}
