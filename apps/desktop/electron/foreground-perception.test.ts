import { describe, expect, it } from "vitest";
import { parseTerminalProcessTree, redactInspectorText } from "./mac-app-inspector.js";
import { ForegroundAppStateTracker, ProactiveTriggerDetector, type ForegroundStateInput, type DesktopAmbientSnapshot } from "./proactive-observer.js";

const base: ForegroundStateInput = { appName: "Visual Studio Code", windowTitle: "editor", isBrowser: false, isSelf: false, focusedRole: "AXTextArea" };
function snap(overrides: Partial<ForegroundStateInput> = {}): DesktopAmbientSnapshot {
 const input = { ...base, ...overrides };
 return { clipboardHasImage: false, capturedAt: 10_000, appName: input.appName, windowTitle: input.windowTitle, isBrowser: input.isBrowser, isSelf: false, appState: new ForegroundAppStateTracker().update(input, 10_000).appState };
}

describe("foreground perception safeguards", () => {
 it("detects actual typing, expires the shield, and does not mistake a new window for typing", () => {
  const tracker = new ForegroundAppStateTracker({ typingShieldMs: 1000 });
  expect(tracker.update({ ...base, focusedTextLength: 10 }, 0).appState.flowProtection).toBe("normal");
  expect(tracker.update({ ...base, focusedTextLength: 11 }, 100).appState.flowProtection).toBe("typing_shield");
  expect(tracker.update({ ...base, focusedTextLength: 11 }, 1200).appState.flowProtection).toBe("normal");
  expect(tracker.update({ ...base, windowTitle: "another", focusedTextLength: 40 }, 1300).appState.flowProtection).toBe("normal");
 });
 it("holds error selections steady before emitting a spotlight", () => {
  const d = new ProactiveTriggerDetector({ selectionHoldMs: 1000 }); d.setEnabled(true);
  d.observe(snap(), 10_000);
  const selected = snap({ selectedText: "TypeError: Cannot read properties of undefined" });
  expect(d.observe(selected, 10_100)).toBeNull();
  expect(d.observe(selected, 11_000)).toBeNull();
  expect(d.observe(selected, 11_100)?.triggerKind).toBe("selection_spotlight");
  expect(d.observe(selected, 12_200)).toBeNull();
 });
 it("reports an actionable modal once and respects meeting/media DND", () => {
  for (const app of ["zoom.us", "QuickTime Player"]) {
   const d = new ProactiveTriggerDetector(); d.setEnabled(true); d.observe(snap({ appName: app, isFullscreen: true }), 10_000);
   expect(d.observe(snap({ appName: app, isFullscreen: true, modalAlertText: "Permission denied: cannot open file" }), 11_000)).toBeNull();
  }
  const d = new ProactiveTriggerDetector(); d.setEnabled(true); d.observe(snap(), 10_000);
  const modal = snap({ modalAlertText: "Permission denied: cannot open file" });
  expect(d.observe(modal, 11_000)?.triggerKind).toBe("app_modal_alert");
  expect(d.observe(modal, 12_000)).toBeNull();
 });
 it("does not complete tasks on missing probe data or command replacement", () => {
  const t = new ForegroundAppStateTracker({ terminalTaskMinSec: 2 });
  const term = { ...base, appName: "Terminal", pid: 5 };
  t.update({ ...term, terminalCommand: "yarn build", terminalProbeStatus: "busy" }, 10_000);
  expect(t.update(term, 15_000).completedTerminalTask).toBeUndefined();
  expect(t.update({ ...term, terminalCommand: "yarn test", terminalProbeStatus: "busy" }, 16_000).completedTerminalTask).toBeUndefined();
  expect(t.update({ ...term, terminalProbeStatus: "idle" }, 20_000).completedTerminalTask?.command).toBe("yarn test");
 });
 it("uses only an unambiguous foreground terminal job", () => {
  const shell = "20 10 S /bin/zsh\n";
  expect(parseTerminalProcessTree(shell + "21 20 S+ yarn build", 10).command).toBe("yarn build");
  expect(parseTerminalProcessTree(shell + "21 20 S yarn build", 10)).toEqual({});
  expect(parseTerminalProcessTree(shell + "21 20 S+ yarn build\n30 10 S+ /bin/zsh", 10)).toEqual({});
  expect(parseTerminalProcessTree("20 10 S+ /bin/zsh", 10).status).toBe("idle");
 });
 it("redacts credentials supplied as flags, quoted values, headers and URL userinfo", () => {
  const redacted = redactInspectorText('curl --token=abcdef --password "hello world" -H "Authorization: Bearer abc123" https://user:pass@example.org', 1000);
  for (const secret of ["abcdef", "hello world", "abc123", "user:pass"]) expect(redacted).not.toContain(secret);
 });
});
