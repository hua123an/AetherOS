import { type ComponentProps } from "react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

// This intentionally invokes the component as a function. The harness keeps hook slots
// across rerenders, while still exposing effect cleanup for the remount case.
type HookHarness = {
	index: number;
	states: unknown[];
	refs: Array<{ current: unknown }>;
	cleanups: Array<(() => void) | undefined>;
};
let harness: HookHarness = { index: 0, states: [], refs: [], cleanups: [] };

vi.mock("react", async () => {
	const actual = await vi.importActual<typeof import("react")>("react");
	return {
		...actual,
		useState: <T>(initial: T | (() => T)) => {
			const index = harness.index++;
			const state = harness;
			if (!(index in state.states))
				state.states[index] =
					typeof initial === "function" ? (initial as () => T)() : initial;
			return [
				state.states[index] as T,
				(next: T | ((previous: T) => T)) => {
					state.states[index] =
						typeof next === "function"
							? (next as (previous: T) => T)(state.states[index] as T)
							: next;
				},
			] as const;
		},
		useRef: <T>(value: T) => {
			const index = harness.index++;
			if (!harness.refs[index]) harness.refs[index] = { current: value };
			return harness.refs[index] as { current: T };
		},
		useEffect: (effect: () => void | (() => void)) => {
			const index = harness.index++;
			harness.cleanups[index]?.();
			harness.cleanups[index] = effect() ?? undefined;
		},
		useMemo: <T>(factory: () => T) => factory(),
		useCallback: <T extends (...args: never[]) => unknown>(callback: T) =>
			callback,
	};
});

const actions = vi.hoisted(() => ({
	cards: [] as Array<{
		id: string;
		title: string;
		summary: string;
		actionType: string;
		createdAt: string;
	}>,
	execute: vi.fn(
		async (_card: unknown): Promise<{ success: boolean; message: string }> => ({
			success: true,
			message: "真实网关回执",
		}),
	),
	dismiss: vi.fn(async (_card: unknown) => true),
}));

vi.mock("../../../lib/agent-os", () => ({
	useAgentOS: () => ({
		goals: [],
		memories: [],
		openCards: actions.cards,
		activity: [],
		loading: false,
		runtimeSnapshot: {
			daemonRunning: false,
			instances: [],
			tasks: [],
			runs: [],
			health: {},
		},
		liveSession: { isStreaming: false, runningTools: [] },
		reload: vi.fn(async () => {}),
		executeCard: actions.execute,
		dismissCard: actions.dismiss,
	}),
}));

import { NowSurface } from "./now-surface";
import { draftStore } from "../../../lib/draft-store";

type Tree = {
	type?: unknown;
	props?: Record<string, any>;
	[key: string]: unknown;
};
function walk(node: unknown, visit: (element: Tree) => void): void {
	if (!node) return;
	if (Array.isArray(node)) {
		node.forEach((child) => walk(child, visit));
		return;
	}
	if (typeof node !== "object") return;
	const element = node as Tree;
	if (element.props) visit(element);
	if (element.props?.children) walk(element.props.children, visit);
}
function find(tree: unknown, predicate: (element: Tree) => boolean): Tree {
	let found: Tree | undefined;
	walk(tree, (element) => {
		if (!found && predicate(element)) found = element;
	});
	if (!found) throw new Error("expected element was not found");
	return found;
}
function inputOf(tree: unknown): Tree {
	return find(tree, (element) => element.type === "input");
}
function sendButton(tree: unknown): Tree {
	return find(
		tree,
		(element) =>
			element.type === "button" && element.props?.title === "交给对话面板执行",
	);
}
function alerts(tree: unknown): string[] {
	const values: string[] = [];
	walk(tree, (element) => {
		if (element.props?.role !== "alert") return;
		const collect = (node: unknown): void => {
			if (typeof node === "string") values.push(node);
			else if (Array.isArray(node)) node.forEach(collect);
			else if (node && typeof node === "object")
				collect((node as Tree).props?.children);
		};
		collect(element.props?.children);
	});
	return values;
}

const baseProps: ComponentProps<typeof NowSurface> = {
	onNavigate: vi.fn(),
	onSendPrompt: vi.fn(async () => {}),
	onOpenSettings: vi.fn(),
	sending: false,
};
function render(overrides: Partial<ComponentProps<typeof NowSurface>> = {}) {
	harness.index = 0;
	return NowSurface({ ...baseProps, ...overrides });
}
function rerender(overrides: Partial<ComponentProps<typeof NowSurface>> = {}) {
	return render(overrides);
}
function unmount() {
	harness.cleanups.forEach((cleanup) => cleanup?.());
}
function change(tree: unknown, value: string) {
	(
		inputOf(tree).props?.onChange as (event: {
			target: { value: string };
		}) => void
	)({ target: { value } });
}
function textContent(node: unknown): string {
	if (typeof node === "string") return node;
	if (Array.isArray(node)) return node.map(textContent).join("");
	if (node && typeof node === "object")
		return textContent((node as Tree).props?.children);
	return "";
}
function buttonWithText(tree: unknown, text: string): Tree {
	return find(
		tree,
		(element) =>
			element.type === "button" && textContent(element).includes(text),
	);
}

beforeEach(() => {
	draftStore.clearDraft("__today_draft__");
	actions.cards = [];
	actions.execute
		.mockReset()
		.mockResolvedValue({ success: true, message: "真实网关回执" });
	actions.dismiss.mockReset().mockResolvedValue(true);
	harness = { index: 0, states: [], refs: [], cleanups: [] };
	vi.stubGlobal(
		"setInterval",
		vi.fn(() => 1),
	);
	vi.stubGlobal("clearInterval", vi.fn());
	vi.stubGlobal(
		"setTimeout",
		vi.fn(() => 1),
	);
	vi.stubGlobal("clearTimeout", vi.fn());
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("NowSurface submission contract", () => {
	it("keeps the raw draft until a deferred send resolves, then clears it", async () => {
		let resolve!: () => void;
		const send = vi.fn(
			() =>
				new Promise<void>((done) => {
					resolve = done;
				}),
		);
		let tree = render({ onSendPrompt: send });
		change(tree, "  保留空格  ");
		tree = rerender({ onSendPrompt: send });
		const click = sendButton(tree).props?.onClick as () => Promise<void>;
		const pending = click();
		await Promise.resolve();
		expect(send).toHaveBeenCalledWith("保留空格");
		expect(draftStore.getDraft("__today_draft__")?.text).toBe("  保留空格  ");
		tree = rerender({ onSendPrompt: send });
		expect(inputOf(tree).props?.value).toBe("  保留空格  ");
		expect(sendButton(tree).props?.disabled).toBe(true);
		resolve();
		await pending;
		expect(draftStore.getDraft("__today_draft__")).toBeUndefined();
		expect(inputOf(rerender({ onSendPrompt: send })).props?.value).toBe("");
	});

	it("keeps the draft and shows a Chinese retryable alert on failure", async () => {
		const failure = new Error("network down");
		const send = vi.fn(async () => {
			throw failure;
		});
		let tree = render({ onSendPrompt: send });
		change(tree, "失败后重试");
		tree = rerender({ onSendPrompt: send });
		await (sendButton(tree).props?.onClick as () => Promise<void>)();
		tree = rerender({ onSendPrompt: send });
		expect(draftStore.getDraft("__today_draft__")?.text).toBe("失败后重试");
		expect(alerts(tree).join(" ")).toContain("发送失败，草稿已保留");
		expect(alerts(tree).join(" ")).toContain("network down");
	});

	it("allows retry after failure", async () => {
		let attempts = 0;
		const send = vi.fn(async () => {
			if (attempts++ === 0) throw new Error("temporary");
		});
		let tree = render({ onSendPrompt: send });
		change(tree, "retry");
		tree = rerender({ onSendPrompt: send });
		await (sendButton(tree).props?.onClick as () => Promise<void>)();
		tree = rerender({ onSendPrompt: send });
		await (sendButton(tree).props?.onClick as () => Promise<void>)();
		expect(send).toHaveBeenCalledTimes(2);
		expect(draftStore.getDraft("__today_draft__")).toBeUndefined();
	});

	it("restores the draft after unmount and remount", () => {
		let tree = render();
		change(tree, "跨挂载保留");
		unmount();
		harness = { index: 0, states: [], refs: [], cleanups: [] };
		tree = render();
		expect(inputOf(tree).props?.value).toBe("跨挂载保留");
	});

	it("preserves raw text when a real send rejects after the route unmounts", async () => {
		let reject!: (error: Error) => void;
		const send = vi.fn(
			() =>
				new Promise<void>((_resolve, fail) => {
					reject = fail;
				}),
		);
		let tree = render({ onSendPrompt: send });
		change(tree, "  切页后仍能重试  ");
		tree = rerender({ onSendPrompt: send });
		const pending = (sendButton(tree).props?.onClick as () => Promise<void>)();
		unmount();
		reject(new Error("late network failure"));
		await pending;
		harness = { index: 0, states: [], refs: [], cleanups: [] };
		tree = render({ onSendPrompt: send });
		expect(inputOf(tree).props?.value).toBe("  切页后仍能重试  ");
		expect(draftStore.getDraft("__today_draft__")?.text).toBe(
			"  切页后仍能重试  ",
		);
		expect(sendButton(tree).props?.disabled).toBe(false);
	});

	it("does not clear newer text entered while the original send is pending", async () => {
		let resolve!: () => void;
		const send = vi.fn(
			() =>
				new Promise<void>((done) => {
					resolve = done;
				}),
		);
		let tree = render({ onSendPrompt: send });
		change(tree, "旧文本");
		tree = rerender({ onSendPrompt: send });
		const pending = (sendButton(tree).props?.onClick as () => Promise<void>)();
		change(tree, "新文本");
		tree = rerender({ onSendPrompt: send });
		resolve();
		await pending;
		expect(draftStore.getDraft("__today_draft__")?.text).toBe("新文本");
	});

	it("prevents duplicate clicks while pending and respects external sending", async () => {
		let resolve!: () => void;
		const send = vi.fn(
			() =>
				new Promise<void>((done) => {
					resolve = done;
				}),
		);
		let tree = render({ onSendPrompt: send });
		change(tree, "一次");
		tree = rerender({ onSendPrompt: send });
		const click = sendButton(tree).props?.onClick as () => Promise<void>;
		const first = click();
		await click();
		expect(send).toHaveBeenCalledTimes(1);
		resolve();
		await first;
		tree = rerender({ onSendPrompt: send, sending: true });
		expect(sendButton(tree).props?.disabled).toBe(true);
	});

	it("ignores composing Enter but submits a normal Enter", async () => {
		const send = vi.fn(async () => {});
		let tree = render({ onSendPrompt: send });
		change(tree, "输入法");
		tree = rerender({ onSendPrompt: send });
		const keyDown = inputOf(tree).props?.onKeyDown as (event: any) => void;
		keyDown({ key: "Enter", nativeEvent: { isComposing: true }, keyCode: 13 });
		expect(send).not.toHaveBeenCalled();
		keyDown({ key: "Enter", nativeEvent: { isComposing: false }, keyCode: 13 });
		await Promise.resolve();
		expect(send).toHaveBeenCalledWith("输入法");
	});

	it("fills a shortcut suggestion into the draft without auto-sending, while navigation stays explicit", () => {
		const send = vi.fn(async () => {});
		const navigate = vi.fn();
		let tree = render({
			workspace: "/repo",
			onSendPrompt: send,
			onNavigate: navigate,
		});
		(buttonWithText(tree, "执行任务").props?.onClick as () => void)();
		tree = rerender({
			workspace: "/repo",
			onSendPrompt: send,
			onNavigate: navigate,
		});
		expect(inputOf(tree).props?.value).toContain("请结合我的当前目标和工作区 /repo");
		expect(send).not.toHaveBeenCalled();
		(buttonWithText(tree, "开始会话").props?.onClick as () => void)();
		expect(navigate).toHaveBeenCalledWith("chat");
		expect(send).not.toHaveBeenCalled();
	});

	it("keeps App's Today submission wired to a real Promise and rethrows after global notice", () => {
		const app = readFileSync(
			new URL("../../../App.tsx", import.meta.url),
			"utf8",
		);
		expect(app).toContain("onSendPrompt={sendTodayPrompt}");
		expect(app).toContain('sending={busy === "send-message"}');
		expect(app).toMatch(/async function sendTodayPrompt\s*\(prompt: string\)/);
		expect(app).toMatch(/await sendMessage\(prompt,\s*\[\]\)/);
		expect(app).toMatch(/setError\([`'\"][^`'\"]*发送失败，今日草稿已保留/);
		expect(app).toMatch(/catch[\s\S]*?setError[\s\S]*?throw\s+caught/);
	});
});

function textOf(node: unknown): string {
	if (typeof node === "string") return node;
	if (Array.isArray(node)) return node.map(textOf).join(" ");
	if (node && typeof node === "object")
		return textOf((node as Tree).props?.children);
	return "";
}
async function settleAction() {
	await Promise.resolve();
	await Promise.resolve();
}

describe("Today action gateway interactions", () => {
	beforeEach(() => {
		actions.cards = [
			{
				id: "card-1",
				title: "真实行动建议",
				summary: "等待确认",
				actionType: "git-review",
				createdAt: "2026-10-18T10:00:00Z",
			},
		];
	});

	it("disables action controls while pending and exposes the real receipt navigation", async () => {
		let resolve!: (result: { success: boolean; message: string }) => void;
		actions.execute.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		const navigate = vi.fn();
		let tree = render({ onNavigate: navigate });
		const execute = find(
			tree,
			(element) => element.props?.["aria-label"] === "执行建议：真实行动建议",
		);
		execute.props?.onClick();
		tree = rerender({ onNavigate: navigate });
		expect(
			find(
				tree,
				(element) => element.props?.["aria-label"] === "执行建议：真实行动建议",
			).props?.disabled,
		).toBe(true);
		expect(
			find(
				tree,
				(element) => element.props?.["aria-label"] === "忽略建议：真实行动建议",
			).props?.disabled,
		).toBe(true);
		resolve({ success: true, message: "网关执行结果" });
		await settleAction();
		tree = rerender({ onNavigate: navigate });
		expect(actions.execute).toHaveBeenCalledWith(actions.cards[0]);
		expect(textOf(tree)).toContain("网关执行结果");
		buttonWithText(tree, "查看回执").props?.onClick();
		expect(navigate).toHaveBeenCalledWith("activity");
	});

	it.each(["rejected", "thrown"])(
		"shows %s failures without claiming success and unlocks controls",
		async (kind) => {
			if (kind === "thrown")
				actions.execute.mockRejectedValueOnce(new Error("连接中断"));
			else
				actions.execute.mockResolvedValueOnce({
					success: false,
					message: "权限不足",
				});
			let tree = render();
			find(
				tree,
				(element) => element.props?.["aria-label"] === "执行建议：真实行动建议",
			).props?.onClick();
			await settleAction();
			tree = rerender();
			expect(textOf(tree)).toContain(
				kind === "thrown" ? "操作未完成：连接中断" : "执行失败：权限不足",
			);
			expect(textOf(tree)).not.toContain("已通过统一网关执行");
			expect(
				find(
					tree,
					(element) =>
						element.props?.["aria-label"] === "执行建议：真实行动建议",
				).props?.disabled,
			).toBe(false);
		},
	);

	it("dismisses through the existing gateway without executing the action", async () => {
		let tree = render();
		find(
			tree,
			(element) => element.props?.["aria-label"] === "忽略建议：真实行动建议",
		).props?.onClick();
		await settleAction();
		tree = rerender();
		expect(actions.dismiss).toHaveBeenCalledWith(actions.cards[0]);
		expect(actions.execute).not.toHaveBeenCalled();
		expect(textOf(tree)).toContain("已忽略：真实行动建议");
	});
});
