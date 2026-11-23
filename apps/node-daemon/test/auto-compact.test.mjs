import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// The settings file is read from AETHER_DIR at call time, so the sandbox only needs to exist first.
const root = mkdtempSync(join(tmpdir(), "aether-auto-compact-"));
process.env.AETHER_DIR = join(root, "data");
mkdirSync(join(root, "data"), { recursive: true });

const { autoCompactIfNeeded, autoCompactPlan, historyChars, messageChars, trimLaneHistory } = await import(
	"../dist/agent/auto-compact.js"
);

const userTurn = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });

describe("auto compaction of long conversations", () => {
	it("counts prompt text, thinking and tool arguments, but not image payloads", () => {
		expect(messageChars({ role: "assistant", content: [{ type: "text", text: "abc" }] })).toBe(3);
		expect(messageChars({ role: "assistant", content: [{ type: "thinking", thinking: "abcd" }] })).toBe(4);
		expect(messageChars({ role: "assistant", toolCalls: [{ function: { arguments: "12345" } }] })).toBe(5);
		expect(messageChars({ role: "user", content: [{ type: "image", data: "x".repeat(50_000) }, { type: "text", text: "hi" }] })).toBe(2);
		expect(messageChars({ role: "user", content: "plain" })).toBe(5);
		expect(messageChars(null)).toBe(0);
		expect(historyChars([{ role: "user", content: "ab" }, { role: "assistant", content: "cde" }])).toBe(5);
	});

	it("plans a compaction only above the character budget and above four user turns", () => {
		const short = Array.from({ length: 6 }, () => userTurn("x"));
		expect(autoCompactPlan(short, { thresholdChars: 10_000 }).needed).toBe(false);

		const fewTurns = [userTurn("x".repeat(20_000))];
		expect(autoCompactPlan(fewTurns, { thresholdChars: 10_000 }).needed).toBe(false);
		expect(autoCompactPlan(fewTurns, { thresholdChars: 10_000 }).userTurns).toBe(1);

		const long = Array.from({ length: 6 }, () => userTurn("x".repeat(2_000)));
		const plan = autoCompactPlan(long, { thresholdChars: 10_000 });
		expect(plan.needed).toBe(true);
		expect(plan.chars).toBe(12_000);
	});

	it("does nothing when the user turned autoCompact off", async () => {
		// Settings live under <dataDir>/agent/, and are read on every call.
		mkdirSync(join(root, "data", "agent"), { recursive: true });
		writeFileSync(join(root, "data", "agent", "app_settings.json"), JSON.stringify({ autoCompact: false }));
		const events = [];
		const history = Array.from({ length: 8 }, () => userTurn("x".repeat(40_000)));
		const returned = await autoCompactIfNeeded("00000000-0000-4000-8000-000000000000", { cwd: root }, history, {
			thresholdChars: 1_000,
			onEvent: (event) => events.push(event.type),
		});
		expect(returned).toBe(history);
		expect(events).toEqual([]);
	});

	it("keeps the turn alive when compaction itself fails", async () => {
		writeFileSync(join(root, "data", "agent", "app_settings.json"), JSON.stringify({ autoCompact: true }));
		const events = [];
		const history = Array.from({ length: 8 }, () => userTurn("x".repeat(40_000)));
		const returned = await autoCompactIfNeeded("00000000-0000-4000-8000-000000000000", { cwd: root }, history, {
			thresholdChars: 1_000,
			onEvent: (event) => events.push(event.type),
		});
		expect(returned).toBe(history, "an uncompacted turn is better than a failed one");
		expect(events[0]).toBe("compaction_started");
		expect(events.at(-1)).toBe("compaction_failed");
	});

	it("honours an explicit threshold from settings", async () => {
		writeFileSync(join(root, "data", "app_settings.json"), JSON.stringify({ autoCompact: true, autoCompactChars: 5_000 }));
		const history = Array.from({ length: 6 }, () => userTurn("x".repeat(1_000)));
		// Already above the configured 5k characters: the plan (not the default 150k) decides.
		const plan = autoCompactPlan(history, { thresholdChars: 5_000 });
		expect(plan.needed).toBe(true);
	});
});

describe("prompt diet for swarm lanes", () => {
	const assistantCall = (id, argChars) => ({
		role: "assistant",
		content: [
			{ type: "text", text: "working" },
			{ type: "toolCall", id, name: "bash", arguments: { command: "x".repeat(argChars) } },
		],
	});
	const result = (id, chars) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "y".repeat(chars) }], isError: false });

	it("leaves a lane that is already small completely alone", () => {
		const history = [assistantCall("a", 10), result("a", 50)];
		const diet = trimLaneHistory(history);
		expect(diet.elided).toBe(0);
		expect(diet.after).toBe(diet.before);
		expect(diet.history).toHaveLength(2);
	});

	it("elides old tool payloads and keeps the tail — the current assignment — intact", () => {
		const old = [];
		for (let index = 0; index < 40; index += 1) old.push(assistantCall(`c${index}`, 2_000), result(`c${index}`, 4_000));
		const tail = [assistantCall("now", 2_000), result("now", 4_000)];
		const history = [...old, ...tail];

		const diet = trimLaneHistory(history, { maxChars: 20_000, keepTail: 2 });
		expect(diet.elided).toBeGreaterThan(50);
		expect(diet.after).toBeLessThan(diet.before / 4);
		// Structure survives: every tool call still has its result, and the tail is untouched.
		expect(diet.after).toBeLessThanOrEqual(20_000);
		expect(diet.history).toHaveLength(history.length);
		expect(diet.history.at(-1)).toEqual(history.at(-1));
		expect(diet.history.at(-2)).toEqual(history.at(-2));
		expect(diet.history[1].content[0].text).toContain("elided");
		expect(diet.history[0].content[1].arguments.elided).toContain("omitted");
	});

	it("drops whole old exchanges when the protected tail alone exceeds the cap", () => {
		const history = [assistantCall("old", 10), result("old", 2_000), assistantCall("new", 10), result("new", 100)];
		const diet = trimLaneHistory(history, { maxChars: 500, keepTail: 4 });
		expect(diet.history).toEqual(history.slice(-2));
		expect(diet.after).toBeLessThanOrEqual(500);
	});

	it("keeps short assistant prose and short results verbatim", () => {
		const history = [assistantCall("a", 10), result("a", 100), assistantCall("b", 2_000), result("b", 4_000)];
		const diet = trimLaneHistory(history, { maxChars: 1_500, keepTail: 0 });
		expect(diet.history[0]).toEqual(history[0]);
		expect(diet.history[1]).toEqual(history[1]);
	});
});
