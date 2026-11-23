import assert from "node:assert/strict";
import { test } from "vitest";

test("Pi worker protocol authenticates and validates JSON IPC messages", async () => {
	const { signPiWorkerMessage, verifyPiWorkerMessage } = await import("../dist/agent/pi-worker-protocol.js");
	const secret = "worker-secret";
	const start = { id: "1", type: "start", secret, options: { cwd: "/workspace" }, tools: [{ name: "read", description: "Read", parameters: { type: "object" } }] };
	const signed = signPiWorkerMessage(secret, start);
	assert.deepEqual(verifyPiWorkerMessage(secret, signed), start);
	assert.equal(verifyPiWorkerMessage("wrong-secret", signed), null);
	assert.equal(verifyPiWorkerMessage(secret, { ...signed, options: { cwd: "/" } }), null);
	assert.equal(verifyPiWorkerMessage(secret, signPiWorkerMessage(secret, { id: "2", type: "wat" })), null);
	for (const message of [
		{ id: "3", type: "tool_update", requestId: "tool-1", update: { progress: 0.5 } },
		{ id: "4", type: "checkpoint_result", requestId: "checkpoint-1" },
		{ id: "5", type: "session_control_result", requestId: "control-1" },
		{ id: "7", type: "session_control", action: "steer", prompt: "continue", images: [] },
		{ id: "8", type: "session_control_result", requestId: "control-2", disposition: "queued" },
		{ id: "6", type: "mandate", mandateId: "mandate-1" },
	]) assert.deepEqual(verifyPiWorkerMessage(secret, signPiWorkerMessage(secret, message)), message);
});
