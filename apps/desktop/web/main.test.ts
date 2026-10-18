import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({
	render: vi.fn(), cloudSync: vi.fn(), theme: vi.fn(),
	App: () => null, IslandApp: () => null, MobileApp: () => null,
}));
vi.mock("./lib/tauri-bridge", () => ({}));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: mocks.render }) }));
vi.mock("./App", () => ({ App: mocks.App }));
vi.mock("./components/IslandApp", () => ({ IslandApp: mocks.IslandApp }));
vi.mock("./mobile/MobileApp", () => ({ MobileApp: mocks.MobileApp }));
vi.mock("./lib/theme-manager", () => ({ initTheme: mocks.theme }));
vi.mock("./lib/cloud-sync-bridge", () => ({ initCloudSyncBridge: mocks.cloudSync }));

beforeEach(() => {
	vi.resetModules(); vi.clearAllMocks();
	vi.stubGlobal("document", {
		documentElement: { classList: { add: vi.fn() } },
		body: { classList: { add: vi.fn() } }, getElementById: vi.fn(() => ({})),
	});
});
afterEach(() => vi.unstubAllGlobals());

async function boot(userAgent: string, search: string) {
	vi.stubGlobal("navigator", { userAgent });
	vi.stubGlobal("window", { location: { search } });
	await import("./main");
	const root = mocks.render.mock.calls[0][0] as ReactElement<{ children: ReactElement<{ children: ReactElement | null }> }>;
	return root.props.children.props.children;
}

describe("renderer entrypoint isolation", () => {
	it.each(["X11; Linux x86_64", "Windows NT 10.0", "unknown"])("never mounts a second main App or sync bridge in an unsupported island: %s", async (ua) => {
		expect(await boot(ua, "?window=island")).toBeNull();
		expect(mocks.cloudSync).not.toHaveBeenCalled();
	});
	it("mounts only IslandApp on macOS, without main-window cloud sync", async () => {
		expect((await boot("Macintosh; Intel Mac OS X", "?window=island"))?.type).toBe(mocks.IslandApp);
		expect(mocks.cloudSync).not.toHaveBeenCalled();
	});
	it.each(["X11; Linux x86_64", "Windows NT 10.0", "Macintosh; Intel Mac OS X"])("mounts exactly one main App with one sync bridge in a main renderer: %s", async (ua) => {
		expect((await boot(ua, ""))?.type).toBe(mocks.App);
		expect(mocks.cloudSync).toHaveBeenCalledTimes(1);
	});
	it("does not interpret an unrelated parameter's value as an island selector", async () => {
		expect((await boot("Macintosh; Intel Mac OS X", "?note=window=island"))?.type).toBe(mocks.App);
	});
	it("keeps the mobile shell separate from the main App", async () => {
		expect((await boot("iPhone", "?shell=mobile"))?.type).toBe(mocks.MobileApp);
	});
});
