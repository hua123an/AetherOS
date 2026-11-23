import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

const { capToolResultContent } = await import("../dist/agent/pi.js");

const text = (value) => [{ type: "text", text: value }];

describe("tool output cap for swarm lanes", () => {
	it("keeps a small result exactly as it was", () => {
		const content = text("ok");
		const capped = capToolResultContent(content, 100);
		expect(capped.dropped).toBe(0);
		expect(capped.content).toEqual(content);
	});

	it("truncates an oversized result and says how much is hidden", () => {
		const capped = capToolResultContent(text("x".repeat(5_000)), 1_000);
		expect(capped.dropped).toBe(1);
		const body = capped.content[0].text;
		expect(body.startsWith("x".repeat(1_000))).toBe(true);
		expect(body).toContain("tool output truncated: 5000 chars total, 4000 hidden");
		expect(body.length).toBeLessThan(1_200);
	});

	it("shares one budget across blocks and leaves non-text blocks alone", () => {
		const image = { type: "image", data: "abc" };
		const capped = capToolResultContent([...text("a".repeat(900)), image, ...text("b".repeat(900))], 1_000);
		expect(capped.dropped).toBe(1);
		expect(capped.content[1]).toBe(image);
		expect(capped.content[2].text.startsWith("b".repeat(100))).toBe(true);
		expect(capped.content[2].text).toContain("900 chars total");
	});

	it("leaves unexpected shapes untouched", () => {
		assert.deepEqual(capToolResultContent("plain string", 10), { content: "plain string", dropped: 0 });
		assert.deepEqual(capToolResultContent(null, 10), { content: null, dropped: 0 });
	});
});
