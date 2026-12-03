import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const main = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");

describe("launch splash", () => {
	it("is parsed before the app bundle and has the brand animation", () => {
		expect(html).toContain('id="aether-splash"');
		expect(html.indexOf('id="aether-splash"')).toBeLessThan(
			html.indexOf('id="root"'),
		);
		expect(html).toContain("@keyframes aether-orbit");
		expect(html).toContain("@keyframes aether-rise");
		expect(html).toContain("@keyframes aether-line");
		expect(html).toContain("prefers-reduced-motion");
	});

	it("does not cover the island or mobile shells", () => {
		expect(html).toContain("no-splash");
		expect(html).toContain("window=island");
		expect(html).toContain("shell=mobile");
	});

	it("dismisses after mount with a hard fallback", () => {
		expect(main).toContain('getElementById("aether-splash")');
		expect(main).toContain('classList?.add("is-ready")');
		expect(main).toContain("4000");
		expect(main).toContain("minimumVisibleMs");
	});
});
