import assert from "node:assert/strict";
import { test } from "vitest";
import { setForegroundContext, getForegroundContext, formatForegroundContext, sanitizeForegroundText } from "../dist/foreground-context.js";
import { buildDeterministicFallbackNudge } from "../dist/proactive-brain.js";

test("foreground observations expire, redact URL credentials, and cannot be mutated by consumers", () => {
	setForegroundContext({ appName: "Editor", browserUrl: "https://user:pass@example.org/docs?q=private#secret", appState: { selectedText: "a useful selection", focusedValueSnippet: "api_key=private", pid: 123, summary: "Reading docs" } }, 1000);
	const value = getForegroundContext(1001);
	assert.equal(value.browserUrl, "https://example.org/docs");
	assert.equal(value.appState.focusedValueSnippet, undefined);
	assert.equal(value.appState.pid, undefined);
	value.appState.selectedText = "mutated";
	assert.equal(getForegroundContext(1002).appState.selectedText, "a useful selection");
	assert.match(formatForegroundContext(1003), /untrusted data/);
	assert.equal(getForegroundContext(121000), undefined);
	assert.equal(formatForegroundContext(121001), "");
});

test("secure fields, permission withdrawal, sensitive apps, and clearing remove foreground snapshots", () => {
	for (const input of [{ appName: "1Password" }, { appName: "Editor", appState: { isSecureField: true } }, { appName: "Editor", appState: { axTrusted: false } }, { appName: "Editor", appState: { flowProtection: "sensitive_shield" } }, null]) {
		setForegroundContext({ appName: "Editor" }, 1000);
		setForegroundContext(input, 1001);
		assert.equal(getForegroundContext(1002), undefined);
	}
});

test("foreground fallback actions include the observed selection and modal, and avoid inventing terminal success", () => {
	const context = { appName: "Editor", appState: { selectedText: "TypeError: missing value", selectedTextKind: "error", modalAlertText: "File changed on disk" } };
	const selection = buildDeterministicFallbackNudge({ triggerKind: "selection_spotlight", context }, 1000);
	assert.match(selection.primaryAction.prompt, /TypeError: missing value/);
	assert.equal(selection.primaryAction.attachClipboard, undefined);
	const modal = buildDeterministicFallbackNudge({ triggerKind: "app_modal_alert", context }, 1000);
	assert.match(modal.primaryAction.prompt, /File changed on disk/);
	const terminal = buildDeterministicFallbackNudge({ triggerKind: "terminal_task_done", context, terminalTask: { appName: "Terminal", command: "yarn build", durationSec: 45, finishedAt: 1000 } }, 1000);
	assert.match(terminal.whisper, /不代表成功/);
	assert.equal(terminal.secondaryAction.kind, "activate_app");
	assert.equal(buildDeterministicFallbackNudge({ triggerKind: "terminal_task_done", context }, 1000), null);
});


test("captured timestamps preserve age and credential URLs in selections are discarded", () => {
	setForegroundContext({ appName: "Editor", capturedAt: 1000 }, 120999);
	assert.ok(getForegroundContext(120999));
	assert.equal(getForegroundContext(121000), undefined);
	setForegroundContext({ appName: "Editor", capturedAt: 1000 }, 121000);
	assert.equal(getForegroundContext(121000), undefined);
	setForegroundContext({ appName: "Editor", capturedAt: 2000 }, 1000);
	assert.equal(getForegroundContext(1000), undefined);
	assert.equal(sanitizeForegroundText("See https://user:pass@example.org/a"), undefined);
	assert.equal(sanitizeForegroundText("See https://example.org/a?access_token=private"), undefined);
});
