import { test } from "vitest";
import assert from "node:assert/strict";
import { compactSkillCatalog, compactRelaySkillMessages } from "../dist/agent/relay-prompt-budget.js";

test("relay skill index retains every callable skill and file while bounding UTF-8 descriptions", () => {
	const skills = Array.from({ length: 180 }, (_, i) => ({
		name: `skill-${i}`, filePath: `/skills/skill-${i}/SKILL.md`,
		description: "中文工具说明与适用场景".repeat(100),
	}));
	const catalog = compactSkillCatalog(skills, 12000);
	assert.ok(Buffer.byteLength(catalog) <= 12000);
	for (const skill of skills) assert.ok(catalog.includes(`${skill.name}\t${skill.filePath}`));
	assert.ok(!compactSkillCatalog([{...skills[0],disableModelInvocation:true}]).includes("/skills/skill-0"));
});

test("retry and continuation preserve system policy and tools while replacing only skill metadata", () => {
	const added = [{name:"read",description:"read a file",parameters:{type:"object"}}];
	const messages = [
		{role:"system",content:"Require approvals.\n<skills>large directory</skills>",toolsAdded:added,
			sections:{skills:"<skills>large directory</skills>",policy:"Keep all safety rules."},timestamp:1},
		{role:"user",content:[{type:"text",text:"do work"}],timestamp:2},
	];
	const compacted = compactRelaySkillMessages(messages,"name\t/skills/name/SKILL.md");
	assert.ok(compacted[0].content.includes("Require approvals."));
	assert.equal(compacted[0].sections.policy,"Keep all safety rules.");
	assert.equal(compacted[0].toolsAdded,added);
	assert.equal(compacted[1],messages[1]);
	assert.equal(messages[0].sections.skills,"<skills>large directory</skills>");
	assert.ok(!compacted[0].sections.skills.includes("large directory"));
});
