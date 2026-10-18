export type DesktopPlatform = "darwin" | "win32" | "linux" | "unknown";

/** Unknown environments fail closed instead of pretending to be macOS. */
export function detectPlatform(userAgent: string): DesktopPlatform {
	if (/Windows/i.test(userAgent)) return "win32";
	if (/Android|iPhone|iPad|iPod/i.test(userAgent)) return "unknown";
	if (/Macintosh|Mac OS X/i.test(userAgent)) return "darwin";
	if (/Linux|X11/i.test(userAgent)) return "linux";
	return "unknown";
}

export const currentPlatform = detectPlatform(typeof navigator === "undefined" ? "" : navigator.userAgent);
export const isMacOS = currentPlatform === "darwin";
export const modifierKey = isMacOS ? "⌘" : "Ctrl";
export const platformLabel = {
	darwin: "macOS 桌面端",
	win32: "Windows 桌面端",
	linux: "Linux 桌面端",
	unknown: "未知平台",
}[currentPlatform];

export function formatShortcut(keys: string, platform: DesktopPlatform = currentPlatform): string {
	return platform === "darwin" ? keys : keys.replaceAll("⌘", "Ctrl+").replaceAll("⇧", "Shift+");
}

/** These IPC handlers currently depend on AppKit or macOS command-line tools. */
export const macOSOnlyChannels = new Set([
	"system_capture_screen",
	"system_get_active_app",
	"system_manage_clipboard",
	"set_island_expanded",
	"open_main_from_island",
	"toggle_island_window",
	"show_island_window",
	"hide_island_window",
	"set_island_mouse_ignore",
]);

// The current Rust bridge has no notification or speech-recognition implementation.
// Do not advertise an OS capability merely because the old stub returned true.
export const desktopCapabilities = {
	dynamicIsland: isMacOS,
	screenCapture: isMacOS,
	activeApp: isMacOS,
	nativeClipboard: isMacOS,
	desktopNotifications: false,
	speechRecognition: false,
} as const;
