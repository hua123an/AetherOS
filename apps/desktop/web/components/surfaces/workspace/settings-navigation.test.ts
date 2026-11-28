import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ReferenceWorkspacePreview } from "./workspace-preview";
import { SettingsSidebar } from "../panels/settings/settings-sidebar";
import { supportsMainNavigation } from "./panel-controls";

vi.mock("../../../lib/theme-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/theme-manager")>();
  return { ...actual, useTheme: () => ({ effectiveMode: "light", toggle: vi.fn() }) };
});

const noop = () => {};
const defaults: ComponentProps<typeof ReferenceWorkspacePreview> = {
  projectInstances: [], chatInstances: [], conversationTitles: {}, runningTools: [], memoryEntries: [], memoryCount: 0,
  modelOptions: [], loadingModels: false, configuring: false, sending: false, appMode: "chat", slashCommands: [],
  onSelectConversation: noop, onOpenProject: noop, onNewProjectSession: noop, onNewConversation: noop, onOpenSettings: noop,
  onSend: async () => {}, onAbort: noop, onRemember: noop, onCreateTaskFromChat: noop, onModelChange: noop,
  onThinkingLevelChange: noop, onAppModeChange: noop, onNavigate: noop, onToggleSidebar: noop,
};
function render(activeView: string, sidebarOpen: boolean) {
  return renderToStaticMarkup(createElement(ReferenceWorkspacePreview, {
    ...defaults, activeView, sidebarOpen,
    customContent: activeView === "capabilities"
      ? createElement(SettingsSidebar, { activeTab: "general", onSelectTab: noop })
      : createElement("div", null, `previous-${activeView}`),
  }));
}

describe("settings exclusive navigation", () => {
  it.each([true, false])("hides and disables the main navigation with saved sidebar=%s", sidebarOpen => {
    const html = render("capabilities", sidebarOpen);
    expect(html).toMatch(/class="reference-workspace[^"]*left-collapsed[^"]*context-collapsed/);
    expect(html).toMatch(/<aside id="workspace-sidebar"[^>]*inert=""[^>]*aria-hidden="true"/);
    expect(html).not.toContain('class="pa-sidebar-restore-bar"');
    expect(html).not.toContain('aria-label="展开侧边栏"');
    expect(html.match(/role="tab"/g)).toHaveLength(8);
    expect(html).toContain("常规偏好");
    expect(html).toContain("安全与认证");
    expect(html).not.toContain("执行底座");
  });
  it.each(["today", "chat", "projects", "git", "activity"])("preserves both main-navigation states on return to %s", view => {
    for (const sidebarOpen of [true, false]) {
      const before = render(view, sidebarOpen);
      render("capabilities", sidebarOpen);
      const after = render(view, sidebarOpen);
      expect(after).toBe(before);
      expect(after.includes("left-collapsed")).toBe(!sidebarOpen);
      expect(after).toContain(`previous-${view}`);
      expect(after.includes('aria-label="展开侧边栏"')).toBe(!sidebarOpen);
    }
  });
  it("excludes settings from main-navigation actions without excluding normal pages", () => {
    expect(supportsMainNavigation("capabilities")).toBe(false);
    for (const view of [undefined, "today", "chat", "projects", "git", "memory", "activity"]) {
      expect(supportsMainNavigation(view)).toBe(true);
    }
  });
});
