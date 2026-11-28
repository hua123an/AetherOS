/**
 * AetherOS Desktop Theme Manager
 *
 * Two modes only: system / light / dark. The app used to ship eight curated
 * colour "flavors"; those are gone. A fixed default flavor attribute is still
 * written to <html> so the existing stylesheet keeps its default look.
 */

import { useEffect, useState } from "react";
import { desktopApi } from "../api";

export type ThemeMode = "system" | "dark" | "light";

export const THEME_MODE_STORAGE_KEY = "aether-theme";
export const THEME_CHANGED_EVENT = "aether:theme-changed";

/** CSS still keys its default palette off this attribute; keep it fixed. */
export function defaultFlavorForMode(mode: "dark" | "light"): "dark-default" | "light-default" {
	return mode === "dark" ? "dark-default" : "light-default";
}

export interface ThemeConfig {
	mode: ThemeMode;
}

/**
 * Resolves the effective mode ('dark' or 'light') based on the current mode and OS preference.
 */
export function resolveEffectiveMode(mode: ThemeMode): "dark" | "light" {
	if (mode === "dark") return "dark";
	if (mode === "system" && typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) return "dark";
	return "light";
}

/**
 * Reads current theme configuration from storage or defaults.
 */
export function getStoredThemeConfig(): ThemeConfig {
	if (typeof window === "undefined") {
		return { mode: "light" };
	}

	let mode: ThemeMode = "light";
	const rawMode = window.localStorage.getItem(THEME_MODE_STORAGE_KEY);
	if (rawMode === "system" || rawMode === "dark" || rawMode === "light") {
		mode = rawMode;
	}

	return { mode };
}

/**
 * Applies the theme attributes to the HTML document element and syncs with the native shell.
 */
export function applyTheme(config: ThemeConfig): void {
	if (typeof document === "undefined") return;

	const effectiveMode = resolveEffectiveMode(config.mode);
	const html = document.documentElement;

	if (html.getAttribute("data-theme") === effectiveMode) {
		return;
	}

	// 1. Set DOM attributes
	html.setAttribute("data-theme", effectiveMode);
	if (effectiveMode === "dark") {
		html.classList.add("dark");
		html.classList.remove("light");
	} else {
		html.classList.add("light");
		html.classList.remove("dark");
	}

	// 2. Persist to localStorage
	try {
		window.localStorage.setItem(THEME_MODE_STORAGE_KEY, config.mode);
	} catch {}

	// 3. Dispatch DOM event
	try {
		window.dispatchEvent(
			new CustomEvent(THEME_CHANGED_EVENT, {
				detail: { mode: config.mode, effectiveMode },
			}),
		);
	} catch {}
}

/**
 * Sets new theme configuration, applies it, and persists to backend settings.
 */
export function setThemeConfig(patch: Partial<ThemeConfig>): ThemeConfig {
	const current = getStoredThemeConfig();
	const nextConfig: ThemeConfig = { mode: patch.mode ?? current.mode };

	applyTheme(nextConfig);

	// Persist to backend settings & broadcast across windows
	try {
		if (desktopApi?.updateAppSettings) {
			desktopApi.updateAppSettings({ theme: nextConfig.mode }).catch(() => {});
		}
		if (desktopApi?.setNativeTheme) {
			desktopApi.setNativeTheme(nextConfig.mode, defaultFlavorForMode(resolveEffectiveMode(nextConfig.mode))).catch(() => {});
		}
	} catch {}

	return nextConfig;
}

/**
 * Toggles between Dark and Light mode.
 */
export function toggleThemeMode(): ThemeConfig {
	const current = getStoredThemeConfig();
	const effective = resolveEffectiveMode(current.mode);
	const nextMode: ThemeMode = effective === "dark" ? "light" : "dark";
	return setThemeConfig({ mode: nextMode });
}

let initialized = false;

if (typeof window !== "undefined") {
	(window as unknown as { __aetherTheme?: unknown }).__aetherTheme = {
		setThemeConfig,
		getStoredThemeConfig,
		toggleThemeMode,
	};
}

/**
 * Initializes the theme system: applies current theme and listens to OS appearance changes.
 */
export function initTheme(): void {
	if (initialized || typeof window === "undefined") return;
	initialized = true;

	const config = getStoredThemeConfig();
	applyTheme(config);

	// Listen to OS appearance changes if in system mode
	if (typeof window !== "undefined" && window.matchMedia) {
		const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
		const handler = () => {
			const current = getStoredThemeConfig();
			if (current.mode === "system") {
				applyTheme(current);
			}
		};

		if (mediaQuery.addEventListener) {
			mediaQuery.addEventListener("change", handler);
		} else {
			mediaQuery.addListener?.(handler);
		}
	}

	// Follow theme changes made in the other window. The island is a separate
	// webview that never mounts the theme hook, so initTheme() owns this.
	const handleStorage = (e: StorageEvent) => {
		if (e.key === THEME_MODE_STORAGE_KEY) {
			applyTheme(getStoredThemeConfig());
		}
	};
	window.addEventListener("storage", handleStorage);

	desktopApi.onThemeSync?.((payload) => {
		const mode = typeof payload === "string" ? payload : payload?.mode;
		if (mode === "dark" || mode === "light" || mode === "system") applyTheme({ mode });
	});

	// In desktop environment, align theme settings from app_settings.json on startup
	try {
		if (desktopApi?.getAppSettings) {
			desktopApi.getAppSettings().then((settings) => {
				if (settings?.theme) {
					applyTheme({ mode: (settings.theme as ThemeMode) || "system" });
				}
			}).catch(() => {});
		}
	} catch {}
}

/**
 * React hook for consuming and updating the theme.
 */
export function useTheme() {
	const [theme, setTheme] = useState<ThemeConfig>(getStoredThemeConfig);
	const [effectiveMode, setEffectiveMode] = useState<"dark" | "light">(() =>
		resolveEffectiveMode(getStoredThemeConfig().mode),
	);

	useEffect(() => {
		const handleThemeChanged = (event: Event) => {
			const custom = event as CustomEvent<{
				mode: ThemeMode;
				effectiveMode: "dark" | "light";
			}>;
			if (custom.detail) {
				setTheme({ mode: custom.detail.mode });
				setEffectiveMode(custom.detail.effectiveMode);
			} else {
				const current = getStoredThemeConfig();
				setTheme(current);
				setEffectiveMode(resolveEffectiveMode(current.mode));
			}
		};

		// Cross-window synchronization lives in initTheme(); this hook only mirrors
		// the resulting DOM event into React state.
		window.addEventListener(THEME_CHANGED_EVENT, handleThemeChanged);

		return () => {
			window.removeEventListener(THEME_CHANGED_EVENT, handleThemeChanged);
		};
	}, []);

	const setMode = (mode: ThemeMode) => setThemeConfig({ mode });
	const toggle = () => toggleThemeMode();

	return {
		mode: theme.mode,
		effectiveMode,
		setMode,
		toggle,
	};
}
