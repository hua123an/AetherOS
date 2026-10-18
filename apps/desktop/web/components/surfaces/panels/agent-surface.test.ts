import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { SafetyStatus } from "../../../lib/app-types";

let harness: { index: number; states: unknown[] } = { index: 0, states: [] };
vi.mock("react", async () => {
	const actual = await vi.importActual<typeof import("react")>("react");
	return {
		...actual,
		useState: <T,>(initial: T | (() => T)) => {
			const index = harness.index++;
			if (!(index in harness.states)) harness.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
			return [harness.states[index] as T, (next: T) => { harness.states[index] = next; }] as const;
		},
		useEffect: () => undefined,
	};
});
vi.mock("../../../api", () => ({ desktopApi: { getSafetyStatus: vi.fn() } }));
import { desktopApi } from "../../../api";
import { AgentSurface } from "./agent-surface";

const healthy: SafetyStatus = {
	circuitState: { state: "healthy" }, autonomousActionAllowed: true,
	budgetReport: { total_limit: 100000, personal_limit: 30000, personal_reserved: 0, personal_used: 123,
		execution_limit: 70000, execution_reserved: 0, execution_used: 456, total_remaining: 99421, usage_ratio: 0.00579, is_warning: false },
	constraints: { timeoutMs: 1234, memoryLimitMb: 0, retryBudget: 0, concurrencyLimit: 3,
		outputLimitBytes: 0, toolCallLimit: 160, recursiveAgentDepth: 0, globalKillSwitch: false },
};

type Node = { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
function refreshButton(node: unknown): (() => void) | undefined {
	if (Array.isArray(node)) return node.map(refreshButton).find(Boolean);
	if (!node || typeof node !== "object") return;
	const element = node as Node;
	if (element.type === "button") return element.props?.onClick;
	return refreshButton(element.props?.children);
}
function render(safetyStatus?: SafetyStatus | null) {
	harness.index = 0;
	return AgentSurface({ safetyStatus });
}
function html(safetyStatus?: SafetyStatus | null) { return renderToStaticMarkup(render(safetyStatus)); }
async function refresh(safetyStatus?: SafetyStatus | null) {
	const click = refreshButton(render(safetyStatus));
	expect(click).toBeDefined();
	click!();
	await vi.waitFor(() => expect(harness.states[1]).toBe(false));
}

beforeEach(() => {
	harness = { index: 0, states: [] };
	vi.mocked(desktopApi.getSafetyStatus).mockReset();
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("AgentSurface honest safety telemetry", () => {
	it("starts without a fake healthy state, zero failures or default budget", () => {
		const markup = html();
		expect(markup).toContain("正在读取");
		expect(markup).not.toContain("healthy");
		expect(markup).not.toContain("30,000");
		expect(markup).toContain("— / — tok");
		expect(markup).toContain("未知（未提供队列遥测）");
		expect(markup).not.toContain("正常 (0 积压)");
	});

	it.each([undefined, null, {}])("treats an empty/invalid response (%s) as unknown", async (value) => {
		vi.mocked(desktopApi.getSafetyStatus).mockResolvedValueOnce(value as SafetyStatus);
		await refresh();
		const markup = html();
		expect(markup).toContain('role="alert"');
		expect(markup).toContain("安全状态获取失败");
		expect(markup).not.toContain("healthy");
	});

	it("invalidates a stale healthy reading on failure, then recovers on retry", async () => {
		expect(html(healthy)).toContain("healthy");
		vi.mocked(desktopApi.getSafetyStatus).mockRejectedValueOnce(new Error("IPC unavailable"));
		await refresh(healthy);
		const failed = html(healthy);
		expect(failed).toContain("IPC unavailable");
		expect(failed).toContain("当前状态未知");
		expect(failed).not.toContain("healthy");
		expect(failed).not.toContain("123 / 30,000");
		vi.mocked(desktopApi.getSafetyStatus).mockResolvedValueOnce(healthy);
		await refresh(healthy);
		const recovered = html(healthy);
		expect(recovered).toContain("healthy");
		expect(recovered).toContain("123 / 30,000 tok");
		expect(recovered).not.toContain('role="alert"');
		expect(recovered).toContain("超时 1234ms");
		expect(recovered).toContain("工具轮次 160");
	});

	it("does not present an old healthy reading while a refresh is pending", async () => {
		let resolve!: (value: SafetyStatus) => void;
		vi.mocked(desktopApi.getSafetyStatus).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
		refreshButton(render(healthy))!();
		const pending = html(healthy);
		expect(pending).toContain("正在读取");
		expect(pending).not.toContain("healthy");
		expect(pending).toContain("— / — tok");
		resolve(healthy);
		await vi.waitFor(() => expect(harness.states[1]).toBe(false));
		expect(html(healthy)).toContain("healthy");
	});

	it.each([
		[{ state: "degraded", consecutive_failures: 7 }, "7"],
		[{ state: "open", opened_at: 100, cooldown_ms: 1000 }, "未提供"],
		[{ state: "recovery", probe_successes: 2, required_successes: 3 }, "2 / 3 次成功"],
	] as const)("renders actual %s state and recovery details", (circuitState, detail) => {
		const markup = html({ ...healthy, circuitState });
		expect(markup).toContain(circuitState.state);
		expect(markup).toContain(detail);
		expect(markup).not.toContain("Canary Probing");
	});
});
