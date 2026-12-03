import assert from "node:assert/strict";
import { test } from "vitest";

test("pending approval events replay to later subscribers once per connection", async () => {
	const { replayPendingApprovalEvents, forgetApprovalSocket } = await import("../dist/approval-event-replay.js");
	const frames = [];
	const socket = { destroyed: false, write: (frame) => frames.push(JSON.parse(frame)) };
	const approval = {
		sessionId: "session-a",
		event: { type: "jev_confirmation_requested", requestId: "approval-1" },
		deliveredTo: new Set(),
	};

	assert.equal(replayPendingApprovalEvents("session-b", socket, [approval]), 0);
	assert.equal(replayPendingApprovalEvents("session-a", socket, [approval]), 1);
	assert.equal(replayPendingApprovalEvents("session-a", socket, [approval]), 0);
	assert.equal(frames.length, 1);
	assert.equal(frames[0].sessionId, "session-a");
	assert.equal(frames[0].event.requestId, "approval-1");

	forgetApprovalSocket(socket, [approval]);
	assert.equal(replayPendingApprovalEvents("session-a", socket, [approval]), 1);
});

test("global subscribers recover pending approvals with their owning session identity", async () => {
	const { replayPendingApprovalEvents, forgetApprovalSocket } = await import("../dist/approval-event-replay.js");
	const frames = [];
	const socket = { destroyed: false, write: (frame) => frames.push(JSON.parse(frame)) };
	const pending = ["session-a", "session-b"].map((sessionId) => ({ sessionId, event: { type: "jev_confirmation_requested", requestId: sessionId }, deliveredTo: new Set() }));
	replayPendingApprovalEvents("*", socket, pending);
	assert.deepEqual(frames.map((frame) => frame.sessionId), ["session-a", "session-b"]);
	replayPendingApprovalEvents("session-a", socket, pending);
	assert.equal(frames.length, 2, "global and session subscriptions do not duplicate a pending card");
	forgetApprovalSocket(socket, pending);
	replayPendingApprovalEvents("*", socket, pending);
	assert.equal(frames.length, 4, "a reconnected listener recovers both pending cards");
	socket.destroyed = true;
	forgetApprovalSocket(socket, pending);
	assert.equal(replayPendingApprovalEvents("*", socket, pending), 0);
});
