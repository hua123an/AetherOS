import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * Memory consolidation, proactive insights and composer predictions all call the same provider the
 * conversation uses. On a shared gateway those background calls queue against the reply the user is
 * waiting on, which is one reason the same model can feel instant in a CLI and slow in the app.
 * Background callers now yield while a foreground turn runs.
 */
test("background model work yields to a live turn and resumes afterwards", async () => {
	const { beginForegroundTurn, isForegroundTurnActive, resetForegroundTurns, shouldDeferBackgroundModelCall } = await import("../dist/agent/foreground-turn.js");
	resetForegroundTurns();
	assert.equal(isForegroundTurnActive(), false);
	assert.equal(shouldDeferBackgroundModelCall("background"), false, "idle: background work may run");
	assert.equal(shouldDeferBackgroundModelCall("foreground"), false);
	assert.equal(shouldDeferBackgroundModelCall(undefined), false, "callers that do not mark a purpose are never blocked");

	const end = beginForegroundTurn();
	assert.equal(isForegroundTurnActive(), true);
	assert.equal(shouldDeferBackgroundModelCall("background"), true, "a live turn wins the provider");
	assert.equal(shouldDeferBackgroundModelCall("foreground"), false, "the foreground call itself is never deferred");

	// Nested/concurrent turns keep the gate closed until the last one finishes.
	const endSecond = beginForegroundTurn();
	end();
	assert.equal(isForegroundTurnActive(), true, "a second turn still holds the gate");
	endSecond();
	assert.equal(isForegroundTurnActive(), false);

	// Releasing twice must not drive the counter negative and silently reopen the gate later.
	endSecond();
	assert.equal(isForegroundTurnActive(), false);
	const endThird = beginForegroundTurn();
	endThird();
	assert.equal(isForegroundTurnActive(), false);
});

test("the deferral error is distinguishable so callers can retry instead of failing", async () => {
	const { BackgroundModelCallDeferredError, beginForegroundTurn, resetForegroundTurns } = await import("../dist/agent/foreground-turn.js");
	const { completeWithAetherModel } = await import("../dist/agent/pi-completion.js");
	resetForegroundTurns();
	const end = beginForegroundTurn();
	try {
		await assert.rejects(
			() => completeWithAetherModel({
				providerId: "unused", modelId: "unused", context: { messages: [] }, purpose: "background",
			}),
			(error) => error instanceof BackgroundModelCallDeferredError,
			"a deferred background call fails before any provider request is made",
		);
	} finally {
		end();
	}
});
