import { describe, expect, it } from "vitest";
import { desktopCapabilities, detectPlatform, formatShortcut, macOSOnlyChannels } from "./platform";

describe("desktop platform boundaries", () => {
	it.each([
		["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "darwin"],
		["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "win32"],
		["Mozilla/5.0 (X11; Linux x86_64)", "linux"],
		["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "unknown"],
		["Mozilla/5.0 (Linux; Android 14)", "unknown"],
		["", "unknown"],
	])("detects %s without defaulting to macOS", (ua, expected) => {
		expect(detectPlatform(ua)).toBe(expected);
	});

	it("uses platform-appropriate shortcut labels", () => {
		expect(formatShortcut("⇧⌘Enter", "darwin")).toBe("⇧⌘Enter");
		expect(formatShortcut("⇧⌘Enter", "linux")).toBe("Shift+Ctrl+Enter");
		expect(formatShortcut("⌘B", "win32")).toBe("Ctrl+B");
	});

	it("guards all native island operations and macOS command-backed tools", () => {
		for (const channel of ["system_capture_screen", "system_get_active_app", "system_manage_clipboard", "set_island_expanded", "open_main_from_island", "toggle_island_window", "show_island_window", "hide_island_window", "set_island_mouse_ignore"]) {
			expect(macOSOnlyChannels.has(channel)).toBe(true);
		}
		expect(macOSOnlyChannels.has("focus_main_window")).toBe(false);
		expect(macOSOnlyChannels.has("system_get_telemetry")).toBe(false);
	});

	it("does not advertise stubbed notification or speech support", () => {
		expect(desktopCapabilities.desktopNotifications).toBe(false);
		expect(desktopCapabilities.speechRecognition).toBe(false);
	});
});
