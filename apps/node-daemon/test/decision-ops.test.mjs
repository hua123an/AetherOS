import assert from "node:assert/strict";
import { test } from "vitest";

test("decision matrix exposes all eight actions and never executes without authority", async () => {
	const { evaluateDecision } = await import("../dist/decision-ops.js");
	const cases = [
		[{ importance: 0, relevance: 0 }, "IGNORE"],
		[{ importance: 1, relevance: 2, risk: 2 }, "REMEMBER"],
		[{ importance: 1, has_permission: false }, "SUGGEST"],
		[{ importance: 3, relevance: 3, expected_value: 3, has_permission: false }, "ASK"],
		[{ importance: 1, relevance: 2, confidence: 3, expected_value: 3, risk: 0, interruption_cost: 3, action_cost: 1, has_permission: true }, "PREPARE"],
		[{ importance: 3, relevance: 3, confidence: 3, expected_value: 3, risk: 0, interruption_cost: 0, action_cost: 1, has_permission: true }, "EXECUTE"],
		[{ importance: 3, relevance: 3, confidence: 3, expected_value: 3, risk: 0, interruption_cost: 0, action_cost: 1, has_permission: true, resumable: true }, "RESUME"],
		[{ importance: 3, relevance: 3, confidence: 1, has_permission: true }, "MONITOR"],
	];
	for (const [input, expected] of cases) assert.equal(evaluateDecision(input).action, expected);
	assert.equal(evaluateDecision({ importance: 3, relevance: 3, confidence: 3, expected_value: 3, has_permission: true, risk: 2 }).action, "ASK");
	assert.equal(evaluateDecision({ importance: 3, relevance: 3, confidence: 3, expected_value: 3, has_permission: true, resumable: true, confidence: 1 }).action, "MONITOR");
});

test("all 0-3 score combinations are deterministic, normalized, and authority-safe", async () => {
	const { evaluateDecision } = await import("../dist/decision-ops.js");
	const fields = ["importance", "relevance", "confidence", "expected_value", "risk", "interruption_cost", "action_cost"];
	const actions = new Set();
	for (let encoded = 0; encoded < 4 ** fields.length; encoded += 1) {
		let rest = encoded;
		const input = {};
		for (const field of fields) { input[field] = rest % 4; rest = Math.floor(rest / 4); }
		for (const has_permission of [false, true]) for (const resumable of [false, true]) {
			const result = evaluateDecision({ ...input, has_permission, resumable });
			assert.deepEqual(result, evaluateDecision({ ...input, has_permission, resumable }));
			actions.add(result.action);
			if (result.action === "EXECUTE") {
				assert.equal(has_permission, true);
				assert.equal(input.risk < 2, true);
				assert.equal(input.confidence, 3);
			}
			if (result.action === "RESUME") assert.equal(resumable, true);
		}
	}
	assert.deepEqual([...actions].sort(), ["ASK", "EXECUTE", "IGNORE", "MONITOR", "PREPARE", "REMEMBER", "RESUME", "SUGGEST"].sort());
	const rejected = evaluateDecision({ importance: 90, relevance: -4, confidence: 2.9, has_permission: 1 });
	assert.equal(rejected.action, "ASK");
	assert.deepEqual(rejected.metrics, { importance: 1, relevance: 1, confidence: 2, expected_value: 1, risk: 0, interruption_cost: 1, action_cost: 1, has_permission: false, resumable: false });
});

test("invalid and incomplete score vectors cannot become high-authority actions", async () => {
	const { evaluateDecision } = await import("../dist/decision-ops.js");
	const strong = { importance: 3, relevance: 3, confidence: 3, expected_value: 3, risk: 0, interruption_cost: 0, action_cost: 0, has_permission: true };
	for (const invalid of [4, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "3"]) {
		assert.equal(evaluateDecision({ ...strong, importance: invalid }).action, "ASK", `importance=${String(invalid)}`);
	}
	assert.equal(evaluateDecision({ ...strong, risk: undefined }).action, "ASK", "missing risk must not permit execution");
	assert.equal(evaluateDecision({ ...strong, risk: 2 }).action, "ASK");
	assert.equal(evaluateDecision({ importance: 1, relevance: 2, expected_value: 3, interruption_cost: 3, has_permission: true }).action, "ASK", "missing confidence must not permit preparation");
	const missingPermission = evaluateDecision({ ...strong, has_permission: undefined });
	assert.equal(missingPermission.action, "ASK", "omitted permission must not authorize execution");
	assert.equal(missingPermission.metrics.has_permission, false);
});
