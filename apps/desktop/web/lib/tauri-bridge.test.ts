import { afterEach, describe, expect, it, vi } from "vitest";

const nativeInvoke = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("@tauri-apps/api/core", () => ({ invoke: nativeInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(), emit: vi.fn() }));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	vi.resetModules();
});

describe("native bridge platform guard", () => {
	it.each([
		["Mozilla/5.0 (X11; Linux x86_64)", "linux"],
		["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "win32"],
	])("rejects macOS-only IPC on %s", async (userAgent, expected) => {
		const fakeWindow: any = { addEventListener: vi.fn() };
		vi.stubGlobal("window", fakeWindow);
		vi.stubGlobal("navigator", { userAgent });
		await import("./tauri-bridge");
		expect(fakeWindow.openpi.platform).toBe(expected);
		nativeInvoke.mockClear();
		await expect(fakeWindow.openpi.invoke("show_island_window")).rejects.toThrow("仅支持 macOS");
		await expect(fakeWindow.openpi.invoke("system_capture_screen")).rejects.toThrow("仅支持 macOS");
		expect(nativeInvoke).not.toHaveBeenCalled();
		await expect(fakeWindow.openpi.invoke("system_get_telemetry")).resolves.toBe(true);
		expect(nativeInvoke).toHaveBeenCalledWith("openpi_invoke", { channel: "system_get_telemetry", args: {} });
	});

	it("preserves native macOS calls", async () => {
		const fakeWindow: any = { addEventListener: vi.fn() };
		vi.stubGlobal("window", fakeWindow);
		vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
		await import("./tauri-bridge");
		expect(fakeWindow.openpi.platform).toBe("darwin");
		await expect(fakeWindow.openpi.invoke("show_island_window")).resolves.toBe(true);
	});
});
