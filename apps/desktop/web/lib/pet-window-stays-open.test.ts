import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const petUiSource = readFileSync(new URL("../components/pet/desktop-pet.tsx", import.meta.url), "utf8");
const mainSource = readFileSync(new URL("../../electron/main.ts", import.meta.url), "utf8");

/**
 * The mini window keeps keyboard focus after the pointer leaves, so an Escape aimed at
 * another app used to close the card the user was still reading. Collapsing must stay an
 * explicit gesture on the window itself.
 */
describe("desktop pet mini window closes only on its own gestures", () => {
	it("collapses on Escape only while the pointer is on the window", () => {
		const keyHandler = petUiSource.slice(
			petUiSource.indexOf('if (e.key === "Escape")'),
			petUiSource.indexOf('window.addEventListener("keydown", onKeyDown)'),
		);
		expect(keyHandler).toContain("if (!interactiveHoverRef.current) return;");
		expect(keyHandler.indexOf("if (!interactiveHoverRef.current) return;"))
			.toBeLessThan(keyHandler.indexOf("toggleExpanded(false)"));
	});

	it("tracks pointer presence from the passthrough hit test", () => {
		expect(petUiSource).toContain("interactiveHoverRef.current = Boolean(target?.closest(");
		expect(petUiSource).toContain("setIgnoring(!interactiveHoverRef.current);");
	});

	it("hands the keyboard back to the user's app when the pointer leaves the expanded window", () => {
		const leaveHandler = petUiSource.slice(
			petUiSource.indexOf("const leave = () =>"),
			petUiSource.indexOf('document.addEventListener("mousemove", move)'),
		);
		expect(leaveHandler).toContain("interactiveHoverRef.current = false;");
		expect(leaveHandler).toContain('if (expandedRef.current) void bridge.invoke?.("pet_release_keyboard_focus")');

		const releaseHandler = mainSource.slice(
			mainSource.indexOf('case "pet_release_keyboard_focus":'),
			mainSource.indexOf('case "restore_pet_external_focus":'),
		);
		expect(releaseHandler).toContain("!petExpanded || isMainWindowFocused()");
		expect(releaseHandler).toContain('activateExternalMacApp({ appName: target.appName, bundleId: target.bundleId }, { mode: "restore" })');
	});

	it("keeps the first click after the handoff reaching the card controls", () => {
		const createPetBlock = mainSource.slice(
			mainSource.indexOf("function createPetWindow()"),
			mainSource.indexOf("function hidePetWindow()"),
		);
		expect(createPetBlock).toContain("acceptFirstMouse: true");
	});
});
