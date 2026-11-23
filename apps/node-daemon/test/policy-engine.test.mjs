import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "vitest";

test("Policy Engine evaluates mandate, principal, workspace, and grant constraints deterministically", async () => {
	const { evaluateCapabilityPolicy } = await import("../dist/policy-engine.js");
	const now = "2026-11-10T12:00:00.000Z";
	const base = {
		mandate: { state: "active", expiresAt: "2026-11-10T13:00:00.000Z", workspaceRoot: resolve("/tmp/workspace") },
		grant: { scopePath: resolve("/tmp/workspace/src") },
		capability: "workspace.write",
		resource: resolve("/tmp/workspace/src/file.ts"),
		principalActive: true,
		ownerActive: true,
		now,
	};
	assert.deepEqual(evaluateCapabilityPolicy(base), { allowed: true, reason: "Mandate and grant permit this action" });
	assert.equal(evaluateCapabilityPolicy({ ...base, mandate: { ...base.mandate, state: "expired" } }).reason, "Mandate inactive or expired");
	assert.equal(evaluateCapabilityPolicy({ ...base, principalActive: false }).reason, "Principal disabled");
	assert.equal(evaluateCapabilityPolicy({ ...base, resource: resolve("/tmp/outside/secret") }).reason, "Resource is outside the mandate workspace");
	assert.equal(evaluateCapabilityPolicy({ ...base, resource: resolve("/tmp/workspace/other/file.ts") }).reason, "No active grant covers this capability and resource");
	assert.equal(evaluateCapabilityPolicy({ ...base, grant: undefined }).allowed, false);
	assert.equal(evaluateCapabilityPolicy({ ...base, mandate: { ...base.mandate, expiresAt: now } }).allowed, false);
});
