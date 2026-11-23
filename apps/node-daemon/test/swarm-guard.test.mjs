import assert from "node:assert/strict";
import { test } from "vitest";

import { applyMutationGuard, GUARD_MESSAGE, isCoordinatorGuardEnabled, MUTATING_TOOL_NAMES } from "../dist/agent/swarm-guard.js";

/**
 * The read-only coordinator guard: a setting, not a personality.
 *
 * The point of these tests is the boundary — `write`/`edit` refuse, everything else (including
 * `bash`, which the coordinator legitimately uses for tests and logs) is untouched, and an
 * inactive guard returns the original tool list so nothing changes by accident.
 */

function tool(name) {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
	};
}

const names = (tools) => tools.map((entry) => entry.name);

test("inactive guard returns the same tool list untouched", () => {
	const tools = [tool("write"), tool("edit"), tool("read")];
	const guarded = applyMutationGuard(tools, { active: false, workers: 3 });
	assert.equal(guarded, tools);
	assert.deepEqual(names(guarded), names(tools));
});

test("active guard blocks write and edit but leaves the rest callable", async () => {
	const tools = [tool("write"), tool("edit"), tool("read"), tool("bash"), tool("grep")];
	const guarded = applyMutationGuard(tools, { active: true, workers: 2 });

	assert.deepEqual(names(guarded), ["write", "edit", "read", "bash", "grep"]);
	// Every mutating tool refuses...
	for (const name of MUTATING_TOOL_NAMES) {
		await assert.rejects(() => guarded.find((entry) => entry.name === name).execute(), /Blocked/);
	}
	// ...and everything else still runs.
	const read = await guarded.find((entry) => entry.name === "read").execute();
	assert.equal(read.content[0].text, "ok");
});

test("the refusal tells the model what to do instead of editing", async () => {
	const guarded = applyMutationGuard([tool("write")], { active: true, workers: 1 });
	await assert.rejects(
		() => guarded[0].execute(),
		(error) => {
			assert.match(error.message, /swarm\{action:"add"/);
			assert.match(error.message, /kill the workers first/);
			assert.ok(error.message.includes(GUARD_MESSAGE.split("\n")[0]));
			return true;
		},
	);
});

test("a custom message is used verbatim", async () => {
	const guarded = applyMutationGuard([tool("edit")], { active: true, workers: 1 }, "nope: delegate");
	await assert.rejects(() => guarded[0].execute(), /^Error: nope: delegate$/);
});

test("guard is on unless it was explicitly turned off", () => {
	assert.equal(isCoordinatorGuardEnabled({}), true);
	assert.equal(isCoordinatorGuardEnabled({ swarmCoordinatorReadOnly: true }), true);
	assert.equal(isCoordinatorGuardEnabled({ swarmCoordinatorReadOnly: false }), false);
	assert.equal(isCoordinatorGuardEnabled({ piPermissionMode: "bypass" }), true);
});
