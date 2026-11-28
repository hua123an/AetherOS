import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopApi } from "./api";

describe("send message transport retry", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("reuses the same submission ID after an ambiguous daemon timeout", async () => {
		const invoke = vi.fn()
			.mockRejectedValueOnce(new Error("Request to daemon timed out"))
			.mockResolvedValueOnce({ type: "prompt", status: "duplicate" });
		vi.stubGlobal("window", { aether: { isNative: true, invoke } });

		const reply = await desktopApi.sendMessage("session-1", "do the task", [], "submission-1");

		expect(reply).toMatchObject({ status: "duplicate" });
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(invoke.mock.calls.map(([, args]) => args)).toEqual([
			{ instanceId: "session-1", message: "do the task", images: [], submissionId: "submission-1", sessionName: undefined },
			{ instanceId: "session-1", message: "do the task", images: [], submissionId: "submission-1", sessionName: undefined },
		]);
	});

	it("retries retryLastTurn with the same submissionId on ambiguous transport timeout", async () => {
		const invoke = vi.fn()
			.mockRejectedValueOnce(new Error("Request to daemon timed out"))
			.mockResolvedValueOnce({
				type: "retry",
				status: "duplicate",
				submissionId: "retry-1",
				sessionId: "session-1",
				userEntryId: "u-1",
				removedEntryIds: [],
			});
		vi.stubGlobal("window", { aether: { isNative: true, invoke } });

		const reply = await desktopApi.retryLastTurn({
			instanceId: "session-1",
			submissionId: "retry-1",
			targetEntryId: "a-1",
		});

		expect(reply).toMatchObject({ type: "retry", status: "duplicate", submissionId: "retry-1" });
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(invoke.mock.calls.map(([channel, args]) => [channel, args])).toEqual([
			["retry_last_turn", { instanceId: "session-1", submissionId: "retry-1", targetEntryId: "a-1" }],
			["retry_last_turn", { instanceId: "session-1", submissionId: "retry-1", targetEntryId: "a-1" }],
		]);
	});
});
