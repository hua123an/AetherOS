import type { AgentMessage } from "@earendil-works/pi-agent-core";
type CatalogSkill = { name: string; filePath: string; description: string; disableModelInvocation?: boolean };

/** Keep every callable skill address while bounding optional discovery descriptions. */
export function compactSkillCatalog(skills: readonly CatalogSkill[], maxBytes = 12_000): string {
	const visible = skills.filter((skill) => !skill.disableModelInvocation);
	if (!visible.length) return "";
	const header = "Available skills (name, file, short discovery description). Read the full SKILL.md with read before using a skill. Resolve relative resources against its directory.\n";
	const rows = visible.map((skill) => `${skill.name}\t${skill.filePath}`);
	const baseBytes = Buffer.byteLength(header + rows.join("\n"), "utf8");
	const descriptionBudget = Math.max(0, Math.floor((maxBytes - baseBytes - visible.length * 3) / visible.length));
	return header + rows.map((row, index) => {
		let description = "";
		for (const character of visible[index]!.description.replace(/\s+/g, " ")) {
			if (Buffer.byteLength(description + character, "utf8") > descriptionBudget) break;
			description += character;
		}
		return description ? `${row}\t${description}` : row;
	}).join("\n");
}

/** Apply the same skill index on continue/retry, which can skip before_agent_start. */
export function compactRelaySkillMessages(messages: AgentMessage[], catalog: string): AgentMessage[] {
	if (!catalog) return messages;
	const section = `<skills>\n${catalog}\n</skills>`;
	return messages.map((message) => {
		if (message.role !== "system") return message;
		const content = typeof message.content === "string"
			? message.content.replace(/<skills>[\s\S]*?<\/skills>/g, () => section)
			: message.content.map((part) => ({ ...part, text: part.text.replace(/<skills>[\s\S]*?<\/skills>/g, () => section) }));
		return {
			...message, content,
			...(message.sections?.skills ? { sections: { ...message.sections, skills: section } } : {}),
		};
	});
}
