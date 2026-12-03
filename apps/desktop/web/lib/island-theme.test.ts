import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const island = readFileSync(
	new URL("../styles/island.css", import.meta.url),
	"utf8",
);
const bridge = readFileSync(
	new URL("../styles/notchset-bridge.css", import.meta.url),
	"utf8",
);
const islandApp = readFileSync(new URL("../components/IslandApp.tsx", import.meta.url), "utf8");

describe("island event scope", () => {
	it("handles global reconnects before conversation reads", () => {
		const handler = islandApp.slice(islandApp.indexOf("desktopApi.onConversationEvent"));
		const globalGuard = handler.indexOf('if (instanceId === "*")');
		const firstConversationRead = handler.indexOf("void loadConversation(instanceId)");
		expect(globalGuard).toBeGreaterThan(0);
		expect(globalGuard).toBeLessThan(firstConversationRead);
		expect(handler.slice(globalGuard, handler.indexOf("const amEvent"))).toContain('if (eventType === "stream_closed") void refreshSnapshot();');
		expect(handler.slice(globalGuard, handler.indexOf("const amEvent"))).toContain("return;");
	});
});

describe("island HUD opacity", () => {
	it("uses the solid theme card colour, not the transparent island glass tokens", () => {
		expect(island).toContain("--hud-canvas-bg: var(--nb-card");
		expect(island).toContain("--hud-pill-bg: var(--nb-card");
		expect(island).not.toContain("--hud-canvas-bg: var(--glass");
		expect(island).not.toContain("--hud-pill-bg: var(--glass");
	});

	it("keeps only the window/page transparent", () => {
		const islandMode = bridge.slice(
			bridge.indexOf(":root.island-mode"),
			bridge.indexOf("}", bridge.indexOf(":root.island-mode")),
		);
		expect(islandMode).toContain("--bg: transparent");
		expect(islandMode).not.toContain("--nb-card");
	});
});
