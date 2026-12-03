import assert from "node:assert/strict";
import { test } from "vitest";

test("command capture applies one byte ceiling to live updates and the final Pi result", async () => {
	const { createBoundedCommandOutputCapture } = await import("../dist/agent/capability-gateway.js");
	const capture = createBoundedCommandOutputCapture(64);
	const live = [];
	capture.write(Buffer.from("A".repeat(40)), (chunk) => live.push(chunk));
	capture.write(Buffer.from("B".repeat(40)), (chunk) => live.push(chunk));
	capture.write(Buffer.from("C".repeat(40)), (chunk) => live.push(chunk));
	const finalOutput = capture.result();
	assert.equal(capture.byteLength, 64);
	assert.equal(Buffer.byteLength(finalOutput), 64);
	assert.equal(Buffer.concat(live).length, 64, "the live UI stream receives no more than the same cap");
	assert.match(finalOutput, /command output truncated/);
	assert.equal(capture.wasTruncated, true);
});

test("command capture preserves short output without a truncation marker", async () => {
	const { createBoundedCommandOutputCapture } = await import("../dist/agent/capability-gateway.js");
	const capture = createBoundedCommandOutputCapture();
	capture.write(Buffer.from("short command output"));
	assert.equal(capture.result(), "short command output");
	assert.equal(capture.wasTruncated, false);
});
