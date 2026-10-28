import { describe, expect, it } from "vitest";
import { parseFollowUpReply, queuedFollowUpLabel } from "./follow-up-queue";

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
		// The Tauri wrapper used to answer `Ok(json!(true))` and throw the daemon's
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

describe("queuedFollowUpLabel", () => {
	it("names the slot when the daemon gave one", () => {
		expect(queuedFollowUpLabel(1)).toBe("排队中 #1");
		expect(queuedFollowUpLabel(8)).toBe("排队中 #8");
	});

	it("stays honest without a position", () => {
		expect(queuedFollowUpLabel(undefined)).toBe("排队中");
	});
});
