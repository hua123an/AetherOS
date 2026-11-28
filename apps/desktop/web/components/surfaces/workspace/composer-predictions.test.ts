import { createElement, type ReactElement } from "react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationMessage } from "../../../types";
import { PredictionGate, PredictionRequests, predictionMessages, predictionTurnKey } from "../../../lib/composer-predictions";

type Effect = { deps?: unknown[]; cleanup?: () => void };
let index = 0;
let slots: unknown[] = [];
let pending: Array<() => void> = [];
vi.mock("react", async () => {
	const actual = await vi.importActual<typeof import("react")>("react");
	return { ...actual,
		useId: () => "prediction-test",
		useState: (initial: unknown) => {
			const i = index++;
			if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
			return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
		},
		useRef: (initial: unknown) => { const i = index++; return slots[i] ?? (slots[i] = { current: initial }); },
		useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
			const i = index++;
			const old = slots[i] as Effect | undefined;
			if (!old || deps.some((dep, j) => !Object.is(dep, old.deps?.[j]))) {
				pending.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
			}
		},
	};
});
import { ComposerPredictions, type ComposerPredictionsProps } from "./composer-predictions";
const assistant = (text = "已完成分析。"): ConversationMessage => ({ role: "assistant", content: text, timestamp: 2 });
const invoke = vi.fn();
const onAccept = vi.fn();
let testThread = 0;
const base: ComposerPredictionsProps = {
	threadId: "thread-a", sessionId: "session-a", provider: "provider", modelId: "model", draft: "", blocked: false,
	messages: [{ role: "user", content: "分析一下", timestamp: 1 }, assistant()], onAccept,
	children: createElement("textarea"),
};
let tree: ReactElement<Record<string, any>>;
function render(overrides: Partial<ComposerPredictionsProps> = {}) {
	index = 0;
	tree = ComposerPredictions({ ...base, ...overrides }) as ReactElement<Record<string, any>>;
	const effects = pending; pending = []; effects.forEach((effect) => effect());
	return tree;
}
function walk(node: any, predicate: (node: any) => boolean): any {
	if (!node || typeof node !== "object") return undefined;
	if (Array.isArray(node)) return node.map((item) => walk(item, predicate)).find(Boolean);
	if (predicate(node)) return node;
	return walk(node.props?.children, predicate);
}
function key(key: string, extra = {}) {
	const event = { key, target: { tagName: "TEXTAREA" }, nativeEvent: { isComposing: false },
		preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra };
	tree.props.onKeyDownCapture(event);
	return event;
}
async function ready(overrides: Partial<ComposerPredictionsProps> = {}) {
	render(overrides); await vi.advanceTimersByTimeAsync(350); render(overrides);
}
beforeEach(() => {
	index = 0; slots = []; pending = []; vi.useFakeTimers(); invoke.mockReset(); onAccept.mockReset();
	base.threadId = `thread-${++testThread}`; // Shared cache survives component remounts, not test turns.
	base.sessionId = `session-${testThread}`;
	invoke.mockResolvedValue({ prediction: "请列出下一步建议。" });
	vi.stubGlobal("window", { aether: { invoke }, addEventListener: vi.fn(), removeEventListener: vi.fn(),
		localStorage: { getItem: vi.fn(() => null), setItem: vi.fn() } });
});
afterEach(() => { for (const slot of slots) (slot as Effect)?.cleanup?.(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("composer prediction interaction", () => {
	it("requests only current thread text; Tab fills once and does not send", async () => {
		await ready(); expect(invoke).toHaveBeenCalledTimes(1);
		expect(invoke).toHaveBeenCalledWith("predict_next_message", { provider: "provider", modelId: "model", messages: [
			{ role: "user", content: "分析一下" }, { role: "assistant", content: "已完成分析。" },
		] });
		expect(key("Tab").preventDefault).toHaveBeenCalled();
		expect(onAccept).toHaveBeenCalledExactlyOnceWith("请列出下一步建议。");
		render(); expect(key("Tab").preventDefault).not.toHaveBeenCalled();
	});
	it.each(["Enter", "a"])("does not accept on %s", async (value) => {
		await ready(); expect(key(value).preventDefault).not.toHaveBeenCalled(); expect(onAccept).not.toHaveBeenCalled();
	});
	it("leaves modified Tab and IME composition untouched", async () => {
		await ready();
		for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { nativeEvent: { isComposing: true } }])
			expect(key("Tab", extra).preventDefault).not.toHaveBeenCalled();
		expect(onAccept).not.toHaveBeenCalled();
	});
	it("Escape dismisses permanently for this reply", async () => {
		await ready(); expect(key("Escape").stopPropagation).toHaveBeenCalled(); render();
		expect(key("Tab").preventDefault).not.toHaveBeenCalled();
		render({ draft: "mine" }); render(); await vi.advanceTimersByTimeAsync(400); expect(invoke).toHaveBeenCalledTimes(1);
	});
	it("never replaces typing even if prediction arrives late", async () => {
		let resolve!: (value: unknown) => void; invoke.mockImplementation(() => new Promise((done) => { resolve = done; }));
		render(); await vi.advanceTimersByTimeAsync(350);
		tree.props.onInputCapture(); render({ draft: "my own text" });
		resolve({ prediction: "wrong" }); await Promise.resolve(); render({ draft: "my own text" });
		expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined(); expect(onAccept).not.toHaveBeenCalled();
	});
	it("discards results when thread changes", async () => {
		let resolve!: (value: unknown) => void; invoke.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
		render(); await vi.advanceTimersByTimeAsync(350); render({ threadId: "thread-b", blocked: true });
		resolve({ prediction: "thread a" }); await Promise.resolve(); render({ threadId: "thread-b", blocked: true });
		expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined();
	});
	it.each([{ blocked: true }, { draft: " " }, { threadId: undefined }, { sessionId: undefined }, { sessionId: "" }, { messages: [{ role: "user", content: "new" }] as ConversationMessage[] }])("does not generate when ineligible %j", async (props) => {
		await ready(props); expect(invoke).not.toHaveBeenCalled();
	});
	it("allows abstention and silently ignores provider errors without retry", async () => {
		invoke.mockRejectedValue(new Error("provider unavailable")); await ready();
		expect(invoke).toHaveBeenCalledTimes(1); expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined();
	});
});

describe("prediction request deduplication", () => {
	it("waits for persisted session identity before issuing a request", async () => {
		await ready({ threadId: `temporary-${base.sessionId}`, sessionId: undefined });
		expect(invoke).not.toHaveBeenCalled();
		await ready({ threadId: `persisted-${base.sessionId}` });
		expect(invoke).toHaveBeenCalledTimes(1);
	});
	it.each(["pending", "completed", "abstained", "failed"])("reuses a %s request through temporary/unselected/persisted thread migration", async (outcome) => {
		let resolve!: (value: unknown) => void;
		if (outcome === "pending") invoke.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
		if (outcome === "abstained") invoke.mockResolvedValueOnce({ prediction: null });
		if (outcome === "failed") invoke.mockRejectedValueOnce(new Error("offline"));
		await ready({ threadId: `temporary-${base.sessionId}` });
		render({ threadId: undefined });
		await ready({ threadId: `persisted-${base.sessionId}` });
		// A remount cannot turn a migrated selection into a new billable turn —
		// except for abstentions/failures, which are retryable by design.
		for (const slot of slots) (slot as Effect)?.cleanup?.(); slots = []; pending = [];
		await ready({ threadId: `persisted-${base.sessionId}` });
		expect(invoke).toHaveBeenCalledTimes(outcome === "abstained" || outcome === "failed" ? 2 : 1);
		if (resolve) { resolve({ prediction: "迁移后的建议" }); await vi.advanceTimersByTimeAsync(0); }
		render({ threadId: `persisted-${base.sessionId}` });
		// Abstained/failed turns retried with the default successful mock, so the
		// ghost legitimately appears for every outcome here.
		expect(walk(tree, (node) => node.props?.role === "status")).toBeDefined();
	});
	it("preserves dismissal through thread-ID migration (typing only hides, never consumes)", async () => {
		await ready({ threadId: `temporary-${base.sessionId}` }); key("Escape");
		await ready({ threadId: `persisted-${base.sessionId}` });
		expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined();
		expect(invoke).toHaveBeenCalledTimes(1);
		const messages = [...base.messages, ...base.messages];
		render({ threadId: `temporary-${base.sessionId}`, messages, draft: "my draft" });
		await ready({ threadId: `persisted-${base.sessionId}`, messages });
		// The duplicated transcript is a NEW turn (user ordinal changed); the
		// typed draft only hid the ghost, so its prediction fires once...
		expect(invoke).toHaveBeenCalledTimes(2);
		// ...while the explicitly escaped original turn stays dead.
		render({ threadId: `persisted-${base.sessionId}` }); await vi.advanceTimersByTimeAsync(400); render();
		expect(invoke).toHaveBeenCalledTimes(2);
	});
	it("keeps identical transcripts in distinct persisted sessions isolated, including late results", async () => {
		let resolve!: (value: unknown) => void;
		invoke.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
		await ready();
		await ready({ sessionId: "other-session" });
		resolve({ prediction: "wrong session" }); await vi.advanceTimersByTimeAsync(0);
		render({ sessionId: "other-session" });
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(walk(tree, (node) => node.props?.role === "status").props.children).toBe("请列出下一步建议。");
	});
	it("reuses a completed request after busy/view/attachment eligibility changes", async () => {
		await ready();
		for (let i = 0; i < 3; i++) {
			render({ blocked: true }); await ready();
			expect(invoke).toHaveBeenCalledTimes(1);
			expect(walk(tree, (node) => node.props?.role === "status")).toBeDefined();
		}
	});
	it("ignores assistant timestamp/content reconciliation and provider/model changes within a turn", async () => {
		await ready();
		await ready({ messages: [base.messages[0], { ...assistant("已完成分析。补充结论。"), timestamp: 9000 }], modelId: "other" });
		expect(invoke).toHaveBeenCalledTimes(1);
	});
	it("shares an in-flight request across effect cleanup/replay and component remount", async () => {
		let resolve!: (value: unknown) => void;
		invoke.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
		render(); await vi.advanceTimersByTimeAsync(350);
		// React StrictMode replays effects without replacing refs/state.
		slots.forEach((slot, i) => { if ((slot as Effect)?.deps) { (slot as Effect).cleanup?.(); delete slots[i]; } });
		render(); await vi.advanceTimersByTimeAsync(350);
		// A real unmount also replaces the component-local PredictionGate.
		for (const slot of slots) (slot as Effect)?.cleanup?.(); slots = []; pending = [];
		render(); await vi.advanceTimersByTimeAsync(350);
		expect(invoke).toHaveBeenCalledTimes(1);
		resolve({ prediction: "只请求一次" }); await vi.advanceTimersByTimeAsync(0); render();
		expect(walk(tree, (node) => node.props?.role === "status")).toBeDefined();
	});
	it("cancels an unissued debounce without consuming the turn (StrictMode initial replay)", async () => {
		render(); await vi.advanceTimersByTimeAsync(100);
		slots.forEach((slot, i) => { if ((slot as Effect)?.deps) { (slot as Effect).cleanup?.(); delete slots[i]; } });
		await ready(); expect(invoke).toHaveBeenCalledTimes(1);
	});
	it("reuses a pending request when returning to a thread and rejects its late result elsewhere", async () => {
		let resolve!: (value: unknown) => void;
		invoke.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
		render(); await vi.advanceTimersByTimeAsync(350);
		render({ threadId: "elsewhere", blocked: true });
		resolve({ prediction: "original thread" }); await vi.advanceTimersByTimeAsync(0);
		render({ threadId: "elsewhere", blocked: true });
		expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined();
		await ready(); expect(invoke).toHaveBeenCalledTimes(1);
		expect(walk(tree, (node) => node.props?.role === "status")).toBeDefined();
	});
	it.each([null, "error"])("retries abstention/failure on the next eligibility window: %s", async (outcome) => {
		if (outcome === "error") invoke.mockRejectedValueOnce(new Error("offline"));
		else invoke.mockResolvedValueOnce({ prediction: null });
		await ready(); render({ blocked: true }); await ready();
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(walk(tree, (node) => node.props?.role === "status")).toBeDefined();
	});
	it("typing then clearing re-shows the turn suggestion without a second billable request", async () => {
		await ready(); expect(invoke).toHaveBeenCalledTimes(1);
		tree.props.onInputCapture(); render({ draft: "我先自己写" });
		expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined();
		render(); await vi.advanceTimersByTimeAsync(400); render();
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(walk(tree, (node) => node.props?.role === "status")).toBeDefined();
	});
	it("allows a new user turn even when both user and assistant text repeat", async () => {
		await ready();
		await ready({ messages: [...base.messages, ...base.messages] });
		expect(invoke).toHaveBeenCalledTimes(2);
		await ready({ threadId: "different-thread", sessionId: "different-session" }); expect(invoke).toHaveBeenCalledTimes(3);
	});
	it("keeps dismissal consumed through assistant snapshot changes", async () => {
		await ready(); key("Escape"); render();
		await ready({ messages: [base.messages[0], { ...assistant("更新后的正文"), timestamp: 1234 }] });
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(walk(tree, (node) => node.props?.role === "status")).toBeUndefined();
	});
});

describe("prediction boundaries", () => {
	it("excludes tools, custom messages, attachment payloads and reasoning", () => {
		const messages = [
			{ role: "toolResult", content: "tool secret" },
			{ role: "user", content: "visible\n<aether-attachments>secret</aether-attachments>" },
			{ role: "assistant", customType: "memory", content: "hidden memory" },
			{ role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "answer" }] },
		] as unknown as ConversationMessage[];
		expect(predictionMessages(messages)).toEqual([{ role: "user", content: "visible" }, { role: "assistant", content: "answer" }]);
	});
	it("caps context and invalidates stale or consumed turns", () => {
		const messages = predictionMessages(Array.from({ length: 20 }, () => assistant("a".repeat(5000))));
		expect(messages.length).toBeLessThanOrEqual(12); expect(messages.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(24000);
		const gate = new PredictionGate(); const version = gate.begin("a")!;
		expect(gate.current("a", version)).toBe(true); gate.begin("b"); expect(gate.current("a", version)).toBe(false);
		gate.consume("a"); expect(gate.begin("a")).toBeNull();
	});
	it("anchors turn identity to user ordinal/text, not volatile assistant snapshots", () => {
		const original = predictionTurnKey("a", base.messages);
		expect(predictionTurnKey("a", [base.messages[0], { ...assistant("changed"), timestamp: 99 }])).toBe(original);
		expect(predictionTurnKey("b", base.messages)).not.toBe(original);
		expect(predictionTurnKey("a", [...base.messages, ...base.messages])).not.toBe(original);
	});
	it("bounds settled history without evicting in-flight requests", async () => {
		let resolve!: (value: string | null) => void;
		const send = vi.fn().mockImplementationOnce(() => new Promise<string | null>((done) => { resolve = done; })).mockResolvedValue("ok");
		const cache = new PredictionRequests(send, 2);
		const payload = { provider: "p", modelId: "m", messages: [] };
		const pendingRequest = cache.request("pending", payload);
		for (const id of ["a", "b", "c"]) await cache.request(id, payload);
		expect(cache.request("pending", payload)).toBe(pendingRequest);
		await cache.request("b", payload); expect(send).toHaveBeenCalledTimes(4);
		await cache.request("a", payload); expect(send).toHaveBeenCalledTimes(5);
		resolve("done"); await pendingRequest;
	});
});
