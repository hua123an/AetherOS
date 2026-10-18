import "./lib/tauri-bridge";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./media.css";
import "./speech.css";
import { ErrorBoundary } from "./components/error-boundary";

import { initTheme } from "./lib/theme-manager";
import { initCloudSyncBridge } from "./lib/cloud-sync-bridge";

import { IslandApp } from "./components/IslandApp";
import { MobileApp } from "./mobile/MobileApp";
import { currentPlatform, desktopCapabilities } from "./lib/platform";

// Synchronously initialize theme attributes on <html> to prevent flash of wrong theme
initTheme();

// Window identity is independent of platform capability. The configured hidden
// island also loads this bundle on Linux/Windows; it must never fall back to a
// second App (and duplicate every main-window background request).
const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
const isIsland = params.get("window") === "island";
// The mobile companion is the same bundle behind a different shell: it reads the
// synced cloud data instead of talking to the daemon.
const isMobile = params.get("shell") === "mobile";

if (isIsland) {
	document.documentElement.classList.add("island-mode");
	document.body?.classList.add("island-mode");
}

document.documentElement.classList.add(`platform-${currentPlatform}`);
document.body?.classList.add(`platform-${currentPlatform}`);

// Main window only: forward the Supabase session to the daemon for cloud sync.
if (!isIsland) {
	initCloudSyncBridge();
}

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<ErrorBoundary>
			{isIsland ? (desktopCapabilities.dynamicIsland ? <IslandApp /> : null) : isMobile ? <MobileApp /> : <App />}
		</ErrorBoundary>
	</StrictMode>,
);
