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
