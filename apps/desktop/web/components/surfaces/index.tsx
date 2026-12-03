// Barrel export for desktop surfaces and dialogs

// Dialogs
export { ProviderAuthDialog } from "./dialogs/provider-auth-dialog";
export { EditProfileDialog } from "./dialogs/edit-profile-dialog";
export { AuthAccountDialog } from "./dialogs/auth-account-dialog";
export { RenameConversationDialog } from "./dialogs/rename-conversation-dialog";
export { DeleteConversationDialog } from "./dialogs/delete-conversation-dialog";
export { DeleteProjectDialog, type DeleteProjectTarget } from "./dialogs/delete-project-dialog";
export { ConversationUiDialog } from "./dialogs/conversation-ui-dialog";
export { CreateTaskDialog } from "./dialogs/create-task-dialog";
export { QuickSaveMemoryDialog, type QuickSaveMemoryDialogProps } from "./dialogs/quick-save-memory-dialog";
export { ShortcutsDialog, type ShortcutsDialogProps } from "./dialogs/shortcuts-dialog";
export { FilePreviewDialog, type FilePreviewDialogProps } from "./dialogs/file-preview-dialog";

// Panels
export { ContextPanel, TokenCompositionBar, MetricCard } from "./panels/context-panel";
export {
	MemorySurface,
	parseMemoryEntry,
	formatAuditTimestamp,
	prettyJson,
	type ParsedMemoryEntry,
	MEMORY_STARTERS,
} from "./panels/memory-surface";
export { IntelligenceSurface, parseCommand, formatUptime } from "./panels/intelligence-surface";
export { DaemonSurface } from "./panels/daemon-surface";
export { CapabilitiesSurface, ModelProvidersPanel } from "./panels/capabilities-surface";
export { TasksSurface } from "./panels/tasks-surface";
export { GitSurface } from "./panels/git-surface";
export { GoalsSurface } from "./panels/goals-surface";
export { ProjectsSurface } from "./panels/projects-surface";
export { ActivitySurface } from "./panels/activity-surface";
export { AgentSurface } from "./panels/agent-surface";

// HUD


// Workspace
export { NowSurface } from "./now/now-surface";
export { ReferenceWorkspacePreview } from "./workspace/workspace-preview";
export { ComposerStatusDock, type TokenStatsData } from "./workspace/composer-status-dock";
export { AgentActionChain } from "./workspace/action-chain";
export { ReasoningBlock } from "./workspace/reasoning-block";
export { ModeTabBar, type AppMode } from "./workspace/mode-tab-bar";
export { TurnProgressRow } from "./workspace/turn-progress-row";

// Sidebar
export { ConversationSidebar } from "./sidebar/conversation-sidebar";
export { AppRail, type MoreView, MORE_ITEMS } from "./sidebar/app-rail";
export { SidebarHeader } from "./sidebar/sidebar-header";

// Chat
export { MessageImages } from "./chat/message-images";
