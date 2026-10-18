import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

type Harness = { index: number; slots: any[]; effects: Array<() => void> };
const fresh = (): Harness => ({ index: 0, slots: [], effects: [] });
let harness = fresh();
const sameDeps = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
vi.mock("react", async () => ({
	...await vi.importActual<typeof import("react")>("react"),
	useState: (initial: any) => {
		const h = harness, i = h.index++;
		if (!(i in h.slots)) h.slots[i] = typeof initial === "function" ? initial() : initial;
		return [h.slots[i], (next: any) => { h.slots[i] = typeof next === "function" ? next(h.slots[i]) : next; }];
	},
	useRef: (initial: any) => {
		const h = harness, i = h.index++;
		return h.slots[i] ??= { current: initial };
	},
	useCallback: (callback: any, deps: unknown[]) => {
		const h = harness, i = h.index++;
		if (!sameDeps(h.slots[i]?.deps, deps)) h.slots[i] = { deps, callback };
		return h.slots[i].callback;
	},
	useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
		const h = harness, i = h.index++;
		if (sameDeps(h.slots[i]?.deps, deps)) return;
		h.effects.push(() => {
			h.slots[i]?.cleanup?.();
			h.slots[i] = { deps, cleanup: effect() };
		});
	},
}));
vi.mock("../../../api", () => ({ desktopApi: {
	getGitStatus: vi.fn(), getGitBranches: vi.fn(), getGitDiff: vi.fn(), gitStage: vi.fn(),
} }));
import { desktopApi } from "../../../api";
import { useGitStatus } from "../../../lib/use-git-status";
import { GitSurface, type GitSurfaceProps } from "./git-surface";
import type { GitStatusResult } from "../../../types";

function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
const status = (branch: string): GitStatusResult => ({ isRepo: true, branch, files: [
	{ path: `${branch}.ts`, status: "modified", staged: false },
] } as GitStatusResult);
function render<T>(fn: () => T): T {
	harness.index = 0;
	const value = fn();
	const effects = harness.effects.splice(0);
	effects.forEach((effect) => effect());
	return value;
}
function unmount() { harness.slots.forEach((slot) => slot?.cleanup?.()); }
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function walk(node: any, visit: (node: any) => void) {
	if (!node || typeof node !== "object") return;
	if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
	if (node.props) { visit(node); walk(node.props.children, visit); }
}
function find(tree: any, predicate: (node: any) => boolean): any {
	let found: any;
	walk(tree, (node) => { if (!found && predicate(node)) found = node; });
	if (!found) throw new Error("element not found");
	return found;
}
let panelKey: string | null = null;
function panel(cwd: string, onRefresh = vi.fn()) {
	const wrapper = GitSurface({ cwd, gitStatus: status(cwd), onRefresh }) as ReactElement<GitSurfaceProps>;
	if (panelKey !== wrapper.key) {
		unmount(); harness = fresh(); panelKey = wrapper.key;
	}
	return render(() => (wrapper.type as (props: GitSurfaceProps) => ReactElement)(wrapper.props));
}

beforeEach(() => { harness = fresh(); panelKey = null; vi.resetAllMocks(); });

describe("Git status IPC workspace isolation", () => {
	it("keeps B when B resolves before delayed A, and clears A on the first B render", async () => {
		const a = deferred<GitStatusResult>(), b = deferred<GitStatusResult>();
		vi.mocked(desktopApi.getGitStatus).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
		render(() => useGitStatus("A"));
		let result = render(() => useGitStatus("B"));
		expect(result.gitStatus).toBeNull();
		expect(result.gitLoading).toBe(true);
		b.resolve(status("B")); await flush();
		expect(render(() => useGitStatus("B")).gitStatus?.branch).toBe("B");
		a.resolve(status("A")); await flush();
		result = render(() => useGitStatus("B"));
		expect(result.gitStatus?.branch).toBe("B");
		expect(result.gitLoading).toBe(false);
		expect(desktopApi.getGitStatus).toHaveBeenNthCalledWith(1, "A");
		expect(desktopApi.getGitStatus).toHaveBeenNthCalledWith(2, "B");
	});

	it("does not let an old rejection clear B or stop B's loading", async () => {
		const a = deferred<GitStatusResult>(), b = deferred<GitStatusResult>();
		vi.mocked(desktopApi.getGitStatus).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
		render(() => useGitStatus("A")); render(() => useGitStatus("B"));
		a.reject(new Error("late A")); await flush();
		expect(render(() => useGitStatus("B")).gitLoading).toBe(true);
		b.resolve(status("B")); await flush();
		expect(render(() => useGitStatus("B")).gitStatus?.branch).toBe("B");
	});

	it("hides a loaded A immediately, and rejects an old A refresh handler", async () => {
		vi.mocked(desktopApi.getGitStatus).mockResolvedValue(status("A"));
		const old = render(() => useGitStatus("A")); await flush();
		expect(render(() => useGitStatus("A")).gitStatus?.branch).toBe("A");
		const b = deferred<GitStatusResult>();
		vi.mocked(desktopApi.getGitStatus).mockReturnValue(b.promise);
		expect(render(() => useGitStatus("B")).gitStatus).toBeNull();
		await old.loadGitStatus();
		expect(desktopApi.getGitStatus).toHaveBeenCalledTimes(2);
	});

	it("uses request generations for same-cwd refreshes and A → B → A", async () => {
		const first = deferred<GitStatusResult>(), second = deferred<GitStatusResult>(), b = deferred<GitStatusResult>(), last = deferred<GitStatusResult>();
		vi.mocked(desktopApi.getGitStatus).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(b.promise).mockReturnValueOnce(last.promise);
		const a = render(() => useGitStatus("A"));
		const refresh = a.loadGitStatus();
		second.resolve(status("A-new")); await refresh;
		first.resolve(status("A-old")); await flush();
		expect(render(() => useGitStatus("A")).gitStatus?.branch).toBe("A-new");
		render(() => useGitStatus("B")); render(() => useGitStatus("A"));
		last.resolve(status("A-return")); await flush();
		b.resolve(status("B-old")); await flush();
		expect(render(() => useGitStatus("A")).gitStatus?.branch).toBe("A-return");
	});

	it("invalidates pending work when there is no workspace or the hook unmounts", async () => {
		const a = deferred<GitStatusResult>();
		vi.mocked(desktopApi.getGitStatus).mockReturnValue(a.promise);
		const previous = render(() => useGitStatus("A"));
		render(() => useGitStatus(undefined));
		a.resolve(status("A")); await flush();
		const empty = render(() => useGitStatus(undefined));
		expect(empty.gitStatus).toBeNull(); expect(empty.gitLoading).toBe(false);
		await previous.loadGitStatus(); expect(desktopApi.getGitStatus).toHaveBeenCalledTimes(1);
		render(() => useGitStatus("A")); unmount();
		const before = harness.slots.slice(); await flush();
		expect(harness.slots).toEqual(before);
	});
});

describe("GitSurface workspace state", () => {
	it("resets draft/menu/file/diff and ignores delayed A branches/diff after B mounts", async () => {
		const branchesA = deferred<any>(), branchesB = deferred<any>();
		const diffA = deferred<any>(), diffB = deferred<any>();
		vi.mocked(desktopApi.getGitBranches).mockReturnValueOnce(branchesA.promise).mockReturnValueOnce(branchesB.promise);
		vi.mocked(desktopApi.getGitDiff).mockReturnValueOnce(diffA.promise).mockReturnValueOnce(diffB.promise);
		let tree = panel("A"); tree = panel("A");
		find(tree, (n) => n.type === "textarea").props.onChange({ target: { value: "A draft" } });
		find(tree, (n) => n.props.className === "git-branch-button").props.onClick();
		tree = panel("A");
		expect(find(tree, (n) => n.type === "textarea").props.value).toBe("A draft");
		tree = panel("B");
		expect(find(tree, (n) => n.type === "textarea").props.value).toBe("");
		expect(JSON.stringify(tree)).not.toContain("A.ts");
		tree = panel("B");
		branchesB.resolve({ branches: [{ name: "B-branch", current: true }] });
		diffB.resolve({ diff: "B diff" }); await flush();
		branchesA.resolve({ branches: [{ name: "A-branch", current: true }] });
		diffA.resolve({ diff: "A diff" }); await flush();
		tree = panel("B");
		find(tree, (n) => n.props.className === "git-branch-button").props.onClick();
		tree = panel("B");
		expect(JSON.stringify(tree)).toContain("B-branch");
		expect(JSON.stringify(tree)).toContain("B diff");
		expect(JSON.stringify(tree)).not.toContain("A-branch");
		expect(JSON.stringify(tree)).not.toContain("A diff");
		expect(desktopApi.getGitDiff).toHaveBeenNthCalledWith(2, { cwd: "B", path: "B.ts", staged: false });
	});

	it("ignores an A write completion after switching without refreshing B (mock only)", async () => {
		vi.mocked(desktopApi.getGitBranches).mockResolvedValue({ branches: [] } as any);
		vi.mocked(desktopApi.getGitDiff).mockResolvedValue({ diff: "" });
		const action = deferred<any>();
		vi.mocked(desktopApi.gitStage).mockReturnValue(action.promise);
		const refreshA = vi.fn(), refreshB = vi.fn();
		const tree = panel("A", refreshA);
		const stage = find(tree, (n) => n.type === "button" && n.props.title === "暂存所有更改");
		stage.props.onClick();
		panel("B", refreshB);
		action.resolve({ ok: true }); await flush();
		expect(refreshA).not.toHaveBeenCalled(); expect(refreshB).not.toHaveBeenCalled();
		expect(desktopApi.gitStage).toHaveBeenCalledWith({ cwd: "A", paths: undefined, all: true });
	});

	it("App uses the guarded hook for the same cwd shown in the Git panel", () => {
		const app = readFileSync(new URL("../../../App.tsx", import.meta.url), "utf8");
		expect(app).toContain("useGitStatus(selectedWorkspace ?? setup.workspace)");
		expect(app).not.toContain("setGitStatus(res)");
	});
});
