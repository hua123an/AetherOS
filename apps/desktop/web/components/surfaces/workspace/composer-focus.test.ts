import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = read("../../../styles/personal-assistant.css");
const predictions = read("./composer-predictions.css");
function declarations(source: string, selector: string) {
  const block = source.split("}").find(rule => {
    const head = rule.slice(0, rule.indexOf("{"));
    return head.split(",").some(part => part.trim().endsWith(selector));
  });
  expect(block, `missing selector: ${selector}`).toBeDefined();
  return block!.slice(block!.indexOf("{") + 1);
}

describe("composer focus chrome contract (native browser coverage in test/fixtures/composer-focus-regression.html)", () => {
  it("keeps a neutral outer border when unfocused", () => {
    const rule = declarations(css, ".personal-assistant-theme .reference-composer");
    expect(rule).toContain("border: 1px solid var(--border) !important");
    expect(rule).toContain("max-width: 100% !important");
  });
  it("does not add an accent border or colored glow on focus-within", () => {
    const rule = declarations(css, ".personal-assistant-theme .reference-composer:focus-within");
    expect(rule).toContain("border-color: var(--border) !important");
    expect(rule).toContain("box-shadow: var(--shadow) !important");
    expect(rule).not.toContain("--accent");
  });
  it("uses one existing neutral border as the textarea focus-visible cue", () => {
    const rule = declarations(css, ".personal-assistant-theme .reference-composer:has(textarea:focus-visible)");
    expect(rule).toContain("border-color: var(--text-secondary) !important");
    expect(rule).not.toMatch(/(?:outline|box-shadow|border-width)\s*:/);
    expect(rule).not.toContain("--accent");
  });
  it("leaves Today dock focus behavior untouched", () => {
    const rule = declarations(css, ".personal-assistant-theme .today-os-dock-floating:focus-within");
    expect(rule).toContain("border-color: var(--accent) !important");
    expect(rule).toContain("box-shadow: 0 4px 20px var(--accent-soft) !important");
  });
  it("suppresses inner textarea chrome without removing prediction button focus", () => {
    const rule = declarations(css, ".personal-assistant-theme .reference-composer textarea");
    expect(rule).toContain("border: none !important");
    expect(rule).toContain("outline: none !important");
    const wrapper = declarations(predictions, ".composer-predictions");
    expect(wrapper).toContain("min-width: 0");
    expect(wrapper).not.toMatch(/(?:border|outline|box-shadow)\s*:/);
    expect(declarations(predictions, ".composer-predictions button:focus-visible")).toContain("outline: 2px solid var(--accent");
  });
  it("requires native mouse/Tab coverage on the real workspace at both widths", () => {
    const fixture = read("../../../../test/fixtures/chat-viewport.tsx");
    const regression = read("../../../../test/fixtures/composer-focus-regression.ts");
    expect(fixture).toContain("<ReferenceWorkspacePreview");
    expect(regression).toContain("[800, 320]");
    expect(regression).toContain('["normal", "mouse", "tab-predictions", "keyboard", "tab-control", "blurred"]');
    expect(regression).toContain("event.isTrusted");
    expect(regression).toContain('event.key === "Tab"');
    expect(regression).toContain('style.boxShadow === "none"');
    expect(regression).toContain('active.matches(":focus-visible")');
    expect(regression).toContain('outer.boxShadow === win.getComputedStyle(probe).boxShadow');
  });
});
