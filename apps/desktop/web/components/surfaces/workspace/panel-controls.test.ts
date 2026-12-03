import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WorkspacePanelControls, supportsContextInspector } from "./panel-controls";

const defaults = { sidebarOpen: true, inspectorAvailable: true, inspectorOpen: false, onToggleInspector: () => {} };
describe("workspace independent panel controls", () => {
  it.each(["chat", "git", "tasks", "intelligence", "daemon"])("allows the right inspector in %s", view => {
    expect(supportsContextInspector(view)).toBe(true);
  });
  it.each(["today", "projects", "memory", "goals", "activity", "agent", "capabilities"])("keeps %s full width without changing the saved preference", view => {
    expect(supportsContextInspector(view)).toBe(false);
  });
  it.each([true, false])("always provides reopening with left sidebar %s", sidebarOpen => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelControls, { ...defaults, sidebarOpen, onToggleSidebar: () => {} }));
    expect(html).toContain('aria-label="展开右侧栏"');
    expect(html).toContain('aria-expanded="false"');
    expect(html.includes('aria-label="展开侧边栏"')).toBe(!sidebarOpen);
  });
  it("shows expanded state and controlled target", () => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelControls, { ...defaults, inspectorOpen: true }));
    expect(html).toContain('aria-label="收起右侧栏"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="workspace-context-inspector"');
  });
  it("does not show a useless right toggle on Today", () => {
    expect(WorkspacePanelControls({ ...defaults, inspectorAvailable: false })).toBeNull();
  });
  it("left and right buttons invoke only their own callback", () => {
    const left = vi.fn(), right = vi.fn();
    const tree = WorkspacePanelControls({ ...defaults, sidebarOpen: false, onToggleSidebar: left, onToggleInspector: right })!;
    const buttons = tree.props.children as ReactElement<{onClick: () => void}>[];
    buttons[1].props.onClick();
    expect(right).toHaveBeenCalledTimes(1);
    expect(left).not.toHaveBeenCalled();
    buttons[0].props.onClick();
    expect(left).toHaveBeenCalledTimes(1);
    expect(right).toHaveBeenCalledTimes(1);
  });
});
