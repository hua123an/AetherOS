import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
const petUiSource = readFileSync(new URL("../web/components/pet/desktop-pet.tsx", import.meta.url), "utf8");

describe("island window removed & desktop pet focus isolation", () => {
	it("never creates an island BrowserWindow and returns false for island window channels", () => {
		expect(source).not.toContain("createIslandWindow");
		const handler = source.slice(source.indexOf('case "set_island_expanded"'), source.indexOf('case "set_native_theme"'));
		expect(handler).toContain("return false;");
	});

	it("targets the main window on focus_main_window", () => {
		const handler = source.slice(source.indexOf('case "focus_main_window"'), source.indexOf('case "show_pet_window"'));
		expect(handler).toContain("mainWindowRef && !mainWindowRef.isDestroyed()");
		expect(handler).toContain("if (window.isMinimized()) window.restore()");
		expect(handler).toContain("window.show()");
		expect(handler).toContain("window.focus()");
		expect(handler).toContain("createWindow()");
		expect(handler).not.toContain("BrowserWindow.getAllWindows()");
	});

	it("isolates the macOS desktop pet in its own UIElement process and never hijacks focus to main window on double-click or close", () => {
		// 1. On macOS, desktop pet runs in an isolated UIElement Electron process (`--aether-pet-companion` + `app.dock?.hide()`)
		// so clicking, double-clicking, dragging, expanding, or closing the pet can NEVER activate the main process or raise mainWindowRef!
		expect(source).toContain('const PET_COMPANION_ARG = "--aether-pet-companion"');
		expect(source).toContain("app.dock?.hide()");
		expect(source).toContain("function startIsolatedPetCompanion(");
		expect(source).toContain("function stopIsolatedPetCompanion()");
		expect(source).toContain('process.on("disconnect"');

		// 2. Pet window starts hidden (`show: false`, `focusable: false`) and reveals via `showInactive()` without stealing focus
		const createPetBlock = source.slice(source.indexOf("function createPetWindow()"), source.indexOf("function hidePetWindow()"));
		expect(createPetBlock).toContain("show: false");
		expect(createPetBlock).toContain("focusable: false");
		expect(createPetBlock).toContain("pet.showInactive()");

		// 3. syncPetWindowGeometry uses showInactive() instead of calling blur()
		const syncBlock = source
			.slice(source.indexOf("function syncPetWindowGeometry()"), source.indexOf("async function setPetExpanded("))
			.replace(/\/\/[^\n]*/g, "");
		expect(syncBlock).toContain("petWindowRef.showInactive()");
		expect(syncBlock).not.toContain("petWindowRef.blur()");

		// 4. Collapsing expanded pet restores focus back to the previous external macOS app using non-reopen mode
		const expandBlock = source.slice(source.indexOf("async function setPetExpanded("), source.indexOf("function createPetWindow()"));
		expect(expandBlock).toContain("petReturnTarget");
		expect(expandBlock).toContain('activateExternalMacApp(returnTo, { mode: "restore" })');

		// 5. Native proactive actions (open URL in browser / activate social app) execute directly without opening mainWindowRef
		const nativeBlock = source.slice(source.indexOf('case "execute_proactive_native_action":'), source.indexOf('case "set_proactive_enabled":'));
		expect(nativeBlock).toContain('kind === "open_url"');
		expect(nativeBlock).toContain("shell.openExternal");
		expect(nativeBlock).toContain('kind === "activate_app"');
		expect(nativeBlock).toContain('activateExternalMacApp({ appName, bundleId }, { mode: "open" })');
		expect(nativeBlock).toContain("skipFocusRestore: true");
		expect(nativeBlock).not.toContain("mainWindowRef.focus()");

		// 6. Double-clicking the desktop pet NEVER opens the main agent window
		expect(petUiSource).not.toContain("onDoubleClick={openMain}");
		expect(petUiSource).toContain("execute_proactive_native_action");
		expect(petUiSource).toContain("restore_pet_external_focus");
	});
});
