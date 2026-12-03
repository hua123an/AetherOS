import { describe, expect, it } from "vitest";
import { SendStopGate } from "./send-stop-gate";

describe("SendStopGate", () => {
	it("cancels an in-flight send before prompt dispatch", () => {
		const gate = new SendStopGate();
		gate.begin("submission-1", "session-1");
		expect(gate.request("session-1")).toBe(1);

		expect(gate.isRequested("submission-1")).toBe(true);
		gate.finish("submission-1");
		expect(gate.isRequested("submission-1")).toBe(false);
	});

	it("isolates Stop requests to the selected conversation", () => {
		const gate = new SendStopGate();
		gate.begin("submission-1", "session-1");
		gate.begin("submission-2", "session-2");
		expect(gate.request("session-2")).toBe(1);

		expect(gate.isRequested("submission-1")).toBe(false);
		expect(gate.consume("submission-2")).toBe(true);
	});

	it("retains a stop request when the prompt was already dispatched", () => {
		const gate = new SendStopGate();
		gate.begin("submission-1", "session-1");
		gate.request("session-1");

		// The caller consumes this after the IPC reply and follows with abort.
		expect(gate.consume("submission-1")).toBe(true);
		expect(gate.consume("submission-1")).toBe(false);
	});

	it("keeps a stop request made while a new conversation is being created", () => {
		const gate = new SendStopGate();
		gate.begin("submission-1");
		gate.request(undefined);
		gate.attach("submission-1", "new-session");

		expect(gate.isRequested("submission-1")).toBe(true);
	});
});
