import { PanelLeftOpen, PanelRight } from "../../icons";
import { formatShortcut } from "../../../lib/platform";

// Settings owns its category navigation; do not overwrite the saved workspace preference.
export function supportsMainNavigation(view = "chat"): boolean {
  return view !== "capabilities";
}

export function supportsContextInspector(view = "chat"): boolean {
  return !["capabilities", "memory", "goals", "projects", "activity", "agent", "today"].includes(view);
}

export function WorkspacePanelControls({ sidebarOpen, onToggleSidebar, inspectorAvailable, inspectorOpen, onToggleInspector }: {
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  inspectorAvailable: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
}) {
  const restoreLeft = sidebarOpen === false && Boolean(onToggleSidebar);
  if (!restoreLeft && !inspectorAvailable) return null;
  return <div className="pa-sidebar-restore-bar">
    {restoreLeft && <button type="button" className="pa-sidebar-restore-button"
      title={`展开侧边栏 (${formatShortcut("⌘B")})`} aria-label="展开侧边栏"
      aria-expanded={false} aria-controls="workspace-sidebar" onClick={onToggleSidebar}>
      <PanelLeftOpen size={16} />
    </button>}
    {inspectorAvailable && <button type="button" className="pa-sidebar-restore-button pa-context-toggle"
      title={inspectorOpen ? "收起右侧栏" : "展开右侧栏"}
      aria-label={inspectorOpen ? "收起右侧栏" : "展开右侧栏"}
      aria-expanded={inspectorOpen} aria-controls="workspace-context-inspector" onClick={onToggleInspector}>
      <PanelRight size={16} />
    </button>}
  </div>;
}
