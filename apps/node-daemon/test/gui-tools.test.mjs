import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { describe, it } from "vitest";

const execFile = promisify(execFileCallback);

const { buildClickScript, buildKeyScript, buildKeystrokeScript, buildScreencaptureArgs, createGuiTools } = await import(
	"../dist/agent/gui-tools.js"
);

describe("GUI automation script builders", () => {
	it("clicks once for a left click and twice with a delay for a double click", () => {
		assert.equal(buildClickScript(120, 480), 'tell application "System Events"\n\tclick at {120, 480}\nend tell');
		const double = buildClickScript(12, 34, "double");
		assert.equal(double.match(/click at \{12, 34\}/g)?.length, 2);
		assert.match(double, /delay 0\.08/);
	});

	it("rejects fractional or negative click coordinates", () => {
		assert.throws(() => buildClickScript(1.5, 2), /non-negative integers/);
		assert.throws(() => buildClickScript(-1, 2), /non-negative integers/);
	});

	it("maps named keys to key codes and applies modifiers", () => {
		assert.equal(buildKeyScript("Return"), 'tell application "System Events"\n\tkey code 36\nend tell');
		assert.match(buildKeyScript("RETURN", ["command", "shift"]), /key code 36 using \{command down, shift down\}/);
		assert.match(buildKeyScript("f12"), /key code 111/);
		assert.throws(() => buildKeyScript("nope"), /Unsupported key: nope/);
	});

	it("builds screencapture argv for full screen and window captures", () => {
		assert.deepEqual(buildScreencaptureArgs({ outPath: "/tmp/a.png" }), ["-x", "/tmp/a.png"]);
		assert.deepEqual(
			buildScreencaptureArgs({ outPath: "/tmp/a.png", region: { x: 10, y: 20, width: 300, height: 200 }, windowId: 42 }),
			["-x", "-l42", "-R10,20,300,200", "/tmp/a.png"],
		);
		assert.throws(() => buildScreencaptureArgs({ outPath: "/tmp/a.png", windowId: 0 }), /positive integer/);
	});
});

describe("GUI typing", () => {
	it("receives the text through osascript argv instead of an environment variable", async () => {
		const script = buildKeystrokeScript();
		assert.match(script, /^on run argv/);
		assert.match(script, /item 1 of argv/);
		assert.doesNotMatch(script, /ObjC\.import/);
		assert.doesNotMatch(script, /AETHER_GUI_TEXT/);
		// The exact call the tool makes: script via -e, text as the first argument.
		// An empty payload proves osascript accepts this form without typing on the host.
		const { stdout, stderr } = await execFile("/usr/bin/osascript", ["-e", script, ""], { encoding: "utf8", timeout: 10000 });
		assert.equal(stderr, "");
		assert.equal(stdout, "");
	});

	it("sends Return between lines instead of a literal newline", () => {
		const script = buildKeystrokeScript();
		assert.match(script, /if segmentIndex > 1 then key code 36/);
		assert.match(script, /set AppleScript's text item delimiters to linefeed/);
	});
});

describe("gui tool definitions", () => {
	it("exposes the four macOS tools with parameter schemas", () => {
		const tools = createGuiTools("/tmp", "mandate-under-test");
		assert.deepEqual(tools.map((tool) => tool.name), ["gui_screenshot", "gui_click", "gui_type", "gui_key"]);
		for (const tool of tools) {
			assert.equal(typeof tool.execute, "function", `${tool.name} needs an execute handler`);
			assert.ok(tool.parameters, `${tool.name} needs a parameter schema`);
		}
	});
});
