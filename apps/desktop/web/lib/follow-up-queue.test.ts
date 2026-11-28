import { describe, expect, it } from "vitest";
import { followUpQueueEventMessage, parseFollowUpReply, queuedFollowUpLabel, reconcileQueuedFollowUp, shouldApplyFollowUpSnapshot } from "./follow-up-queue";

describe("parseFollowUpReply", () => {
	it("reads the daemon's honest `started` reply (no queue badge)", () => {
		expect(
			parseFollowUpReply({ type: "follow_up", status: "started", sessionId: "s1", images: 2 }),
		).toEqual({ status: "started", images: 2 });
	});

	it("reads `queued` with the position the queue assigned", () => {
		// This is the whole point of D4b: the daemon says the message is parked and
		// where. Anything that drops `status`/`position` here loses that fact.
		expect(
			parseFollowUpReply({ type: "follow_up", status: "queued", position: 2, images: 0 }),
		).toEqual({ status: "queued", position: 2, images: 0 });
		expect(
			parseFollowUpReply({ type: "follow_up", status: "queued", position: 1, durable: false }),
		).toEqual({ status: "queued", position: 1, images: 0, durable: false });
	});

	it("keeps a queued reply without a usable position as queued", () => {
		expect(parseFollowUpReply({ status: "queued" })).toEqual({ status: "queued", position: undefined, images: 0 });
		expect(parseFollowUpReply({ status: "queued", position: 0 })).toEqual({
			status: "queued",
			position: undefined,
			images: 0,
		});
		expect(parseFollowUpReply({ status: "queued", position: "2" })).toEqual({
			status: "queued",
			position: undefined,
			images: 0,
		});
	});

	it("does not invent a queue slot for the legacy bare `true` reply", () => {
		// The old desktop wrapper could answer `true` and throw the daemon's
		// reply away (D4b). If that regresses, the composer must stay silent rather
		// than claim a position it was never told.
		expect(parseFollowUpReply(true)).toEqual({ status: "unconfirmed" });
		expect(parseFollowUpReply(false)).toEqual({ status: "unconfirmed" });
		expect(parseFollowUpReply(undefined)).toEqual({ status: "unconfirmed" });
		expect(parseFollowUpReply(null)).toEqual({ status: "unconfirmed" });
		expect(parseFollowUpReply("started")).toEqual({ status: "unconfirmed" });
		expect(parseFollowUpReply([{ status: "queued", position: 1 }])).toEqual({ status: "unconfirmed" });
		expect(parseFollowUpReply({ status: "something_else" })).toEqual({ status: "unconfirmed" });
	});

	it("leaves a rejected follow-up (full queue) to the caller's error path", () => {
		// The daemon rejects a full queue instead of answering, so there is no reply
		// shape to parse; the UI turns the thrown error into the error banner. The
		// parser must not swallow that into a "queued" success.
		const fullQueueError = new Error("follow-up queue for session s1 is full (8 pending)");
		expect(() => parseFollowUpReply(fullQueueError)).not.toThrow();
		expect(parseFollowUpReply(fullQueueError)).toEqual({ status: "unconfirmed" });
	});
});

describe("shouldApplyFollowUpSnapshot", () => {
	it("rejects a snapshot made stale by a newer follow-up reply", () => {
		expect(shouldApplyFollowUpSnapshot(4, 5, 2, 2)).toBe(false);
	});

	it("rejects an older concurrent snapshot", () => {
		expect(shouldApplyFollowUpSnapshot(4, 4, 2, 3)).toBe(false);
	});

	it("accepts the latest snapshot for an unchanged queue", () => {
		expect(shouldApplyFollowUpSnapshot(4, 4, 3, 3)).toBe(true);
	});
});

describe("reconcileQueuedFollowUp", () => {
	it("clears uncertainty after reconnect while preserving known non-durability", () => {
		expect(reconcileQueuedFollowUp({ position: 2, durable: false, uncertain: true }, 1)).toEqual({
			position: undefined,
			durable: false,
			uncertain: false,
		});
	});

	it("clears the notice when the daemon confirms the queue drained", () => {
		expect(reconcileQueuedFollowUp({ durable: false, uncertain: true }, 0)).toBeUndefined();
	});
});

describe("queuedFollowUpLabel", () => {
	it("names the slot when the daemon gave one", () => {
		expect(queuedFollowUpLabel(1)).toBe("排队中 #1");
		expect(queuedFollowUpLabel(8)).toBe("排队中 #8");
	});

	it("stays honest without a position", () => {
		expect(queuedFollowUpLabel(undefined)).toBe("排队中");
	});
});

describe("followUpQueueEventMessage", () => {
	it("tells the user a failed start is retained and will retry", () => {
		expect(followUpQueueEventMessage("follow_up_failed", { error: "worker unavailable" })).toContain("已保留在队列中并会继续重试");
	});

	it("does not report an already accepted submission as discarded", () => {
		expect(followUpQueueEventMessage("follow_up_dropped", {
			count: 2,
			reason: "this submission was already accepted; it is not run twice",
		})).toContain("daemon 已接受 2 条追问");
	});

	it("does not expose restart breaker internals in the user notice", () => {
		const message = followUpQueueEventMessage("follow_up_dropped", {
			reason: "restart_limit",
			error: "restart_limit_reached: retry budget exhausted",
		});
		expect(message).toContain("可以手动重新发送");
		expect(message).not.toContain("restart_limit_reached");
	});

	it("keeps stop wording for an actual queue drop", () => {
		expect(followUpQueueEventMessage("follow_up_dropped", { count: 3 })).toContain("3 条排队中的追问已丢弃");
	});
});
