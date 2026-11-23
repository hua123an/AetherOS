import assert from "node:assert/strict";
import { test } from "vitest";
import { createSuperagentApplication } from "@aether/superagent";

function fixture({ route, existing } = {}) {
	const admissions = [];
	const repository = {
		getTicket: () => existing,
		admitTicket: (input) => { admissions.push(input); return { duplicate: false, ticket: { id: input.ticketId, title: input.title } }; },
		finishTicket: () => undefined,
	};
	const application = createSuperagentApplication({
		databasePath: "/fake/aether.db",
		assertWritesEnabled: () => undefined,
		exists: () => true,
		repository,
		worker: {
			start: async () => { throw new Error("worker intentionally unavailable in router contract test"); },
			getStatus: async () => ({ task: null }), queueFollowUp: async () => undefined, stop: () => false,
		},
		router: { route },
	});
	return { application, admissions };
}

test("auto route is persisted with its decision and dispatched to the selected worker profile", async () => {
	const { application, admissions } = fixture({ route: async () => ({ profileId: "review", reason: "The request asks for an inspection only." }) });
	const result = await application.submitSuperagentTicket("00000000-0000-4000-8000-000000000001", "Review this change without editing files", "/workspace");
	assert.equal(result.profileId, "review");
	assert.equal(result.routeReason, "The request asks for an inspection only.");
	assert.equal(admissions[0].profileId, "review");
	assert.deepEqual(admissions[0].route, { requested: "auto", reason: "The request asks for an inspection only." });
});

test("explicit worker profile bypasses the intelligent router", async () => {
	const { application, admissions } = fixture({ route: async () => { throw new Error("explicit profile must not call router"); } });
	const result = await application.submitSuperagentTicket("00000000-0000-4000-8000-000000000002", "Implement this change", "/workspace", "review");
	assert.equal(result.profileId, "review");
	assert.equal(result.routeReason, undefined);
	assert.equal(admissions[0].profileId, "review");
	assert.deepEqual(admissions[0].route, { requested: "review", reason: "Worker profile explicitly selected." });
});
