import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "@fontsource-variable/archivo";
import "@fontsource-variable/martian-mono";
import "./styles/tailwind.css";
import "./styles.css";
import "./styles/notchset-bridge.css";
import "./media.css";
import "./speech.css";
import { ErrorBoundary } from "./components/error-boundary";

import { initTheme } from "./lib/theme-manager";
import { initCloudSyncBridge } from "./lib/cloud-sync-bridge";

import { MobileApp } from "./mobile/MobileApp";
import { DesktopPet } from "./components/pet/desktop-pet";
import { currentPlatform } from "./lib/platform";

// Synchronously initialize theme attributes on <html> to prevent flash of wrong theme
initTheme();

// Window identity is independent of platform capability. The configured hidden
// island also loads this bundle on Linux/Windows; it must never fall back to a
// second App (and duplicate every main-window background request).
const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
const isIsland = params.get("window") === "island";
const isPet = params.get("window") === "pet";
// The mobile companion is the same bundle behind a different shell: it reads the
// synced cloud data instead of talking to the daemon.
const isMobile = params.get("shell") === "mobile";

if (isIsland || isPet) {
	document.documentElement.classList.add("island-mode");
	document.body?.classList.add("island-mode");
}

document.documentElement.classList.add(`platform-${currentPlatform}`);
document.body?.classList.add(`platform-${currentPlatform}`);

// Main window only: forward the Supabase session to the daemon for cloud sync.
if (!isIsland && !isPet) {
	initCloudSyncBridge();
}

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<ErrorBoundary>
			{isPet ? <DesktopPet /> : isIsland ? null : isMobile ? <MobileApp /> : <App />}
		</ErrorBoundary>
	</StrictMode>,
);

// Dismiss the HTML splash after React has painted. The minimum keeps the
// launch animation from flashing on a fast machine; the 4s fallback stops a
// broken first render from leaving the splash on screen forever.
const splash = document.getElementById("aether-splash");
const skipSplash =
	document.documentElement.classList.contains?.("no-splash") ?? false;
if (splash && !skipSplash) {
	let dismissed = false;
	const later = (callback: () => void, delay: number) => {
		if (typeof globalThis.setTimeout === "function") {
			globalThis.setTimeout(callback, delay);
		} else {
			setTimeout(callback, delay);
		}
	};
	const dismiss = () => {
		if (dismissed) return;
		dismissed = true;
		splash.classList?.add("is-ready");
		later(() => splash.remove?.(), 500);
	};
	const nextFrame = (callback: () => void) => {
		if (typeof globalThis.requestAnimationFrame === "function") {
			globalThis.requestAnimationFrame(callback);
		} else {
			callback();
		}
	};
	nextFrame(() => {
		nextFrame(() => {
			const minimumVisibleMs = 900;
			later(
				dismiss,
				Math.max(0, minimumVisibleMs - performance.now()),
			);
		});
	});
	later(dismiss, 4000);
}
