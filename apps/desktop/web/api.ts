import { isMacOS } from "./lib/platform";
import type { FollowUpReply } from "./lib/follow-up-queue";
import type { SpeechInputEvent } from "./lib/speech-recognition";
import type {
	AppSettings,
	ActionCardRecord,
	PersonalMemoryRecord,
	PersonalGoalRecord,
	TodayBriefing,
	SafetyStatus,
	DecisionMetrics,
	DiscreteDecisionAction,
} from "./lib/app-types";
import type {
	AgentInstance,
	AgnesImageRequest,
	AgnesImageResult,
	AgnesMediaCapabilities,
	AgnesVideoRequest,
	AgnesVideoResult,
	ArchivedMemoryEntry,
	AutoPilotTask,
	AvailableModel,
	ConversationCapabilities,
	ConversationModelOption,
	ConversationSnapshot,
	ConversationState,
	ConversationStats,
	ConversationUiResponse,
	CreateConversationInput,
	CreateTaskInput,
	DesktopSnapshot,
	DocumentTextExtractionInput,
	DocumentTextExtractionResult,
	GitBranch,
	GitFileChange,
	GitFileStatus,
	GitStatusResult,
	ImageContent,
	MediaSaveInput,
	ModelProbeResult,
	ModelProviderConfig,
	PortProcessInfo,
	ProviderPingResult,
	SystemTelemetryData,
	TaskDefinition,
	TaskRun,
	ThinkingLevel,
	TodoState,
	VisionFallbackConfig,
	VisionFallbackModel,
	WorkspaceFileContent,
	WorkspaceSummary,
} from "./types";

export type DaemonStatus = "connected" | "reconnecting" | "disconnected";

export interface UserProfile {
	nickname?: string;
	avatar?: string;
	avatarEmoji?: string;
	avatarUrl?: string;
	synced?: boolean;
	updatedAt?: string;
	userRole?: string;
	userHabits?: string;
	assistantName?: string;
	assistantRole?: string;
	tone?: "concise" | "professional" | "friendly" | "custom";
	customTonePrompt?: string;
	codeStyle?: string;
	responseLanguage?: string;
}

type OpenPiBridge = {
	isNative: boolean;
	invoke: (channel: string, args?: unknown) => Promise<unknown>;
	onConversationEvent: (handler: (payload: { instanceId: string; event: unknown }) => void) => () => void;
	onRefreshData: (handler: () => void) => () => void;
	onSpeechEvent: (handler: (event: SpeechInputEvent) => void) => () => void;
	onDaemonRestartDeferred: (handler: () => void) => () => void;
	onDaemonStatus?: (handler: (status: DaemonStatus) => void) => () => void;
	onNavigate?: (handler: (view: string, extra?: unknown) => void) => () => void;
	onNewConversation?: (handler: () => void) => () => void;
	onComposerPrefill?: (handler: (draft: { text: string; images?: string[] }) => void) => () => void;
	onSendMessage?: (handler: (payload: { text: string; images?: any[] }) => void) => () => void;
	onAutoPilotEvent?: (handler: (payload: { task: AutoPilotTask }) => void) => () => void;
	onRuntimeUpdateProgress?: (handler: (progress: RuntimeUpdateProgress) => void) => () => void;
	onOAuthCallback?: (handler: (payload: { hash: string }) => void) => () => void;
	onSelectConversation?: (handler: (instanceId: string) => void) => () => void;
	emitSelectConversation?: (instanceId: string) => void;
	onIslandState?: (handler: (payload: { expanded: boolean }) => void) => () => void;
	onThemeSync?: (handler: (payload: { mode: string; flavor?: string }) => void) => () => void;
};

function bridge(): OpenPiBridge | undefined {
	if (typeof window === "undefined") return undefined;
	return (window as unknown as { openpi?: OpenPiBridge }).openpi;
}

const isNative = Boolean(bridge()?.isNative);

const NON_RETRYABLE_CHANNELS = new Set([
	"send_message",
	"steer_conversation",
	"follow_up_conversation",
	"delete_conversation",
	"delete_task",
	"create_conversation",
	"run_task",
	"create_task",
	"set_task_paused",
		"cancel_run",
		"execute_action_card",
		"execute_through_gateway",
	"spawn_subagent",
	"save_media",
]);

async function call<T>(channel: string, args?: unknown, maxRetries = 4): Promise<T> {
	const api = bridge();
	if (!api) throw new Error("OpenPI desktop bridge unavailable. Launch with Electron.");

	let delay = 350;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			return (await api.invoke(channel, args)) as T;
		} catch (error: any) {
			const message = error?.message || String(error);
			const isDisconnectError =
				/daemon (connection closed|disconnected|unavailable)|not connected|timed out connecting/i.test(message);
			if (isDisconnectError && attempt < maxRetries && !NON_RETRYABLE_CHANNELS.has(channel)) {
				await new Promise((resolve) => setTimeout(resolve, delay));
				delay *= 2;
				continue;
			}
			throw error;
		}
	}
	throw new Error(`IPC call ${channel} failed after retries`);
}

export interface CloudSyncStatus {
	configured: boolean;
	signedIn: boolean;
	authRequired: boolean;
	lastSyncAt?: string | null;
	lastError?: string | null;
	pushed: number;
	pulled: number;
	passphraseSet: boolean;
}

export interface LanStatus {
	/** Whether the LAN WebSocket server is enabled in app_settings.json. */
	enabled: boolean;
	port: number;
	pairedDevices: number;
	/** The pending pairing code, or null when none has been issued. */
	code: string | null;
}

/**
 * Declarative limits of one agent backend, as reported by the daemon
 * (`agent_backend_status.capabilities`). These come from the engine's single
 * capability table, so the UI never promises what the backend will refuse.
 */
export interface AgentBackendCapabilities {
	/**
	 * Accepts inline image content blocks. Documents always work: they are
	 * inlined into the prompt as text before sending.
	 */
	imageAttachments: boolean;
	/** Has a per-turn non-user channel (codex `thread/inject_items`). */
	injectChannel: boolean;
	/** Keeps its own session store, so a resume skips the journal replay. */
	nativeResume: boolean;
	/** Honours tool / time budgets mid-turn. */
	budgetEnforced: boolean;
}

export type AgentBackendId = "pi" | "codex" | "native";

export interface AgentBackendStatus {
	/** The saved choice (`pi` / `codex` / `native` / `auto`), or null when never set. */
	configured: string | null;
	/** `OPENPI_BACKEND`, when the environment pins the backend. */
	envOverride: string | null;
	/** True when the env override outranks the saved choice. */
	envWins: boolean;
	/** The backend that will actually run the next turn. */
	effective: string;
	available: { pi: boolean; codex: boolean; native: boolean };
	/** Absent on daemons older than the capability channel — treat as "unknown". */
	capabilities?: Partial<Record<AgentBackendId, AgentBackendCapabilities>>;
	paths: {
		bundledDir: string | null;
		pi: string | null;
		codex: string | null;
		piHome: string;
		codexHome: string;
	};
}

export const desktopApi = {
	isNative,
	getSnapshot: (opts?: { includeStopped?: boolean }) =>
		call<DesktopSnapshot>("get_snapshot", { includeStopped: Boolean(opts?.includeStopped) }),
	getConversation: (instanceId: string) => call<ConversationSnapshot>("get_conversation", { instanceId }),
	getConversationStats: (instanceId: string) => call<ConversationStats>("get_conversation_stats", { instanceId }),
	getProviderBalance: (provider: string) =>
		call<{ currency: string; totalBalance: number } | null>("get_provider_balance", { provider }),
	getSessionTodo: (instanceId: string) => call<TodoState | null>("get_session_todo", { instanceId }),
	// Real journal entries (last N), not a stub: each row is
	// `{ seq, timestamp, type, role, summary, truncated }`.
	getSessionEvents: (instanceId: string, limit = 20) => call<any[]>("get_session_events", { instanceId, limit }),
	getConversationModels: (instanceId: string) =>
		call<ConversationModelOption[]>("get_conversation_models", { instanceId }),
	getConversationCapabilities: (instanceId: string) =>
		call<ConversationCapabilities>("get_conversation_capabilities", { instanceId }),
	reloadConversationCapabilities: (instanceId: string) =>
		call<ConversationCapabilities>("reload_conversation_capabilities", { instanceId }),
	installConversationPackage: (instanceId: string, source: string, local = false) =>
		call<ConversationCapabilities>("install_conversation_package", { instanceId, source, local }),
	removeConversationPackage: (instanceId: string, source: string, local = false) =>
		call<ConversationCapabilities>("remove_conversation_package", { instanceId, source, local }),
	installSkill: (data: { id: string; name: string; description: string; content?: string; instanceId?: string }) =>
		call<ConversationCapabilities>("install_skill", data),
	removeSkill: (data: { id: string; instanceId?: string }) =>
		call<ConversationCapabilities>("remove_skill", data),
	setConversationModel: (instanceId: string, provider: string, modelId: string) =>
		call<ConversationState>("set_conversation_model", { instanceId, provider, modelId }),
	setConversationThinkingLevel: (instanceId: string, level: ThinkingLevel) =>
		call<ConversationState>("set_conversation_thinking_level", { instanceId, level }),
	createConversation: (input: CreateConversationInput) =>
		call<AgentInstance>("create_conversation", {
			label: input.label,
			cwd: input.cwd,
			mode: input.mode,
			inMemory: input.inMemory,
		}),
	selectWorkspace: async (defaultPath?: string): Promise<string | undefined> => {
		// Native folder selection currently uses AppleScript. Other systems retain
// workspace creation through an explicit path, not a non-functional picker.
const res = isMacOS
? await call<string | null | undefined>("select_workspace", { defaultPath })
: window.prompt("请输入项目工作区的绝对路径（当前平台暂不支持原生文件夹选择器）", defaultPath ?? "");
		return typeof res === "string" && res.trim().length > 0 ? res : undefined;
	},
	getWorkspaceSummary: (cwd: string) => call<WorkspaceSummary>("get_workspace_summary", { cwd }),
	readWorkspaceFile: (cwd: string, path: string) => call<WorkspaceFileContent>("read_workspace_file", { cwd, path }),
	openFileInEditor: (filePath: string, cwd?: string) =>
		call<{ success: boolean; error?: string }>("open_file_in_editor", { filePath, cwd }),
	extractDocumentText: (input: DocumentTextExtractionInput) =>
		call<DocumentTextExtractionResult>("extract_document_text", input),
	sendMessage: (instanceId: string, message: string, images: ImageContent[], sessionName?: string) =>
		call<boolean>("send_message", { instanceId, message, images, sessionName }),
	steerConversation: (instanceId: string, message: string, images: ImageContent[] = []) =>
		call<boolean>("steer_conversation", { instanceId, message, images }),
	followUpConversation: (instanceId: string, message: string, images: ImageContent[] = []) =>
		// The daemon says whether the turn started or was parked (`status`/`position`),
		// and rejects the call when the per-session queue is full. Both sides of that
		// answer are contract, so the reply is returned as-is instead of a boolean.
		call<FollowUpReply | boolean>("follow_up_conversation", { instanceId, message, images }),
	abortConversation: (instanceId: string, reason?: string) => call<boolean>("abort_conversation", { instanceId, reason }),
	compactConversation: (instanceId: string, customInstructions?: string) =>
		call<unknown>("compact_conversation", { instanceId, customInstructions }),
	renameConversation: (instanceId: string, name: string) =>
		call<AgentInstance>("rename_conversation", { instanceId, name }),
	setConversationWorkspace: (instanceId: string, cwd?: string) =>
		call<{ ok: boolean; cwd: string }>("set_conversation_workspace", { instanceId, cwd }),
	deleteConversation: (instanceId: string) => call<boolean>("delete_conversation", { instanceId }),
	watchConversation: (instanceId: string) => call<boolean>("watch_conversation_stream", { instanceId }),
	stopWatchingConversation: (instanceId: string) => call<boolean>("stop_conversation_stream", { instanceId }),
	stopConversationStream: (instanceId: string) => call<boolean>("stop_conversation_stream", { instanceId }),
	respondConversationUi: (instanceId: string, response: ConversationUiResponse) =>
		call<boolean>("respond_conversation_ui", { instanceId, response }),
	createTask: (input: CreateTaskInput) => call<TaskDefinition>("create_task", { input }),
	setTaskPaused: (taskId: string, paused: boolean) => call<TaskDefinition>("set_task_paused", { taskId, paused }),
	deleteTask: (taskId: string) => call<boolean>("delete_task", { taskId }),
	runTask: (taskId: string) => call<TaskRun>("run_task", { taskId }),
	cancelRun: (runId: string) => call<TaskRun>("cancel_run", { runId }),
	readRunLog: (runId: string, stream: "stdout" | "stderr") => call<string>("read_run_log", { runId, stream }),
	startDaemon: () => call<boolean>("start_daemon"),
	stopDaemon: () => call<boolean>("stop_daemon"),
	restartDaemon: () => call<boolean>("restart_daemon"),
	pruneStoppedInstances: () => call<{ deleted: number; total: number }>("prune_stopped_instances"),
	listMemoryIndex: (cwd: string, scope: "project" | "global" = "project") =>
		call<string[]>("list_memory_index", { cwd, scope }),
	writeMemoryEntry: (
		cwd: string,
		memoryType: string,
		key: string,
		value: string,
		body?: string,
		scope: "project" | "global" = "project",
	) => call<boolean>("write_memory_entry", { cwd, memoryType, key, value, body, scope }),
	deleteMemoryEntry: (cwd: string, memoryType: string, key: string, scope: "project" | "global" = "project") =>
		call<boolean>("delete_memory_entry", { cwd, memoryType, key, scope }),

	// Personal Agent OS APIs
		listPersonalMemories: (category?: string, minImportance?: number, limit = 50, offset = 0) =>
			call<{ memories: PersonalMemoryRecord[]; total?: number }>("list_personal_memories", { category, minImportance, limit, offset }),
	upsertPersonalMemory: (memory: PersonalMemoryRecord) =>
		call<{ success: boolean; id: string }>("upsert_personal_memory", { memory }),
	deletePersonalMemory: (id: string) =>
		call<{ success: boolean }>("delete_personal_memory", { id }),

	listPersonalGoals: (status?: string, limit = 50) =>
		call<{ goals: PersonalGoalRecord[] }>("list_personal_goals", { status, limit }),
	upsertPersonalGoal: (goal: PersonalGoalRecord) =>
		call<{ success: boolean; id: string }>("upsert_personal_goal", { goal }),
	updatePersonalGoalProgress: (id: string, progress: number, status?: string) =>
		call<{ success: boolean }>("update_personal_goal_progress", { id, progress, status }),
	deletePersonalGoal: (id: string) =>
		call<{ success: boolean }>("delete_personal_goal", { id }),
	getTodayBriefing: () =>
		call<TodayBriefing>("get_today_briefing"),
	listActionCards: (status?: string, limit = 50) =>
		call<{ cards: ActionCardRecord[] }>("list_action_cards", { status, limit }),
	dismissActionCard: (id: string) =>
			call<{ success: boolean }>("dismiss_action_card", { id }),
		executeActionCard: (id: string) =>
			call<{ success: boolean; message: string; tokensUsed?: number; durationMs?: number }>("execute_action_card", { id }),

	// 对话内多 agent 调度：@ 单个 / @所有人，回答写回当前对话的日志
	conversationDispatch: (conversationId: string, text: string, mentions: { model: string; label: string }[]) =>
		call<{ accepted: boolean }>("conversation_dispatch", { conversationId, text, mentions }),

	// 让「个人层主动执行」真正穿透统一网关（受权限 / 预算 / 熔断约束）
	executeThroughGateway: (context: string, action = "proactive:card", isReadOnly = true) =>
		call<{ success: boolean; message: string; tokensUsed: number; durationMs: number }>(
			"execute_through_gateway",
			{
				request: {
					goalId: null,
					action,
					priority: "normal",
					context,
					permission: isReadOnly ? "read_only" : "write",
					isReadOnly,
					hasUserConfirmation: false,
					estimatedTokens: 2000,
					constraint: {
						timeoutMs: 60000,
						memoryLimitMb: 0,
						retryBudget: 0,
						concurrencyLimit: 3,
						outputLimitBytes: 0,
						toolCallLimit: 15,
						recursiveAgentDepth: 0,
						globalKillSwitch: false,
					},
				},
			},
		),

	// v1.1 Safety, Reliability & Gateway APIs
	getSafetyStatus: () =>
		call<SafetyStatus>("get_safety_status"),
	evaluateDecision: (metrics: Partial<DecisionMetrics>) =>
		call<{ action: DiscreteDecisionAction; discreteAction: any; metrics: DecisionMetrics }>("evaluate_decision", { metrics }),
	rollbackPreference: (id: string) =>
		call<{ success: boolean; rolledBackId: string }>("rollback_preference", { id }),
	classifyUserReaction: (feedback: string, isRepetitive = false) =>
		call<{ category: string }>("classify_user_reaction", { feedback, isRepetitive }),

	memoryMeta: (cwd: string) =>
		call<{
			meta: {
				lastMaintainAt?: string;
				sessionCountSinceMaintain?: number;
				lastLlmExtractAt?: string;
				lastIdleOrganizeAt?: string;
			};
			projectCount: number;
			globalCount: number;
			archiveCount?: number;
			digestCount?: number;
			latestDigest?: string | null;
			hasVectors?: boolean;
			hasLexicon?: boolean;
			features?: {
				proactiveInject?: boolean;
				softExtractEveryTurn?: boolean;
				autoSessionDigest?: boolean;
				promoteUserToGlobal?: boolean;
				searchArchive?: boolean;
			};
		}>("memory_meta", { cwd }),
	maintainMemory: (cwd: string) =>
		call<{
			project: { before: number; after: number; merged: number; pruned: number };
			global: { before: number; after: number; merged: number; pruned: number };
		}>("maintain_memory", { cwd }),
	listArchivedMemory: (cwd?: string, scope: "project" | "global" = "project") =>
		call<ArchivedMemoryEntry[]>("list_archived_memory", { cwd, scope }),
	restoreArchivedMemory: (cwd: string | undefined, scope: "project" | "global", entry: { type: string; key: string; value: string; body?: string }) =>
		call<any>("restore_archived_memory", { cwd, scope, entry }),
	getMemoryHub: (cwd?: string) =>
		call<{
			summary: string;
			handbook: string;
			rolloutSummaries: Array<{ slug: string; fileName: string; date: string; content: string }>;
			skills: Array<{ name: string; content: string }>;
			stats: { pending: number; running: number; completed: number; failed: number; unconsolidatedStage1: number };
			recentJobs: any[];
		}>("get_memory_hub", { cwd }),
	saveMemoryHandbook: (content: string, cwd?: string) =>
		call<{ ok: boolean }>("save_memory_handbook", { content, cwd }),
	triggerMemoryConsolidation: (force = true) =>
		call<{ ok: boolean }>("trigger_memory_consolidation", { force }),
	listIntelligenceRuns: (cwd: string) => call<string[]>("list_intelligence_runs", { cwd }),
	readIntelligenceRun: (cwd: string, runId: string) => call<string>("read_intelligence_run", { cwd, runId }),
	stopInstance: (instanceId: string) => call<boolean>("stop_instance", { instanceId }),
	getConversationCommands: (instanceId: string) => call<string[]>("get_conversation_commands", { instanceId }),
	setupStatus: () => call<{ enabled: boolean; agentDir: string; workspace: string; repoRoot: string }>("setup_status"),
	defaultWorkspace: () => call<string>("default_workspace"),
	getModelProviders: () => call<Record<string, ModelProviderConfig>>("get_model_providers"),
	getModelCatalog: (instanceId: string) => call<AvailableModel[]>("get_model_catalog", { instanceId }),
	getAvailableModels: (instanceId: string) => call<AvailableModel[]>("get_available_models", { instanceId }),
	getProviderAuthStatus: (instanceId: string) =>
		call<Array<{ provider: string; type?: string; source?: string; configured: boolean }>>(
			"get_provider_auth_status",
			{ instanceId },
		),
	providerLogin: (instanceId: string, provider: string, authType: "oauth" | "api_key") =>
		call<{ provider: string; type: string }>("provider_login", { instanceId, provider, authType }),
	providerLogout: (instanceId: string, provider: string) => call<boolean>("provider_logout", { instanceId, provider }),
	openExternal: (url: string) => call<boolean>("open_external", { url }),
	getUserProfile: () => call<UserProfile>("get_user_profile"),
	saveUserProfile: (profile: Partial<UserProfile>) => call<UserProfile>("save_user_profile", profile),
	getVisionFallback: () => call<VisionFallbackConfig>("get_vision_fallback"),
	getVisionFallbackModels: () => call<VisionFallbackModel[]>("get_vision_fallback_models"),
	configureVisionFallback: async (input: { apiKey?: string; enabled: boolean; model?: string }) => {
		const result = await call<VisionFallbackConfig>("configure_vision_fallback", input);
		window.dispatchEvent(new Event("openpi:model-providers-changed"));
		return result;
	},
	saveModelProvider: async (providerId: string, config: ModelProviderConfig) => {
		const result = await call<boolean>("save_model_provider", { providerId, config });
		window.dispatchEvent(new Event("openpi:model-providers-changed"));
		return result;
	},
	deleteModelProvider: async (providerId: string) => {
		const result = await call<boolean>("delete_model_provider", { providerId });
		window.dispatchEvent(new Event("openpi:model-providers-changed"));
		return result;
	},
	fetchProviderRemoteModels: async (input: { providerId?: string; baseUrl?: string; apiKey?: string }) => {
		const result = await call<{ success: boolean; count: number; models: any[] }>("fetch_provider_remote_models", input);
		window.dispatchEvent(new Event("openpi:model-providers-changed"));
		return result;
	},
	pingModelProvider: (
		params: { providerId?: string; baseUrl?: string; apiKey?: string } | string,
		options?: { baseUrl?: string; apiKey?: string; api?: string }
	) => {
		const payload =
			typeof params === "string"
				? { providerId: params, baseUrl: options?.baseUrl || "", apiKey: options?.apiKey }
				: params;
		return call<ProviderPingResult>("ping_model_provider", payload);
	},
	probeModelCapabilities: (params: { providerId?: string; modelId: string; baseUrl?: string; apiKey?: string }) =>
		call<ModelProbeResult>("probe_model_capabilities", params),
	batchProbeProviderModels: (params: { providerId: string; modelIds?: string[]; baseUrl?: string; apiKey?: string }) =>
		call<{ results: ModelProbeResult[]; count: number }>("batch_probe_provider_models", params),
	getMediaCapabilities: () => call<AgnesMediaCapabilities>("get_media_capabilities"),
	generateImage: (input: AgnesImageRequest) => call<AgnesImageResult>("generate_image", input),
	createVideo: (input: AgnesVideoRequest) => call<AgnesVideoResult>("create_video", input),
	getVideo: (videoId: string) => call<AgnesVideoResult>("get_video", { videoId }),
	saveMedia: (input: MediaSaveInput) => call<string | undefined>("save_media", input),
	startSpeechRecognition: (sessionId: string, language: string) =>
		call<boolean>("start_speech_recognition", { sessionId, language }),
	stopSpeechRecognition: (sessionId: string) => call<boolean>("stop_speech_recognition", { sessionId }),
	notifyTaskCompleted: (opts?: { message?: string; title?: string; durationMs?: number; force?: boolean }) =>
		call<boolean>("notify_task_completed", opts),
	setNativeTheme: (theme: "system" | "dark" | "light", flavor?: string) =>
		call<boolean>("set_native_theme", { theme, flavor }),
	getAppSettings: () => call<AppSettings>("get_app_settings"),
	updateAppSettings: async (patch: Partial<AppSettings>) => {
		const result = await call<AppSettings>("update_app_settings", patch);
		window.dispatchEvent(new Event("openpi:app-settings-changed"));
		return result;
	},
	// Git operations
	getGitStatus: (cwd?: string) => call<GitStatusResult>("git_status", { cwd }),
	getGitDiff: (opts?: { cwd?: string; path?: string; staged?: boolean }) =>
		call<{ diff: string; error?: string }>("git_diff", opts),
	gitStage: (opts?: { cwd?: string; paths?: string[]; all?: boolean }) =>
		call<{ ok: boolean; error?: string }>("git_stage", opts),
	gitUnstage: (opts?: { cwd?: string; paths?: string[]; all?: boolean }) =>
		call<{ ok: boolean; error?: string }>("git_unstage", opts),
	gitDiscard: (opts: { cwd?: string; paths: string[] }) =>
		call<{ ok: boolean; error?: string }>("git_discard", opts),
	gitCommit: (opts: { cwd?: string; message: string; stageAll?: boolean }) =>
		call<{ ok: boolean; output?: string; error?: string }>("git_commit", opts),
	getGitBranches: (cwd?: string) =>
		call<{ current: string; branches: GitBranch[]; error?: string }>("git_branches", { cwd }),
	gitCheckout: (opts: { cwd?: string; branch: string; create?: boolean }) =>
		call<{ ok: boolean; currentBranch?: string; error?: string }>("git_checkout", opts),
	gitSync: (opts: { cwd?: string; action: "pull" | "push" | "sync" }) =>
		call<{ ok: boolean; output?: string; error?: string }>("git_sync", opts),
	gitInit: (cwd?: string) =>
		call<{ ok: boolean; output?: string; error?: string }>("git_init", { cwd }),
	gitResolveConflict: (opts: { cwd?: string; path: string; strategy: "ours" | "theirs" }) =>
		call<{ ok: boolean; status?: GitStatusResult; error?: string }>("git_resolve_conflict", opts),
	applyDiffHunks: (opts: { cwd?: string; filename: string; hunks: any[] }) =>
		call<{ success: boolean; appliedCount?: number; error?: string }>("apply_diff_hunks", opts),
	spawnSubagent: (opts: { goal: string; role?: string; cwd?: string; timeout_secs?: number }) =>
		call<{ success: boolean; role?: string; goal?: string; summary?: string; error?: string }>("spawn_subagent", opts),

	// ── System Operations ───────────────────────────────────────────────
	getSystemTelemetry: () =>
		call<SystemTelemetryData>("system_get_telemetry"),
	listListeningPorts: (port?: number) =>
		call<PortProcessInfo[]>("system_list_ports", { port }),
	killPort: (port: number) =>
		call<{ success: boolean; killed: number[] }>("system_kill_port", { port }),
	captureScreen: (opts?: { target?: "fullscreen" | "window"; savePath?: string }) =>
		call<{ path: string; dataUrl?: string }>("system_capture_screen", opts),
	getActiveApp: () =>
		call<{ name: string; title: string; url?: string }>("system_get_active_app"),
	manageClipboard: (opts: { action: "read" | "write"; text?: string }) =>
		call<{ text?: string; hasImage?: boolean; ok?: boolean; length?: number }>("system_manage_clipboard", opts),
	toggleHud: () =>
		call<boolean>("toggle_hud_window"),

	// ── Codebase Symbol Graph ──────────────────────────────────────────
	searchCodeSymbols: (opts: { cwd?: string; query: string; kind?: string; limit?: number }) =>
		call<{ symbols: any[]; totalCount: number; totalIndexed: number; filesIndexed: number }>(
			"search_code_symbols",
			opts,
		),
	getCodeSymbolReferences: (opts: { cwd?: string; symbol: string }) =>
		call<{ symbol: string; references: Array<{ filePath: string; line: number; lineContent: string }>; count: number }>(
			"get_symbol_references",
			opts,
		),

	onConversationEvent: (handler: (payload: { instanceId: string; event: unknown }) => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onConversationEvent(handler);
	},
	onRefreshData: (handler: () => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onRefreshData(handler);
	},
	onSpeechEvent: (handler: (event: SpeechInputEvent) => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onSpeechEvent(handler);
	},
	onDaemonRestartDeferred: (handler: () => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onDaemonRestartDeferred(handler);
	},
	onDaemonStatus: (handler: (status: DaemonStatus) => void) => {
		const api = bridge();
		if (!api?.onDaemonStatus) return () => undefined;
		return api.onDaemonStatus(handler);
	},
	onNavigate: (handler: (view: string, extra?: unknown) => void) => {
		const api = bridge();
		if (!api?.onNavigate) return () => undefined;
		return api.onNavigate(handler);
	},
	onNewConversation: (handler: () => void) => {
		const api = bridge();
		if (!api?.onNewConversation) return () => undefined;
		return api.onNewConversation(handler);
	},
	onComposerPrefill: (handler: (draft: { text: string; images?: string[] }) => void) => {
		const api = bridge();
		if (!api?.onComposerPrefill) return () => undefined;
		return api.onComposerPrefill(handler);
	},
	onSendMessage: (handler: (payload: { text: string; images?: any[] }) => void) => {
		const api = bridge();
		if (!api?.onSendMessage) return () => undefined;
		return api.onSendMessage(handler);
	},
	onOAuthCallback: (handler: (payload: { hash: string }) => void) => {
		const api = bridge();
		if (!api?.onOAuthCallback) return () => undefined;
		return api.onOAuthCallback(handler);
	},
	onSelectConversation: (handler: (instanceId: string) => void) => {
		const api = bridge();
		if (!api?.onSelectConversation) return () => undefined;
		return api.onSelectConversation(handler);
	},
	emitSelectConversation: (instanceId: string) => {
		const api = bridge();
		api?.emitSelectConversation?.(instanceId);
	},
	onIslandState: (handler: (payload: { expanded: boolean }) => void) => {
		const api = bridge();
		if (!api?.onIslandState) return () => undefined;
		return api.onIslandState(handler);
	},
	onThemeSync: (handler: (payload: { mode: string; flavor?: string }) => void) => {
		const api = bridge();
		if (!api?.onThemeSync) return () => undefined;
		return api.onThemeSync(handler);
	},

	// ── Auto-Pilot Autonomous Delivery & Self-Healing Loop ──────────────────────────
	startAutoPilotTask: (opts: { cwd?: string; prompt: string; testCommand?: string; maxIterations?: number }) =>
		call<AutoPilotTask>("start_autopilot_task", opts),
	getAutoPilotStatus: (opts: { taskId: string }) =>
		call<{ task: AutoPilotTask | null }>("get_autopilot_status", opts),
	mergeAutoPilotTask: (opts: { taskId: string }) =>
		call<{ success: boolean; error?: string }>("merge_autopilot_task", opts),
	discardAutoPilotTask: (opts: { taskId: string }) =>
		call<{ success: boolean; error?: string }>("discard_autopilot_task", opts),
	continueAutoPilotTask: (opts: { taskId: string; additionalIterations?: number }) =>
		call<AutoPilotTask>("continue_autopilot_task", opts),
	onAutoPilotEvent: (handler: (payload: { task: AutoPilotTask }) => void) => {
		const api = bridge();
		if (!api?.onAutoPilotEvent) return () => undefined;
		return api.onAutoPilotEvent(handler);
	},
	focusMainWindow: () => call<boolean>("focus_main_window"),
	setIslandExpanded: (expanded: boolean, mode?: "idle" | "working" | "expanded" | "attention") =>
		call<boolean>("set_island_expanded", { expanded, mode }),
	openMainFromIsland: () => call<boolean>("open_main_from_island"),
	toggleIslandWindow: () => call<boolean>("toggle_island_window"),
	showIslandWindow: () => call<boolean>("show_island_window"),
	hideIslandWindow: () => call<boolean>("hide_island_window"),

	// ── Cloud account data sync ──────────────────────────────────────────────
	cloudSetAuth: (input: {
		url: string;
		anonKey: string;
		accessToken: string;
		expiresAt: number;
	}) => call<CloudSyncStatus>("cloud_set_auth", input),
	cloudClearAuth: () => call<{ signedIn: boolean }>("cloud_clear_auth"),
	cloudSetPassphrase: (passphrase: string) =>
		call<CloudSyncStatus>("cloud_set_passphrase", { passphrase }),
	cloudClearPassphrase: () => call<CloudSyncStatus>("cloud_clear_passphrase"),
	cloudRegisterProject: (path: string) =>
		call<{ registered: boolean }>("cloud_register_project", { path }),
	cloudSyncNow: () => call<CloudSyncStatus>("cloud_sync_now"),
	cloudStatus: () => call<CloudSyncStatus>("cloud_status"),

	// ── LAN remote (phone pairing over the local network) ────────────────────
	lanStatus: () => call<LanStatus>("lan_status"),
	lanBeginPairing: () => call<{ code: string; expiresInSec: number }>("lan_begin_pairing"),
	lanSetEnabled: (enabled: boolean) => call<LanStatus>("lan_set_enabled", { enabled }),
	lanRevokeDevices: () => call<{ revoked: boolean }>("lan_revoke_devices"),

	// ── Agent backend (pi / codex / native) ─────────────────────────────────
	agentBackendStatus: () => call<AgentBackendStatus>("agent_backend_status"),
	agentBackendSet: (backend: string) =>
		call<AgentBackendStatus>("agent_backend_set", { backend }),

	// ── Kernel Runtime Hot-Update & Diagnostics ──────────────────────────────
	getRuntimeInfo: () => call<RuntimeInfo>("runtime_get_info"),
	checkRuntimeUpdate: () => call<RuntimeUpdateCheckResult>("runtime_check_update"),
	downloadAndApplyRuntime: (assetUrl: string) =>
		call<{ success: boolean; version?: string; error?: string }>("runtime_download_apply", { assetUrl }),
	installLocalRuntime: (zipPath: string) =>
		call<{ success: boolean; version?: string; error?: string }>("runtime_install_local", { zipPath }),
	selectRuntimeZipFile: () => call<string | null>("runtime_select_zip_file"),
	rollbackRuntime: () => call<{ success: boolean; error?: string }>("runtime_rollback"),
	onRuntimeUpdateProgress: (handler: (progress: RuntimeUpdateProgress) => void) => {
		const api = bridge();
		if (!api?.onRuntimeUpdateProgress) return () => undefined;
		return api.onRuntimeUpdateProgress(handler);
	},

	// ── Jev System 1 Decision Engine ──
	getJevStatus: () => call<JevStatus>("jev_status"),
	routePrompt: (prompt: string, hasWorkspace = true) =>
		call<JevRouteDecision>("jev_route", { prompt, has_workspace: hasWorkspace }),
	checkCommand: (command: string) => call<JevGateVerdict>("jev_check_command", { command }),
	processOutput: (output: string) => call<{ compressed: unknown; leak: unknown }>("jev_process_output", { output }),
	evaluateTask: (goal: string, command: string, output: string, successes = 1) =>
		call<{ should_stop: boolean; confidence: number; rationale: string }>("jev_evaluate_task", {
			goal,
			command,
			output,
			successes,
		}),
	jev: {
		getStatus: () => call<JevStatus>("jev_status"),
		routePrompt: (prompt: string, hasWorkspace = true) =>
			call<JevRouteDecision>("jev_route", { prompt, has_workspace: hasWorkspace }),
		checkCommand: (command: string) => call<JevGateVerdict>("jev_check_command", { command }),
		processOutput: (output: string) => call<{ compressed: unknown; leak: unknown }>("jev_process_output", { output }),
		evaluateTask: (goal: string, command: string, output: string, successes = 1) =>
			call<{ should_stop: boolean; confidence: number; rationale: string }>("jev_evaluate_task", {
				goal,
				command,
				output,
				successes,
			}),
		triggerDreaming: () => call<JevDreamerResult>("jev_trigger_dreaming"),
		getDreamerStatus: () => call<JevDreamerStatus>("jev_dreamer_status"),
		clearBlocks: () => call<{ cleared: boolean }>("jev_clear_blocks"),
	},
};

export interface JevBlockRecord {
	timestamp: number;
	command: string;
	action: string;
	reason: string;
	risk: number;
}

export interface JevDreamRecord {
	timestamp: number;
	sessionsEvaluated: number;
	totalNodes: number;
	optimalBeta: number;
	paretoReward: number;
	decisionRounds: number;
	parallelismEfficiency: number;
	discoveryQuality?: number;
	totalChurn?: number;
	counterfactualSpeedup?: number;
	contextualBetas?: Record<string, number>;
}

export interface JevTelemetry {
	blockedCommands: number;
	userConfirmedCommands: number;
	autoPatchedCommands: number;
	secretsRedacted: number;
	estimatedTokensSaved: number;
	loopBreaks: number;
	recentBlocks: JevBlockRecord[];
	recentDreams: JevDreamRecord[];
}

export interface JevDreamerResult {
	status: "success" | "skipped";
	sessions_evaluated: number;
	cache_hits?: number;
	cache_misses?: number;
	total_nodes_replayed: number;
	optimal_beta: number;
	contextual_betas?: Record<string, number>;
	latest_metrics?: {
		discovery_quality: number;
		total_probes: number;
		decision_rounds: number;
		parallelism_efficiency: number;
		pareto_reward: number;
		counterfactual_speedup?: number;
		total_churn?: number;
	};
}

export interface JevDreamerStatus {
	enabled: boolean;
	optimal_beta: number;
	loop_breaker_threshold?: number;
	contextual_betas?: Record<string, number>;
	last_metrics?: {
		discovery_quality: number;
		total_probes: number;
		decision_rounds: number;
		parallelism_efficiency: number;
		pareto_reward: number;
		counterfactual_speedup?: number;
		total_churn?: number;
	};
}

export interface JevStatus {
	status: "Ready" | "WarmingUp" | "Degraded";
	engine: string;
	ready: boolean;
	telemetry?: JevTelemetry;
}

export interface JevRouteDecision {
	mode: "chat" | "code";
	recommended_tier: "fast" | "thinking" | "max";
	confidence: number;
	requires_workspace: boolean;
	reason: string;
}

export interface JevGateVerdict {
	action: "allow" | "warn" | "require_confirmation" | "deny" | "modify_command";
	reasons?: string[];
	reason?: string;
	prompt?: string;
	risk_score?: number;
	safe_command?: string;
}

export interface RuntimeInfo {
	currentVersion: string;
	piVersion?: string;
	buildTime?: string;
	gitCommit?: string;
	isHotUpdated: boolean;
	runtimePath: string;
	builtInVersion?: string;
	builtInPath: string;
}

export interface RuntimeUpdateCheckResult {
	hasUpdate: boolean;
	currentVersion: string;
	latestVersion?: string;
	releaseNotes?: string;
	publishedAt?: string;
	assetName?: string;
	assetUrl?: string;
	assetSize?: number;
}

export interface RuntimeUpdateProgress {
	stage: "downloading" | "extracting" | "verifying" | "restarting" | "completed" | "error";
	percent: number;
	message?: string;
}
