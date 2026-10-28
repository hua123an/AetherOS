import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "./api";
import { useGitStatus } from "./lib/use-git-status";
import { desktopCapabilities } from "./lib/platform";
import { ArrowLeft, Bell, RefreshCw, X } from "./components/icons.tsx";
import {
	type AppMode,
	CapabilitiesSurface,
	ConversationUiDialog,
	CreateTaskDialog,
	DaemonSurface,
	DeleteConversationDialog,
	DeleteProjectDialog,
	type DeleteProjectTarget,
	EditProfileDialog,
	AuthAccountDialog,
	IntelligenceSurface,
	MemorySurface,
	ProviderAuthDialog,
	QuickSaveMemoryDialog,
	ReferenceWorkspacePreview,
	RenameConversationDialog,
	ShortcutsDialog,
	FilePreviewDialog,
	TasksSurface,
	GitSurface,
	GoalsSurface,
	ProjectsSurface,
	ActivitySurface,
	AgentSurface,
	NowSurface,
} from "./components/surfaces";
import { FilePreviewContext, type FilePreviewRequest } from "./lib/file-links";
import {
	type CapabilityTab,
	type DocumentAttachment,
	type ExtensionNotice,
	emptySnapshot,
	type OptimisticUserMessage,
	type PendingConversationUiRequest,
	type TaskFilter,
	type View,
} from "./lib/app-types";
import {
	blockingConversationUiRequest,
	contentText,
	conversationContentMatches,
	detectRepetitionLoop,
	instanceTitle,
	isConversationMessage,
	isRecord,
	mergeConversationMessage,
	messageReasoning,
	modelSupportsReasoning,
	normalizeConversationModels,
	getHighestThinkingLevel,
} from "./lib/helpers";
import { reduceTurnProgress, submittedTurnProgress, type TurnProgress } from "./lib/turn-progress";
import { hashForView, initialView, isView, normalizeView, VIEW_STORAGE_KEY, viewFromHash } from "./lib/view-route";
import { draftStore } from "./lib/draft-store";
import { messageWithDocuments } from "./lib/attachment-prompt";
import { parseFollowUpReply } from "./lib/follow-up-queue";
import { isSuccessfulActionResult } from "./lib/frontend-fixes";
import { exportAndDownloadConversation } from "./lib/export-markdown";
import { supportsMainNavigation } from "./components/surfaces/workspace/panel-controls";
import { useGlobalKeybindings } from "./lib/keybindings";
import { initTheme, toggleThemeMode } from "./lib/theme-manager";
import { supabase } from "./lib/supabase-client";

const SELECTED_INSTANCE_KEY = "openpi-selected-instance";
const SNAPSHOT_CACHE_KEY = "openpi-snapshot-cache";
const CONVERSATION_CACHE_PREFIX = "openpi-conv-cache:";

import type {
	AgentInstance,
	AgentMode,
	ConversationCapabilities,
	ConversationModelOption,
	ConversationSnapshot,
	ConversationState,
	ConversationStats,
	ConversationUiResponse,
	CreateTaskInput,
	DesktopSnapshot,
	ImageContent,
	RunningTool,
	TaskRun,
	ThinkingLevel,
	TodoState,
	VisionFallbackConfig,
	WorkspaceSummary,
} from "./types";

export function App() {
	const [setup, setSetup] = useState<{
		checked: boolean;
		enabled: boolean;
		workspace?: string;
	}>({ checked: false, enabled: true });
	const [snapshot, setSnapshot] = useState<DesktopSnapshot>(() => {
		if (typeof window === "undefined") return emptySnapshot;
		try {
			const raw = window.localStorage.getItem(SNAPSHOT_CACHE_KEY);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && Array.isArray(parsed.instances)) return parsed;
			}
		} catch {}
		return emptySnapshot;
	});
	const [conversation, setConversation] = useState<ConversationSnapshot | undefined>(() => {
		if (typeof window === "undefined") return undefined;
		const id = window.localStorage.getItem(SELECTED_INSTANCE_KEY);
		if (!id) return undefined;
		try {
			const raw = window.sessionStorage.getItem(`${CONVERSATION_CACHE_PREFIX}${id}`);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed?.instance?.id === id) return parsed;
			}
		} catch {}
		return undefined;
	});
	const [conversationStats, setConversationStats] = useState<ConversationStats>();
	const [todoState, setTodoState] = useState<TodoState>();
	const [providerBalance, setProviderBalance] = useState<{ currency: string; totalBalance: number } | null>();
	const [conversationModels, setConversationModels] = useState<ConversationModelOption[]>([]);
	const [capabilities, setCapabilities] = useState<ConversationCapabilities>();
	const [loadingCapabilities, setLoadingCapabilities] = useState(false);
	const [loadingConversationModels, setLoadingConversationModels] = useState(false);
	const [optimisticMessage, setOptimisticMessage] = useState<OptimisticUserMessage>();
	const [streamConnectedInstanceId, setStreamConnectedInstanceId] = useState<string>();
	const [conversationTitles, setConversationTitles] = useState<Record<string, string>>({});
	const [pendingConversationUiRequests, setPendingConversationUiRequests] = useState<PendingConversationUiRequest[]>(
		[],
	);
	const [respondingConversationUiRequestId, setRespondingConversationUiRequestId] = useState<string>();
	const [extensionNotice, setExtensionNotice] = useState<ExtensionNotice>();
	useEffect(() => {
		if (!extensionNotice) return;
		const timer = setTimeout(() => {
			setExtensionNotice(undefined);
		}, 8000);
		return () => clearTimeout(timer);
	}, [extensionNotice]);
	/** info notify (e.g. TPS) shown under the latest assistant reply, not the top bar */
	const [turnMeta, setTurnMeta] = useState<{ instanceId: string; message: string }>();
	const [composerDraftRequest, setComposerDraftRequest] = useState<{ id: string; text: string; images?: string[] }>();
	const [selectedInstanceId, setSelectedInstanceId] = useState<string | undefined>(() => {
		if (typeof window === "undefined") return undefined;
		return window.localStorage.getItem(SELECTED_INSTANCE_KEY) || undefined;
	});
	const [selectedTaskId, setSelectedTaskId] = useState<string>();
	const [selectedRunId, setSelectedRunId] = useState<string>();
	const [view, setView] = useState<View>(() => {
		if (typeof window === "undefined") return "chat";
		return initialView(window.location.hash, window.localStorage.getItem(VIEW_STORAGE_KEY));
	});
	const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
	const [taskQuery, setTaskQuery] = useState("");
	const [chatQuery, setChatQuery] = useState("");
	const [loading, setLoading] = useState<boolean>(() => {
		if (typeof window === "undefined") return true;
		return !window.localStorage.getItem(SNAPSHOT_CACHE_KEY);
	});
	const [initialLoadComplete, setInitialLoadComplete] = useState<boolean>(() => {
		if (typeof window === "undefined") return false;
		return Boolean(window.localStorage.getItem(SNAPSHOT_CACHE_KEY));
	});
	const [startupReady, setStartupReady] = useState(true);
	const [busy, setBusy] = useState<string>();
	const [error, setError] = useState<string>();
	// Track which instances are actively processing (agent_start → agent_settled)
	const [streamingInstances, setStreamingInstances] = useState<Set<string>>(new Set());
	/**
	 * Follow-ups the daemon answered with `status: "queued"` (D4b), keyed by
	 * instance: the message is parked behind the running turn. It exists because
	 * a parked message used to be indistinguishable from a sent one. The daemon
	 * owns the actual queue — this map is only that acknowledgement, and it is
	 * cleared as soon as the parked turn starts (agent_start), the queue is
	 * dropped/failed, or the run ends.
	 */
	const [queuedFollowUps, setQueuedFollowUps] = useState<Record<string, { position?: number }>>({});
	const [turnProgress, setTurnProgress] = useState<TurnProgress>();
	const [showCreateTask, setShowCreateTask] = useState(false);
	const [taskPrefill, setTaskPrefill] = useState<{ title?: string; prompt?: string }>({});
	const [renamingConversation, setRenamingConversation] = useState<AgentInstance>();
	const [deletingConversation, setDeletingConversation] = useState<AgentInstance>();
	const [removingProject, setRemovingProject] = useState<DeleteProjectTarget>();
	const [quickSaveMemoryText, setQuickSaveMemoryText] = useState<string | null>(null);
	const [sidebarOpen, setSidebarOpen] = useState(true);
	const [contextOpen, setContextOpen] = useState(false);
	const [log, setLog] = useState<string>();
	const logRequestId = useRef(0);
	const [workspaceMemory, setWorkspaceMemory] = useState<string[]>([]);
	const [workspaceSummary, setWorkspaceSummary] = useState<WorkspaceSummary>();
	const [runningTools, setRunningTools] = useState<RunningTool[]>([]);
	const [toolDurations, setToolDurations] = useState<Record<string, number>>({});
	const [visionFallback, setVisionFallback] = useState<VisionFallbackConfig>();
	const [workspaceIntelligenceRuns, setWorkspaceIntelligenceRuns] = useState<string[]>([]);
	const [intelligenceDetail, setIntelligenceDetail] = useState<string>("");
	const [selectedIntelligenceRunId, setSelectedIntelligenceRunId] = useState<string>();
	const [conversationCommands, setConversationCommands] = useState<string[]>([]);
	const [memoryDraft, setMemoryDraft] = useState({ type: "project", key: "", value: "", body: "" });
	const [memoryScope, setMemoryScope] = useState<"project" | "global">("project");
	const [memoryMeta, setMemoryMeta] = useState<{
		lastMaintainAt?: string;
		sessionCountSinceMaintain?: number;
		lastLlmExtractAt?: string;
		lastIdleOrganizeAt?: string;
		projectCount?: number;
		globalCount?: number;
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
	}>({});
	const [includeStopped, setIncludeStopped] = useState(true);
	const [userProfile, setUserProfile] = useState<{ nickname?: string; avatarEmoji?: string; avatarUrl?: string; updatedAt?: string }>({});
	const [editingProfile, setEditingProfile] = useState(false);
	const [accountDialogOpen, setAccountDialogOpen] = useState(false);
	const [showShortcutsDialog, setShowShortcutsDialog] = useState(false);
	const [previewFileRequest, setPreviewFileRequest] = useState<FilePreviewRequest | null>(null);

	const filePreviewContextValue = useMemo(() => ({
		openFilePreview: (request: FilePreviewRequest | string, line?: number) => {
			if (typeof request === "string") {
				setPreviewFileRequest({ path: request, lineStart: line });
			} else {
				setPreviewFileRequest(request);
			}
		},
	}), []);
	const [authDialog, setAuthDialog] = useState<{
		provider: string;
		url?: string;
		userCode?: string;
		status: "pending" | "completed" | "failed";
		message?: string;
	}>();
	// Stable first-seen order: once an instance gets an index it never changes
	const [conversationOrder, setConversationOrder] = useState<Record<string, number>>({});
	const [appMode, setAppMode] = useState<AppMode>(() => {
		if (typeof window === "undefined") return "chat";
		const stored = window.localStorage.getItem("openpi-app-mode");
		return stored === "code" || stored === "personal" ? stored : "chat";
	});
	const [preferredMode, setPreferredMode] = useState<AgentMode>(() => {
		if (typeof window === "undefined") return "work";
		const stored = window.localStorage.getItem("openpi-agent-mode");
		return stored === "code" || stored === "personal" ? stored : "work";
	});
	const [codeWorkspace, setCodeWorkspace] = useState<string | undefined>(() => {
		if (typeof window === "undefined") return undefined;
		return window.localStorage.getItem("openpi-code-workspace") || undefined;
	});
	const selectedInstanceIdRef = useRef(selectedInstanceId);
	const runningToolsInstanceIdRef = useRef<string | undefined>(undefined);
		const conversationCacheRef = useRef<Record<string, ConversationSnapshot>>({});
		const routeInitializedRef = useRef(false);
		const settingsReturnViewRef = useRef<View>("today");
		const openSettings = useCallback(() => {
			if (view !== "capabilities") settingsReturnViewRef.current = view;
			setView("capabilities");
		}, [view]);
		const closeSettings = useCallback(() => {
			setView(settingsReturnViewRef.current);
		}, []);
		const refreshCurrentViewRef = useRef<() => Promise<void>>(async () => undefined);
	const turnStartTimesRef = useRef<Record<string, number>>({});
	const lastStreamActivityRef = useRef<Record<string, number>>({});
	// Liveness is proven, never assumed. This records the last moment the daemon
	// actually answered a request; a frozen or killed daemon leaves the in-memory
	// `runningTools`/`isStreaming` flags stuck, so those flags must never be the
	// only thing gating recovery.
	const lastDaemonContactRef = useRef<number>(Date.now());
	/** Live token stream per instance, so text renders as it arrives instead of in
	 *  poll-sized chunks (the poll only runs every few seconds while streaming). */
	const liveStreamRef = useRef<Record<string, { text: string }>>({});
	const clearRunningTools = useCallback((instanceId?: string): void => {
		if (
			instanceId !== undefined &&
			runningToolsInstanceIdRef.current &&
			runningToolsInstanceIdRef.current !== instanceId
		) {
			return;
		}
		runningToolsInstanceIdRef.current = undefined;
		setRunningTools([]);
	}, []);

	const activeConversationUiRequest = pendingConversationUiRequests[0];
	const isStreaming = Boolean(
		conversation?.state?.isStreaming ||
		optimisticMessage ||
		(selectedInstanceId && streamingInstances.has(selectedInstanceId)),
	);
	const isWorking = Boolean(isStreaming || busy === "send-message" || runningTools.length > 0);

	const persistCacheTimerRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (conversation) {
			conversationCacheRef.current[conversation.instance.id] = conversation;
			if (persistCacheTimerRef.current !== undefined) {
				window.clearTimeout(persistCacheTimerRef.current);
			}
			const currentConv = conversation;
			persistCacheTimerRef.current = window.setTimeout(() => {
				try {
					window.sessionStorage.setItem(
						`${CONVERSATION_CACHE_PREFIX}${currentConv.instance.id}`,
						JSON.stringify(currentConv),
					);
				} catch {}
			}, 1000);
		}
		return () => {
			if (persistCacheTimerRef.current !== undefined) {
				window.clearTimeout(persistCacheTimerRef.current);
			}
		};
	}, [conversation]);

	const refresh = useCallback(
		async (showLoading = false) => {
			if (showLoading) setLoading(true);
			try {
				const next = await desktopApi.getSnapshot({ includeStopped });
				setSnapshot(next);
				lastDaemonContactRef.current = Date.now();
				if (next.instances) {
					setConversationTitles((current) => {
						let changed = false;
						const updated = { ...current };
						for (const inst of next.instances) {
							if (inst.label && inst.label !== "新对话" && updated[inst.id] !== inst.label) {
								updated[inst.id] = inst.label;
								changed = true;
							}
						}
						return changed ? updated : current;
					});
				}
				try {
					window.localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(next));
				} catch {}
				setSelectedInstanceId((current) => {
					// Keep pinned selection if still present (including just-created online)
					if (current && next.instances.some((instance) => instance.id === current)) return current;
					// Prefer online; never auto-select stopped/error ghosts
					const online =
						next.instances.find((instance) => instance.status === "online") ??
						next.instances.find((instance) => instance.status === "starting");
					return online?.id;
				});
				setSelectedTaskId((current) => {
					if (current && next.tasks.some((task) => task.id === current)) return current;
					return next.tasks[0]?.id;
				});
				setError(undefined);
			} catch (caught) {
				setError(caught instanceof Error ? caught.message : String(caught));
			} finally {
				if (showLoading) {
					setLoading(false);
					setInitialLoadComplete(true);
				}
			}
		},
		[includeStopped],
	);

	useEffect(() => {
		// Check for OAuth callback from URL hash
		void supabase.handleOAuthCallbackFromHash().then((res) => {
			if (res?.user) {
				const meta = res.user.user_metadata;
				const nextNick =
					meta?.nickname ||
					meta?.user_name ||
					meta?.full_name ||
					meta?.name ||
					res.user.email?.split("@")[0] ||
					"用户";
				const nextAvatarUrl = meta?.avatar_url || meta?.picture || meta?.avatar || undefined;
				const nextAvatar = meta?.avatar_emoji || (nextAvatarUrl ? "" : "🐙");
				void saveUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
				setUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
			}
		});

		const processOAuthHash = (rawHash: string) => {
			if (!rawHash) return;
			void supabase.handleOAuthCallbackFromHash(rawHash).then((res) => {
				if (res?.user) {
					const meta = res.user.user_metadata;
					const nextNick =
						meta?.nickname ||
						meta?.user_name ||
						meta?.full_name ||
						meta?.name ||
						res.user.email?.split("@")[0] ||
						"用户";
					const nextAvatarUrl = meta?.avatar_url || meta?.picture || meta?.avatar || undefined;
					const nextAvatar = meta?.avatar_emoji || (nextAvatarUrl ? "" : (meta?.avatar_url?.includes("google") ? "🌐" : "🐙"));
					void saveUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
					setUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
				}
			});
		};

		// 1. Listen for native OAuth callback from local listener on http://127.0.0.1:5179
		const unlistenOAuth = desktopApi.onOAuthCallback?.((payload) => {
			if (payload?.hash) processOAuthHash(payload.hash);
		});

		// 2. Global bridge handler callable directly via Rust webview eval
		(window as any).__handleOAuthCallback = (hash: string) => {
			processOAuthHash(hash);
		};

		const handleDomOAuth = (e: any) => {
			if (e.detail?.hash) processOAuthHash(e.detail.hash);
		};
		window.addEventListener("openpi:oauth-callback", handleDomOAuth);

		let disposed = false;
		if (desktopApi.isNative) {
			void desktopApi
				.getUserProfile()
				.then((profile) => {
					if (!disposed) setUserProfile(profile ?? {});
				})
				.catch(() => {});
		}
		return () => {
			disposed = true;
			if (typeof unlistenOAuth === "function") unlistenOAuth();
			delete (window as any).__handleOAuthCallback;
			window.removeEventListener("openpi:oauth-callback", handleDomOAuth);
		};
	}, []);

	async function saveUserProfile(profile: { nickname?: string; avatarEmoji?: string; avatarUrl?: string }): Promise<void> {
		setBusy("save-profile");
		setError(undefined);
		try {
			const next = await desktopApi.saveUserProfile(profile);
			setUserProfile(next ?? {});
			setEditingProfile(false);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	useEffect(() => {
		window.localStorage.setItem("openpi-app-mode", appMode);
		// Sync preferredMode with appMode for new conversation creation
		setPreferredMode(appMode === "code" ? "code" : appMode === "personal" ? "personal" : "work");
	}, [appMode]);

	useEffect(() => {
		window.localStorage.setItem("openpi-agent-mode", preferredMode);
	}, [preferredMode]);

	useEffect(() => {
		if (codeWorkspace) window.localStorage.setItem("openpi-code-workspace", codeWorkspace);
		else window.localStorage.removeItem("openpi-code-workspace");
	}, [codeWorkspace]);

	// Persist the selected conversation so a reload (Cmd/Ctrl+R) keeps focus
	// on the project you were working on instead of falling back to the
	// first online instance.
	useEffect(() => {
		if (selectedInstanceId) {
			window.localStorage.setItem(SELECTED_INSTANCE_KEY, selectedInstanceId);
			desktopApi.emitSelectConversation(selectedInstanceId);
		} else {
			window.localStorage.removeItem(SELECTED_INSTANCE_KEY);
		}
	}, [selectedInstanceId]);

	useEffect(() => {
		window.localStorage.setItem(VIEW_STORAGE_KEY, view);
		const nextHash = hashForView(view);
		if (window.location.hash !== nextHash) {
			if (routeInitializedRef.current) window.history.pushState(null, "", nextHash);
			else window.history.replaceState(null, "", nextHash);
		}
		routeInitializedRef.current = true;
	}, [view]);

	useEffect(() => {
		const syncViewFromRoute = () => {
			const nextView = viewFromHash(window.location.hash) ?? "today";
			const normalizedHash = hashForView(nextView);
			if (window.location.hash !== normalizedHash) {
				window.history.replaceState(null, "", normalizedHash);
			}
			setView(nextView);
		};
		window.addEventListener("hashchange", syncViewFromRoute);
		window.addEventListener("popstate", syncViewFromRoute);
		return () => {
			window.removeEventListener("hashchange", syncViewFromRoute);
			window.removeEventListener("popstate", syncViewFromRoute);
		};
	}, []);

	useEffect(() => {
		let disposed = false;
		void desktopApi
			.setupStatus()
			.then((status) => {
				if (disposed) return;
				setSetup({ checked: true, enabled: status.enabled, workspace: status.workspace });
			})
			.catch((_caught: unknown) => {
				if (disposed) return;
				setSetup({ checked: true, enabled: false });
				setInitialLoadComplete(true);
			});
		return () => {
			disposed = true;
		};
	}, []);

	useEffect(() => {
		void refresh(!initialLoadComplete);
		// Reconcile quickly while the daemon is starting, then back off.
		const intervalMs =
			snapshot.daemonRunning && snapshot.health?.sessionsIndexed ? (isStreaming ? 5_000 : 15_000) : 750;
		const timer = window.setInterval(() => void refresh(), intervalMs);
		return () => window.clearInterval(timer);
	}, [refresh, isStreaming, snapshot.daemonRunning, snapshot.health?.sessionsIndexed]);

	// Open external links in the system browser. The webview does not handle
	// target="_blank" on its own, so an <a> in a rendered message either did nothing
	// or opened a bare in-app window. Anchors are intercepted here once for every
	// surface, instead of every renderer wiring it up separately.
	useEffect(() => {
		const handleClick = (event: MouseEvent) => {
			if (event.defaultPrevented || event.button !== 0) return;
			const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
			if (!anchor) return;
			const href = anchor.getAttribute("href") || "";
			if (!/^(https?:|mailto:)/i.test(href)) return;
			event.preventDefault();
			void desktopApi.openExternal(href).catch((caught: unknown) => {
				console.warn("Failed to open external link:", caught);
			});
		};
		document.addEventListener("click", handleClick);
		return () => document.removeEventListener("click", handleClick);
	}, []);

	useEffect(() => {
		let disposed = false;
		const loadInitialData = async (): Promise<void> => {
			try {
				const [profile, fallback] = await Promise.all([
					desktopApi.getUserProfile(),
					desktopApi.getVisionFallback(),
				]);
				if (disposed) return;
				setUserProfile(profile ?? {});
				setVisionFallback(fallback);
			} catch {}
		};

		void loadInitialData();
		return () => {
			disposed = true;
		};
	}, []);

	// Conversation stats + provider balance for the status bar.
	useEffect(() => {
		if (!selectedInstanceId) {
			setConversationStats(undefined);
			setProviderBalance(undefined);
			return;
		}
		let disposed = false;
		const poll = () =>
			desktopApi
				.getConversationStats(selectedInstanceId)
				.then((stats) => {
					if (!disposed) setConversationStats(stats);
				})
				.catch(() => {});
		poll();
		const intervalMs = isStreaming ? 3000 : 20000;
		const timer = window.setInterval(poll, intervalMs);
		return () => {
			disposed = true;
			window.clearInterval(timer);
		};
	}, [selectedInstanceId, isStreaming]);

	useEffect(() => {
		const provider = conversation?.state?.model?.provider;
		if (!provider) {
			setProviderBalance(undefined);
			return;
		}
		void desktopApi
			.getProviderBalance(provider)
			.then(setProviderBalance)
			.catch(() => setProviderBalance(undefined));
	}, [conversation?.state?.model?.provider]);

	// Task list panel: poll while a conversation is selected (todo changes come
	// from agent tool calls, which emit no dedicated desktop event).
	useEffect(() => {
		if (!selectedInstanceId || view !== "chat") {
			setTodoState(undefined);
			return;
		}
		let disposed = false;
		const poll = () =>
			void desktopApi
				.getSessionTodo(selectedInstanceId)
				.then((state) => {
					if (!disposed) setTodoState(state ?? undefined);
				})
				.catch(() => {});
		poll();
		const intervalMs = isStreaming ? 2000 : 15000;
		const timer = window.setInterval(poll, intervalMs);
		return () => {
			disposed = true;
			window.clearInterval(timer);
		};
	}, [selectedInstanceId, view, isStreaming]);

	useEffect(() => {
		if (!desktopApi.isNative) return;
		let disposed = false;
		const unlisten = desktopApi.onConversationEvent((payload) => {
			if (disposed || !isRecord(payload.event)) return;
			if (payload.instanceId === "task-scheduler") {
				void refresh();
				return;
			}
			if (payload.instanceId === "proactive") {
				// 主动服务事件（行动卡片 / 今日晨报）→ 广播给 Today 界面实时刷新
				window.dispatchEvent(new CustomEvent("openpi:proactive", { detail: payload.event }));
				return;
			}
			const currentId = selectedInstanceIdRef.current;
			const isMatch = currentId && (payload.instanceId === currentId || payload.instanceId.includes(currentId) || currentId.includes(payload.instanceId));
			if (!isMatch) return;
			const event = payload.event;
			const eventType = typeof event.type === "string" ? event.type : undefined;
			const assistantMessageEvent = isRecord(event.assistantMessageEvent)
				? {
						type:
							typeof event.assistantMessageEvent.type === "string"
								? event.assistantMessageEvent.type
								: undefined,
					}
				: undefined;

			// Consume the live token stream. Without this the assistant text only
			// advanced on the periodic poll, so it arrived in large chunks and the
			// reveal animation lurched trying to catch up every few seconds.
			const streamEvent = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
			const streamEventType = typeof streamEvent?.type === "string" ? streamEvent.type : undefined;
			if (eventType === "message_update" && streamEventType) {
				const streamInstanceId = payload.instanceId;
				const live = (liveStreamRef.current[streamInstanceId] ??= { text: "" });
				if (streamEventType === "text_start") {
					live.text = "";
				} else if (streamEventType === "text_delta") {
					const delta = typeof streamEvent?.delta === "string" ? streamEvent.delta : "";
					if (delta) live.text += delta;
					setConversation((current) => {
						if (current?.instance?.id !== streamInstanceId) return current;
						if (!live.text) return current;
						const messages = [...current.messages];
						const lastIndex = messages.length - 1;
						const last = messages[lastIndex];
						// Only extend a materialized assistant message; until the poll
						// creates one there is nothing to attach the deltas to.
						if (!last || last.role !== "assistant") return current;
						const pollText = contentText(last.content);
						// Adopt the poll's text when it is ahead, so later deltas keep building on it.
						if (pollText.length > live.text.length) live.text = pollText;
						if (live.text === pollText) return current;
						messages[lastIndex] = { ...last, content: [{ type: "text", text: live.text }] };
						return { ...current, state: { ...current.state, isStreaming: true }, messages };
					});
				}
			}

			setTurnProgress((current) =>
				reduceTurnProgress(current, {
					instanceId: payload.instanceId,
					type: eventType,
					assistantMessageEvent,
					toolName: event.toolName,
					step: typeof event.step === "number" ? event.step : undefined,
					maxSteps: typeof event.maxSteps === "number" ? event.maxSteps : undefined,
					model: typeof event.model === "string" ? event.model : undefined,
					error: event.error,
					reviewer: event.reviewer,
					status: event.status,
					attempt: event.attempt,
					toolCalls: event.toolCalls,
					budget: event.budget,
					level: event.level,
					message: event.message,
				}),
			);
			if (payload.instanceId) {
				if (
					eventType === "agent_settled" ||
					eventType === "turn_end" ||
					eventType === "stream_closed" ||
					eventType === "stream_error"
				) {
					delete lastStreamActivityRef.current[payload.instanceId];
				} else {
					// Any other event means the run is alive. The watchdog only recovers
					// after the stream has genuinely gone quiet.
					lastStreamActivityRef.current[payload.instanceId] = Date.now();
				}
			}
			if (eventType === "extension_ui_request") {
				if (payload.event.method === "auth" && typeof payload.event.provider === "string") {
					setAuthDialog({
						provider: payload.event.provider,
						url: typeof payload.event.url === "string" ? payload.event.url : undefined,
						userCode: typeof payload.event.userCode === "string" ? payload.event.userCode : undefined,
						status:
							payload.event.status === "completed" || payload.event.status === "failed"
								? payload.event.status
								: "pending",
						message:
							typeof payload.event.message === "string"
								? payload.event.message
								: typeof payload.event.instructions === "string"
									? payload.event.instructions
									: undefined,
					});
					return;
				}
				if (payload.event.method === "notify" && typeof payload.event.message === "string") {
					const type: ExtensionNotice["type"] =
						payload.event.notifyType === "warning" || payload.event.notifyType === "error"
							? payload.event.notifyType
							: "info";
					// Stats / info go under the assistant message; only warn/error stay as top banners
					if (type === "info") {
						setTurnMeta({ instanceId: payload.instanceId, message: payload.event.message });
						return;
					}
					setExtensionNotice({
						id: typeof payload.event.id === "string" ? payload.event.id : crypto.randomUUID(),
						message: payload.event.message,
						type,
					});
					return;
				}
				if (payload.event.method === "set_editor_text" && typeof payload.event.text === "string") {
					setComposerDraftRequest({
						id: typeof payload.event.id === "string" ? payload.event.id : crypto.randomUUID(),
						text: payload.event.text,
					});
					return;
				}
				const request = blockingConversationUiRequest(payload.event);
				if (request) {
					setPendingConversationUiRequests((current) =>
						current.some((pending) => pending.request.id === request.id)
							? current
							: [...current, { instanceId: payload.instanceId, request }],
					);
				}
				return;
			}
			if (eventType === "rpc_ready") {
				setStreamConnectedInstanceId(payload.instanceId);
				return;
			}
			if (eventType === "stream_closed" || eventType === "stream_error") {
				const isBroadcast = payload.instanceId === "*";
				if (isBroadcast) {
					setStreamConnectedInstanceId(undefined);
					clearRunningTools();
					setStreamingInstances(new Set());
					setPendingConversationUiRequests([]);
					setTurnProgress(undefined);
					setConversation((current) => {
						if (!current) return current;
						return {
							...current,
							state: { ...current.state, isStreaming: false },
							messages: current.messages.map((m) => {
								if (!m.toolCalls?.some((tc) => tc.status === "running")) return m;
								return {
									...m,
									toolCalls: m.toolCalls.map((tc) =>
										tc.status === "running" ? { ...tc, status: "error", result: "Daemon disconnected — run interrupted." } : tc
									),
								};
							}),
						};
					});
					return;
				}
				setStreamConnectedInstanceId((current) => (current === payload.instanceId ? undefined : current));
				clearRunningTools(payload.instanceId);
				setStreamingInstances((prev) => {
					const next = new Set(prev);
					next.delete(payload.instanceId);
					return next;
				});
				setPendingConversationUiRequests((current) =>
					current.filter((pending) => pending.instanceId !== payload.instanceId),
				);
				setConversation((current) => {
					if (current?.instance?.id !== payload.instanceId) return current;
					return {
						...current,
						state: { ...current.state, isStreaming: false },
						messages: current.messages.map((m) => {
							if (!m.toolCalls?.some((tc) => tc.status === "running")) return m;
							return {
								...m,
								toolCalls: m.toolCalls.map((tc) =>
									tc.status === "running" ? { ...tc, status: "error", result: "Stream closed abruptly before tool finished." } : tc
								),
							};
						}),
					};
				});
				if (eventType === "stream_error" && typeof payload.event.error === "string") {
					setError(payload.event.error);
				}
				return;
			}
			if (eventType === "model_fallback_triggered") {
				setError(undefined);
				void desktopApi.getConversation(payload.instanceId).then((next) => {
					if (selectedInstanceIdRef.current === payload.instanceId) setConversation(next);
				});
				return;
			}
			// 对话内 @ 调度：每个被 @ 的 agent 的回答已经写进本对话的会话日志，
			// 收到事件后重新拉取即可按原顺序显示（用户消息 → 各 agent 回答）。
			if (eventType === "dispatch_member_done" || eventType === "dispatch_done") {
				void desktopApi.getConversation(payload.instanceId).then((next) => {
					if (selectedInstanceIdRef.current === payload.instanceId) setConversation(next);
				});
				return;
			}
			if (eventType === "rpc_ready") {
				setStreamConnectedInstanceId(payload.instanceId);
				return;
			}
			if (eventType === "agent_start") {
				turnStartTimesRef.current[payload.instanceId] = Date.now();
				liveStreamRef.current[payload.instanceId] = { text: "" };
				clearRunningTools();
				// A new turn started, so nothing is parked any more: the queued
				// follow-up either just became this turn, or a different turn won
				// the slot. Either way "排队中 #N" would now be a lie.
				clearQueuedFollowUp(payload.instanceId);
				setStreamConnectedInstanceId(payload.instanceId);
				setStreamingInstances((prev) => new Set(prev).add(payload.instanceId));
				setConversation((current) =>
					current?.instance?.id === payload.instanceId
						? { ...current, state: { ...current.state, isStreaming: true } }
						: current,
				);
				return;
			}
			if (eventType === "follow_up_dropped" || eventType === "follow_up_failed") {
				// The daemon already answered these with `status: "queued"`, so the
				// queue dying must be visible here too — otherwise the composer keeps
				// showing "排队中 #N" for a message that will never run (D4b).
				clearQueuedFollowUp(payload.instanceId);
				const dropped = typeof event.count === "number" ? event.count : 1;
				const detail = typeof event.error === "string" ? event.error : undefined;
				setError(
					eventType === "follow_up_dropped"
						? `已停止：${dropped} 条排队中的追问已丢弃，不会再发送。`
						: `排队中的追问没能开始：${detail ?? "daemon 没有给出原因"}`,
				);
				return;
			}
			const anyEvent = payload.event as Record<string, any> | undefined;
			if ((payload as any).type === "session_renamed" || anyEvent?.type === "session_renamed" || eventType === "session_renamed") {
				const sid = (payload as any).sessionId || payload.instanceId || anyEvent?.sessionId;
				const name = (payload as any).name || anyEvent?.name;
				if (sid && name) {
					setConversationTitles((current) => ({ ...current, [sid]: name }));
					setSnapshot((current) => ({
						...current,
						instances: current.instances.map((inst) =>
							inst.id === sid ? { ...inst, label: name } : inst,
						),
					}));
					setConversation((current) => {
						if (!current || current.instance.id !== sid) return current;
						return {
							...current,
							instance: { ...current.instance, label: name },
							state: { ...current.state, sessionName: name },
						};
					});
				}
				return;
			}
			if (eventType === "agent_settled" || eventType === "turn_end") {
				// The authoritative message arrives via the fetch below.
				delete liveStreamRef.current[payload.instanceId];
				clearRunningTools(payload.instanceId);
				setStreamingInstances((prev) => {
					const next = new Set(prev);
					next.delete(payload.instanceId);
					return next;
				});
				setOptimisticMessage((current) =>
					current?.instanceId === payload.instanceId || !current?.instanceId ? undefined : current,
				);
				setConversation((current) =>
					current?.instance?.id === payload.instanceId
						? { ...current, state: { ...current.state, isStreaming: false } }
						: current,
				);
				const startTime = turnStartTimesRef.current[payload.instanceId];
				delete turnStartTimesRef.current[payload.instanceId];
				const duration = startTime ? Date.now() - startTime : 0;
				const isUnfocused = typeof document !== "undefined" && (document.hidden || !document.hasFocus());
				if (desktopCapabilities.desktopNotifications && (duration >= 5000 || isUnfocused)) {
					void desktopApi.notifyTaskCompleted?.({
						message: "任务执行完成",
						durationMs: duration,
					});
				}
				void desktopApi
					.getConversation(payload.instanceId)
					.then((next) => {
						if (!disposed && selectedInstanceIdRef.current === payload.instanceId) setConversation(next);
					})
					.catch((caught: unknown) => {
						if (!disposed) setError(caught instanceof Error ? caught.message : String(caught));
					});
				void desktopApi.getConversationStats(payload.instanceId).then((stats) => {
					if (!disposed && selectedInstanceIdRef.current === payload.instanceId) setConversationStats(stats);
				});
				void refresh(false);
				return;
			}
			if (eventType === "tool_execution_start" || eventType === "tool_execution_update") {
				const toolCallId = typeof payload.event.toolCallId === "string" ? payload.event.toolCallId : undefined;
				const toolName = typeof payload.event.toolName === "string" ? payload.event.toolName : undefined;
				if (!toolCallId || !toolName || selectedInstanceIdRef.current !== payload.instanceId) return;
				runningToolsInstanceIdRef.current = payload.instanceId;
				const now = Date.now();
				setRunningTools((current) => {
					const existingTool = current.find((tool) => tool.toolCallId === toolCallId);
					const next: RunningTool = {
						toolCallId,
						toolName,
						status: eventType === "tool_execution_update" ? "updating" : "running",
						args: (payload.event as { args?: unknown }).args,
						partialResult: (payload.event as { partialResult?: unknown }).partialResult,
						startedAt: existingTool?.startedAt ?? now,
						updatedAt: now,
					};
					const existing = current.findIndex((tool) => tool.toolCallId === toolCallId);
					if (existing === -1) return [...current, next];
					return current.map((tool, index) => (index === existing ? next : tool));
				});
				return;
			}
			if (eventType === "tool_execution_end") {
				const toolCallId = typeof payload.event.toolCallId === "string" ? payload.event.toolCallId : undefined;
				if (toolCallId && selectedInstanceIdRef.current === payload.instanceId) {
					setRunningTools((current) => {
						const existing = current.find((tool) => tool.toolCallId === toolCallId);
						if (existing) {
							const duration = Math.max(1, Date.now() - existing.startedAt);
							setToolDurations((prev) => ({ ...prev, [toolCallId]: duration }));
						}
						return current.filter((tool) => tool.toolCallId !== toolCallId);
					});
				}
				return;
			}
			if (eventType === "message_update") {
				const amEvent = (payload.event as Record<string, any>).assistantMessageEvent;
				if (amEvent) {
					setConversation((current) => {
						if (!current || current.instance.id !== payload.instanceId) return current;
						const messages = [...current.messages];
						let last = messages[messages.length - 1];
						if (!last || last.role !== "assistant") {
							last = { role: "assistant", content: [] };
							messages.push(last);
						} else {
							last = { ...last };
							messages[messages.length - 1] = last;
						}
						const content = Array.isArray(last.content) ? [...last.content] : [];
						const idx = typeof amEvent.contentIndex === "number" ? amEvent.contentIndex : 0;
						while (content.length <= idx) {
							content.push(
								amEvent.type === "thinking_delta" || amEvent.type === "thinking_start" || amEvent.type === "reasoning_delta" || amEvent.type === "reasoning_start"
									? { type: "thinking", thinking: "" }
									: amEvent.type === "toolcall_start" || amEvent.type === "toolcall_delta" || amEvent.type === "toolcall_end"
									? { type: "toolCall", id: amEvent.id ?? "", name: amEvent.toolName ?? "", arguments: {} }
									: { type: "text", text: "" },
							);
						}
						const block = { ...(content[idx] as Record<string, any>) };
						if (amEvent.type === "text_delta" && typeof amEvent.delta === "string") {
							block.type = "text";
							block.text = (block.text || "") + amEvent.delta;
						} else if (
							(amEvent.type === "thinking_delta" || amEvent.type === "reasoning_delta") &&
							(typeof amEvent.delta === "string" || typeof amEvent.reasoning_delta === "string")
						) {
							block.type = "thinking";
							const chunk = typeof amEvent.delta === "string" ? amEvent.delta : amEvent.reasoning_delta;
							block.thinking = (block.thinking || "") + chunk;
						} else if (amEvent.type === "thinking_end" || amEvent.type === "reasoning_end") {
							block.type = "thinking";
							if (typeof amEvent.content === "string") {
								block.thinking = amEvent.content;
							}
						} else if (amEvent.type === "toolcall_start") {
							block.type = "toolCall";
							block.id = amEvent.id || block.id;
							block.name = amEvent.toolName || block.name;
							block.arguments = amEvent.arguments ?? block.arguments ?? {};
						} else if (amEvent.type === "toolcall_delta" && typeof amEvent.delta === "string") {
							block.type = "toolCall";
							block.rawDelta = (block.rawDelta || "") + amEvent.delta;
							try {
								block.arguments = JSON.parse(block.rawDelta);
							} catch {}
						} else if (amEvent.type === "toolcall_end" && amEvent.toolCall) {
							block.type = "toolCall";
							block.id = amEvent.toolCall.id || block.id;
							block.name = amEvent.toolCall.name || block.name;
							block.arguments = amEvent.toolCall.arguments ?? block.arguments ?? {};
						}
						content[idx] = block;
						last.content = content;

						// Circuit Breaker: detect repetitive degeneration loop (on both text output and thinking reasoning)
						const textToCheck = block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : "";
						if (textToCheck && textToCheck.length >= 80) {
							const loop = detectRepetitionLoop(textToCheck);
							if (loop.isLoop && loop.repeatedPattern && (loop.count ?? 0) >= 8) {
								void desktopApi.abortConversation(payload.instanceId, "circuit_breaker");
								const phase = block.type === "thinking" ? "思考推理过程" : "输出过程";
								setError(
									`⚠️ 检测到模型在${phase}陷入重复死循环（“${loop.repeatedPattern}” 连续重复出现），已自动为您熔断截停！已阻止不必要的 Token 消耗。建议切换至 medium 思考档位或换用更大参数模型。`,
								);
								setStreamingInstances((prev) => {
									const next = new Set(prev);
									next.delete(payload.instanceId);
									return next;
								});
								clearRunningTools(payload.instanceId);
								if (block.type === "text") {
									block.text = `${block.text}\n\n> ⚠️ *[OpenPI 智能熔断]* 检测到模型输出陷入自回归复读死循环，已自动终止生成，保护您的 Token 与上下文。`;
								} else if (block.type === "thinking") {
									block.thinking = `${block.thinking}\n\n> ⚠️ *[OpenPI 智能熔断]* 检测到模型在思考过程中陷入死循环，已自动熔断截停。`;
								}
								return {
									...current,
									state: { ...current.state, isStreaming: false },
									messages,
								};
							}
						}

						return {
							...current,
							state: { ...current.state, isStreaming: true, messageCount: messages.length },
							messages,
						};
					});
				}
				return;
			}
			if (
				(eventType !== "message_start" && eventType !== "message_end") ||
				!isConversationMessage(payload.event.message)
			) {
				return;
			}
			const incoming = payload.event.message;
			if (incoming.role === "user") {
				setOptimisticMessage((current) =>
					current &&
					(current.instanceId === undefined || current.instanceId === payload.instanceId) &&
					conversationContentMatches(current.message.content, incoming.content)
						? undefined
						: current,
				);
			}
			setConversation((current) => {
				if (!current || current.instance.id !== payload.instanceId) return current;
				const messages = mergeConversationMessage(current.messages, incoming);
				const isAsstEnd = eventType === "message_end" && incoming.role === "assistant";
				return {
					...current,
					state: {
						...current.state,
						isStreaming: isAsstEnd
							? false
							: eventType === "message_start"
								? true
								: Boolean(current.state?.isStreaming),
						messageCount: messages.length,
					},
					messages,
				};
			});
		});
		return () => {
			disposed = true;
			unlisten();
		};
	}, []);

	// Inactivity Watchdog. A quiet stream is NOT proof the run ended: a model can
	// think, or a tool can run, for far longer than any local timeout without
	// emitting an event. So ask the daemon (which owns the real run state) before
	// recovering — otherwise the UI declares "stopped" while the agent is working.
	useEffect(() => {
		const QUIET_MS = 30_000;
		// How long the daemon may go without answering ANY request before we treat
		// it as dead. This bounds the "still running" lie to tens of seconds instead
		// of hours, and it is cause-agnostic: freeze, crash, OOM, or kill all look
		// the same from here — no successful contact.
		const DAEMON_SILENCE_MS = 20_000;
		const interval = setInterval(() => {
			const activeId = selectedInstanceIdRef.current ?? selectedInstanceId;
			if (!activeId) return;

			const hasRunningTools = runningTools.length > 0;
			const isMarkedStreaming = streamingInstances.has(activeId) || Boolean(conversation?.state?.isStreaming);
			if (!isMarkedStreaming && !hasRunningTools) return;

			const now = Date.now();

			// Liveness first. Previously this returned early whenever a tool was
			// marked running or a message was being sent, so a wedged daemon could
			// keep the UI "executing" forever. Prove the daemon is alive instead of
			// trusting the in-memory flags.
			if (now - lastDaemonContactRef.current > DAEMON_SILENCE_MS) {
				delete lastStreamActivityRef.current[activeId];
				setStreamingInstances((prev) => {
					const remaining = new Set(prev);
					remaining.delete(activeId);
					return remaining;
				});
				clearRunningTools();
				setTurnProgress(undefined);
				setError("与 daemon 的连接已中断（进程可能已崩溃或卡死），本次运行已标记为中断。");
				setSnapshot((current) => ({ ...current, daemonRunning: false }));
				return;
			}

			// Otherwise ask the daemon (which owns the real run state): a quiet
			// stream is not proof the run ended — a model or a tool can stay silent
			// for a long time while still working.
			const lastActivity = lastStreamActivityRef.current[activeId];
			if (lastActivity && now - lastActivity <= QUIET_MS) return;

			// Re-arm first so overlapping ticks cannot pile up requests.
			lastStreamActivityRef.current[activeId] = now;
			void desktopApi
				.getConversation(activeId)
				.then((next) => {
					const isAliveAndStreaming = Boolean(next?.state?.isStreaming && next?.instance?.status !== "stopped");
					if (isAliveAndStreaming) return; // still running — leave the UI alone
					delete lastStreamActivityRef.current[activeId];
					setStreamingInstances((prev) => {
						const remaining = new Set(prev);
						remaining.delete(activeId);
						return remaining;
					});
					clearRunningTools();
					setTurnProgress(undefined);
					setConversation((curr) =>
						curr?.instance?.id === activeId ? { ...next, state: { ...next.state, isStreaming: false } } : curr,
					);
				})
				.catch(() => {});
		}, 1500);

		return () => clearInterval(interval);
	}, [streamingInstances, conversation, runningTools.length, busy, selectedInstanceId, clearRunningTools]);

	useEffect(() => {
		if (!activeConversationUiRequest) return;
		const { request } = activeConversationUiRequest;
		const timeout = "timeout" in request ? request.timeout : undefined;
		if (timeout === undefined) return;
		const timer = window.setTimeout(() => {
			setPendingConversationUiRequests((current) => current.filter((pending) => pending.request.id !== request.id));
		}, timeout);
		return () => window.clearTimeout(timer);
	}, [activeConversationUiRequest]);

	useEffect(() => {
		if (!desktopApi.isNative || !selectedInstanceId) return;
		let disposed = false;
		void desktopApi
			.watchConversation(selectedInstanceId)
			.then(() => {
				if (!disposed) {
					setStreamConnectedInstanceId(selectedInstanceId);
				}
			})
			.catch((caught: unknown) => {
				if (!disposed) {
					setStreamConnectedInstanceId((current) => (current === selectedInstanceId ? undefined : current));
					clearRunningTools(selectedInstanceId);
					setError(caught instanceof Error ? caught.message : String(caught));
				}
			});
		return () => {
			disposed = true;
			setStreamConnectedInstanceId((current) => (current === selectedInstanceId ? undefined : current));
			clearRunningTools(selectedInstanceId);
			void desktopApi.stopWatchingConversation(selectedInstanceId);
		};
	}, [selectedInstanceId]);

	useEffect(() => {
		if (!selectedInstanceId) {
			setConversation(undefined);
			return;
		}
		let disposed = false;
		let timer: number | undefined;
		const instanceId = selectedInstanceId;
		const cached =
			conversationCacheRef.current[instanceId] ??
			(() => {
				try {
					const raw = window.sessionStorage.getItem(`${CONVERSATION_CACHE_PREFIX}${instanceId}`);
					if (raw) {
						const parsed = JSON.parse(raw);
						if (parsed?.instance?.id === instanceId) return parsed;
					}
				} catch {}
				return undefined;
			})();
		if (cached) {
			conversationCacheRef.current[instanceId] = cached;
			setConversation(cached);
		}
		const poll = async () => {
			let delay = 4_000;
			try {
				const next = await desktopApi.getConversation(instanceId);
				conversationCacheRef.current[instanceId] = next;
				const pending = optimisticMessage?.instanceId === instanceId ? optimisticMessage : undefined;
				const messageAccepted = pending
					? next.messages
							.slice(pending.baselineMessageCount)
							.some(
								(message) =>
									message.role === "user" &&
									conversationContentMatches(message.content, pending.message.content),
							)
					: false;
				const streamConnected = streamConnectedInstanceId === instanceId;
				delay = (pending && !messageAccepted) || (next.state?.isStreaming && !streamConnected) ? 250 : 15_000;
				if (!disposed) {
					const isServerStopped = next.instance?.status === "stopped";
					const isActivelyStreaming = !isServerStopped && Boolean(
						streamingInstances.has(instanceId) ||
						Boolean(next.state?.isStreaming),
					);
					setConversation((current) => {
						if (!current || current.instance.id !== next.instance.id) {
							return isServerStopped ? { ...next, state: { ...next.state, isStreaming: false } } : next;
						}
						if (isActivelyStreaming) {
							if (current.messages.length > next.messages.length) {
								return {
									...next,
									state: { ...next.state, isStreaming: true },
									messages: [
										...next.messages,
										...current.messages.slice(next.messages.length),
									],
								};
							}
							const lastCurrent = current.messages[current.messages.length - 1];
							const lastNext = next.messages[next.messages.length - 1];
							if (lastCurrent?.role === "assistant" && lastNext?.role === "assistant") {
								const currentText = contentText(lastCurrent.content);
								const nextText = contentText(lastNext.content);
								const currentReasoning = messageReasoning(lastCurrent);
								const nextReasoning = messageReasoning(lastNext);
								if (currentText.length > nextText.length || currentReasoning.length > nextReasoning.length) {
									const merged = [...next.messages];
									merged[merged.length - 1] = lastCurrent;
									return {
										...next,
										state: { ...next.state, isStreaming: true },
										messages: merged,
									};
								}
							}
							return {
								...next,
								state: { ...next.state, isStreaming: true },
							};
						}
						const targetState = isServerStopped ? { ...next.state, isStreaming: false } : next.state;
						// If idle and messages count, last message timestamp/role, and state are identical:
						// return current to preserve object identity and completely prevent React re-rendering!
						if (
							current.messages.length === next.messages.length &&
							current.state?.sessionName === targetState?.sessionName &&
							current.state?.isStreaming === targetState?.isStreaming &&
							current.instance.status === next.instance.status
						) {
							const curLast = current.messages[current.messages.length - 1];
							const nextLast = next.messages[next.messages.length - 1];
							if (
								(!curLast && !nextLast) ||
								(curLast?.role === nextLast?.role && curLast?.timestamp === nextLast?.timestamp)
							) {
								return current;
							}
						}
						return { ...next, state: targetState };
					});
					if (isServerStopped || !isActivelyStreaming) {
						if (streamingInstances.has(instanceId)) {
							setStreamingInstances((prev) => {
								const nextSet = new Set(prev);
								nextSet.delete(instanceId);
								return nextSet;
							});
						}
						clearRunningTools(instanceId);
						setOptimisticMessage((current) =>
							current?.instanceId === instanceId || !current?.instanceId ? undefined : current,
						);
						next.messages = next.messages.map((m) => {
							if (!m.toolCalls?.some((tc) => tc.status === "running")) return m;
							return {
								...m,
								toolCalls: m.toolCalls.map((tc) =>
									tc.status === "running" ? { ...tc, status: "error", result: "Stream closed abruptly before tool finished." } : tc
								),
							};
						});
					}
					if (messageAccepted) {
						setOptimisticMessage((current) => (current === pending ? undefined : current));
					}
					const sessionName = next.state?.sessionName;
					if (sessionName) {
						setConversationTitles((current) => ({ ...current, [next.instance.id]: sessionName }));
					}
					setError(undefined);
				}
			} catch (caught) {
				const msg = caught instanceof Error ? caught.message : String(caught);
				if (!disposed) {
					// Dead instance: stop polling and drop selection so we don't spam Unknown instance
					if (/Unknown instance|对话已失效|已删除/i.test(msg)) {
						setConversation(undefined);
						setError(msg.includes("新建") ? msg : `对话已失效。请点 + 新建对话。`);
						setSelectedInstanceId((current) => (current === instanceId ? undefined : current));
						setSnapshot((current) => ({
							...current,
							instances: current.instances.filter((entry) => entry.id !== instanceId),
						}));
						return;
					}
					setError(msg);
				}
			}
			if (!disposed) timer = window.setTimeout(poll, delay);
		};
		void poll();
		return () => {
			disposed = true;
			if (timer !== undefined) window.clearTimeout(timer);
			if (instanceId) {
				void desktopApi.stopConversationStream(instanceId).catch(() => {});
			}
		};
	}, [selectedInstanceId, optimisticMessage, streamConnectedInstanceId, streamingInstances]);

	useEffect(() => {
		clearRunningTools();
	}, [clearRunningTools, selectedInstanceId]);

	const loadConversationModels = useCallback(async (instanceId: string): Promise<void> => {
		setLoadingConversationModels(true);
		try {
			const models = await desktopApi.getConversationModels(instanceId);
			if (selectedInstanceIdRef.current === instanceId) {
				setConversationModels(normalizeConversationModels(models));
			}
		} catch (caught: unknown) {
			if (selectedInstanceIdRef.current === instanceId) {
				setError(caught instanceof Error ? caught.message : String(caught));
			}
		} finally {
			if (selectedInstanceIdRef.current === instanceId) setLoadingConversationModels(false);
		}
	}, []);

	useEffect(() => {
		setConversationModels([]);
		if (!selectedInstanceId) {
			setLoadingConversationModels(false);
			return;
		}
		void loadConversationModels(selectedInstanceId);
	}, [selectedInstanceId, loadConversationModels]);

	useEffect(() => {
		const handleModelProvidersChanged = () => {
			const instanceId = selectedInstanceIdRef.current;
			if (instanceId) void loadConversationModels(instanceId);
			void desktopApi
				.getVisionFallback()
				.then(setVisionFallback)
				.catch(() => undefined);
		};
		window.addEventListener("openpi:model-providers-changed", handleModelProvidersChanged);
		return () => window.removeEventListener("openpi:model-providers-changed", handleModelProvidersChanged);
	}, [loadConversationModels]);

	useEffect(() => {
		void desktopApi
			.getVisionFallback()
			.then(setVisionFallback)
			.catch(() => undefined);
	}, []);

	const loadCapabilities = useCallback(async (instanceId: string, reload = false): Promise<void> => {
		setLoadingCapabilities(true);
		setError(undefined);
		try {
			const next = reload
				? await desktopApi.reloadConversationCapabilities(instanceId)
				: await desktopApi.getConversationCapabilities(instanceId);
			if (selectedInstanceIdRef.current === instanceId) setCapabilities(next);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			if (selectedInstanceIdRef.current === instanceId) setLoadingCapabilities(false);
		}
	}, []);

	useEffect(() => {
		setCapabilities(undefined);
		if (!selectedInstanceId || view !== "capabilities") {
			setLoadingCapabilities(false);
			return;
		}
		void loadCapabilities(selectedInstanceId);
	}, [selectedInstanceId, view, loadCapabilities]);

	const tasks = useMemo(() => {
		const normalized = taskQuery.trim().toLowerCase();
		return snapshot.tasks.filter((task) => {
			if (taskFilter !== "all" && task.status !== taskFilter) return false;
			return !normalized || `${task.title} ${task.prompt} ${task.cwd ?? ""}`.toLowerCase().includes(normalized);
		});
	}, [snapshot.tasks, taskFilter, taskQuery]);

	// Register any new instances so their position is fixed once and for all
	const knownIds = new Set(Object.keys(conversationOrder));
	const newIds = snapshot.instances.filter((i) => !knownIds.has(i.id));
	if (newIds.length > 0) {
		let seq = Object.keys(conversationOrder).length;
		const additions: Record<string, number> = {};
		for (const inst of newIds) additions[inst.id] = seq++;
		setConversationOrder((prev) => ({ ...prev, ...additions }));
	}
	const conversationList = useMemo(() => {
		const normalized = chatQuery.trim().toLowerCase();
		const filtered = snapshot.instances.filter((instance) => {
			// 群聊成员的独立会话只服务群线程，不该混进普通会话列表。
			if (instance.id.startsWith("crew-session-")) return false;
			return (
				!normalized ||
				`${instanceTitle(instance, conversationTitles[instance.id])} ${instance.cwd}`
					.toLowerCase()
					.includes(normalized)
			);
		});
		const isProject = (instance: AgentInstance) => instance.mode === "code";
		const projectFiltered = filtered.filter(isProject);
		const chatFiltered = filtered.filter((i) => !isProject(i));
		const sortByOrder = (a: AgentInstance, b: AgentInstance) =>
			(conversationOrder[a.id] ?? Infinity) - (conversationOrder[b.id] ?? Infinity);
		const rankedProjects = projectFiltered.slice().sort(sortByOrder);
		const rankedChat = chatFiltered.slice().sort(sortByOrder);
		const totalAll = rankedProjects.length + rankedChat.length;
		return {
			conversations: rankedChat,
			projects: rankedProjects,
			totalCount: totalAll,
			truncated: false,
		};
	}, [snapshot.instances, conversationTitles, chatQuery, conversationOrder]);
	const conversations = conversationList.conversations;

	const selectedTask = snapshot.tasks.find((task) => task.id === selectedTaskId);
	const taskRuns = (selectedTaskId
		? snapshot.runs.filter((run) => (run.taskId || (run as any).task_id) === selectedTaskId)
		: []
	).sort((left, right) => {
		const toSortable = (value: unknown): number => {
			if (typeof value === "number") return value;
			if (typeof value === "string") {
				const parsed = Date.parse(value);
				return Number.isNaN(parsed) ? 0 : parsed;
			}
			return 0;
		};
		const leftTime = toSortable(left.createdAt ?? (left as any).created_at);
		const rightTime = toSortable(right.createdAt ?? (right as any).created_at);
		return rightTime - leftTime;
	});
	const selectedRun = snapshot.runs.find((run) => run.id === selectedRunId) ?? taskRuns[0];
	const activeConversation = conversation?.instance?.id === selectedInstanceId ? conversation : undefined;
	const selectedAgentInstance =
		activeConversation?.instance ?? snapshot.instances.find((instance) => instance.id === selectedInstanceId);
	const activeAgentMode = selectedAgentInstance?.mode ?? preferredMode;
	const currentInstance = snapshot.instances.find((instance) => instance.id === selectedInstanceId);
	const activeCodeWorkspace =
		selectedAgentInstance?.mode === "code" ? selectedAgentInstance.cwd : (codeWorkspace ?? setup.workspace);
	const selectedWorkspace =
		activeConversation?.instance?.cwd ?? currentInstance?.cwd;
	const operationView =
		view === "memory" || view === "intelligence" || view === "daemon" || view === "git";

	const { gitStatus, gitLoading, loadGitStatus } = useGitStatus(selectedWorkspace ?? setup.workspace);

	useEffect(() => {
		if (!selectedWorkspace) {
			setWorkspaceSummary(undefined);
			return;
		}
		let disposed = false;
		void desktopApi
			.getWorkspaceSummary(selectedWorkspace)
			.then((summary) => {
				if (!disposed) setWorkspaceSummary(summary);
			})
			.catch((caught: unknown) => {
				if (!disposed) {
					setWorkspaceSummary(undefined);
					setError(caught instanceof Error ? caught.message : String(caught));
				}
			});
		return () => {
			disposed = true;
		};
	}, [selectedWorkspace]);

	// Load agent slash commands for chat hub (not only intelligence page)
	useEffect(() => {
		if (!selectedInstanceId) {
			setConversationCommands([]);
			return;
		}
		let disposed = false;
		void desktopApi
			.getConversationCommands(selectedInstanceId)
			.then((commands) => {
				if (!disposed) setConversationCommands(commands);
			})
			.catch(() => {
				if (!disposed) setConversationCommands([]);
			});
		return () => {
			disposed = true;
		};
	}, [selectedInstanceId]);

	useEffect(() => {
		if (!selectedWorkspace) {
			if (view === "memory" || view === "chat") setWorkspaceMemory([]);
			if (view === "intelligence") {
				setWorkspaceIntelligenceRuns([]);
				setSelectedIntelligenceRunId(undefined);
				setIntelligenceDetail("");
			}
			return;
		}
		let disposed = false;
		const loadWorkspaceSurface = async (): Promise<void> => {
			try {
				if (view === "memory" || view === "chat") {
					const [entries, meta] = await Promise.all([
						desktopApi.listMemoryIndex(selectedWorkspace, memoryScope),
						desktopApi.memoryMeta(selectedWorkspace),
					]);
					if (!disposed) {
						setWorkspaceMemory(entries);
						setMemoryMeta({
							...meta.meta,
							projectCount: meta.projectCount,
							globalCount: meta.globalCount,
							archiveCount: meta.archiveCount,
							digestCount: meta.digestCount,
							latestDigest: meta.latestDigest,
							hasVectors: meta.hasVectors,
							hasLexicon: meta.hasLexicon,
							features: meta.features,
						});
					}
					return;
				}
				if (view !== "intelligence") return;
				const runs = await desktopApi.listIntelligenceRuns(selectedWorkspace);
				if (disposed) return;
				setWorkspaceIntelligenceRuns(runs);
				const latestRunId = runs[runs.length - 1];
				setSelectedIntelligenceRunId(latestRunId);
				if (!latestRunId) {
					setIntelligenceDetail("");
					return;
				}
				const detail = await desktopApi.readIntelligenceRun(selectedWorkspace, latestRunId);
				if (!disposed) setIntelligenceDetail(detail);
			} catch (caught) {
				if (!disposed) setError(caught instanceof Error ? caught.message : String(caught));
			}
		};
		const timer = view === "chat" ? window.setTimeout(() => void loadWorkspaceSurface(), 1_000) : undefined;
		if (timer === undefined) void loadWorkspaceSurface();
		return () => {
			disposed = true;
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [view, selectedWorkspace, memoryScope]);

	async function perform(key: string, action: () => Promise<unknown>): Promise<boolean> {
		setBusy(key);
		setError(undefined);
		try {
		const result = await action();
		if (!isSuccessfulActionResult(result)) throw new Error("操作返回失败");
			await refresh();
			return true;
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
			return false;
		} finally {
			setBusy(undefined);
		}
	}

	async function createConversation(mode: AgentMode = preferredMode, requestedWorkspace?: string): Promise<void> {
		setBusy("new-conversation");
		setError(undefined);
		try {
			let workspace =
				mode === "code"
					? (requestedWorkspace ?? selectedWorkspace ?? codeWorkspace ?? setup.workspace)
					: requestedWorkspace;
			if (mode === "code" && !workspace) {
				workspace = await desktopApi.selectWorkspace(codeWorkspace ?? selectedWorkspace ?? setup.workspace);
				if (!workspace) return;
			}
			const instance = await desktopApi.createConversation({ mode, cwd: workspace });
			setPreferredMode(mode);
			if (mode === "code") setCodeWorkspace(instance.cwd);
			// Pin selection before any refresh can race and wipe it
			selectedInstanceIdRef.current = instance.id;
			setSelectedInstanceId(instance.id);
			setConversation(undefined);
			setOptimisticMessage(undefined);
			setView("chat");
			setSnapshot((current) => ({
				...current,
				daemonRunning: true,
				instances: [
					{
						id: instance.id,
						status: instance.status === "stopped" ? "online" : (instance.status ?? "online"),
						mode: instance.mode,
						cwd: instance.cwd,
						label: instance.label,
						sessionId: instance.sessionId,
						sessionFile: instance.sessionFile,
					},
					...current.instances.filter((entry) => entry.id !== instance.id),
				],
			}));
			// Deferred soft refresh — never clear the new selection if list lags
			window.setTimeout(() => {
				void refresh().catch(() => undefined);
			}, 400);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function sendMessage(
		message: string,
		images: ImageContent[],
		documents: DocumentAttachment[] = [],
	): Promise<void> {
		setTurnMeta(undefined);
		setBusy("send-message");
		setError(undefined);
		const prompt = messageWithDocuments(message, documents);
		const selectedConversation = conversation?.instance?.id === selectedInstanceId ? conversation : undefined;
		const pending: OptimisticUserMessage = {
			instanceId: selectedInstanceId,
			baselineMessageCount: selectedConversation?.messages.length ?? 0,
			message: {
				role: "user",
				content: images.length > 0 ? [{ type: "text", text: prompt }, ...images] : prompt,
				timestamp: Date.now(),
			},
		};
		setOptimisticMessage(pending);
		setTurnProgress(submittedTurnProgress(selectedInstanceId ?? "pending"));
		let instanceId = selectedInstanceId;
		try {
			if (!instanceId) {
				const newMode = appMode === "code" ? "code" : appMode === "personal" ? "personal" : "work";
				let workspace =
					newMode === "code"
						? (codeWorkspace ?? selectedWorkspace ?? setup.workspace)
						: undefined;
				if (newMode === "code" && !workspace) {
					workspace = await desktopApi.selectWorkspace(setup.workspace);
					if (!workspace) throw new Error("请选择一个项目后再发送。");
					setCodeWorkspace(workspace);
				}
				const instance = await desktopApi.createConversation({ mode: newMode, cwd: workspace });
				instanceId = instance.id;
				selectedInstanceIdRef.current = instance.id;
				setSnapshot((current) => ({
					...current,
					daemonRunning: true,
					instances: [
						{
							id: instance.id,
							status: instance.status ?? "online",
							mode: instance.mode,
							cwd: instance.cwd,
							label: instance.label,
							sessionId: instance.sessionId,
							sessionFile: instance.sessionFile,
						},
						...current.instances.filter((entry) => entry.id !== instance.id),
					],
				}));
				setSelectedInstanceId(instance.id);
				setTurnProgress((current) =>
					current?.instanceId === "pending" ? { ...current, instanceId: instance.id } : current,
				);
				setConversation(undefined);
				setOptimisticMessage((current) =>
					current === pending ? { ...current, instanceId: instance.id } : current,
				);
				setView("chat");
			}
			if (!instanceId) throw new Error("未选择对话。");
			const activeInstanceId = instanceId;
			let sessionName: string | undefined;
			if (pending.baselineMessageCount === 0) {
				const cleanMsg = message.replace(/^[/@#*\s]+/, "").replace(/\s+/g, " ").trim();
				if (/ephemeral\s*subagent/i.test(cleanMsg) || cleanMsg.includes("Ephemeral") || cleanMsg.startsWith("【Ephemeral")) {
					const objMatch = cleanMsg.match(/(?:Objective|目标)[:：]\s*([^\n\r.]+)/i);
					const roleMatch = cleanMsg.match(/(?:Role|角色)[:：]\s*([^\n\r]+)/i);
					sessionName = objMatch ? `审计: ${objMatch[1].trim().slice(0, 20)}` : roleMatch ? `子任务: ${roleMatch[1].trim().slice(0, 20)}` : "后台审计任务";
				} else {
					sessionName = (cleanMsg || documents[0]?.name || "Image conversation").slice(0, 32);
				}
			}
			if (sessionName) {
				setConversationTitles((current) => ({ ...current, [activeInstanceId]: sessionName }));
				setSnapshot((current) => ({
					...current,
					instances: current.instances.map((inst) =>
						inst.id === activeInstanceId ? { ...inst, label: sessionName } : inst,
					),
				}));
			}
			if (desktopApi.isNative) {
				await desktopApi.watchConversation(activeInstanceId);
				setStreamConnectedInstanceId(activeInstanceId);
			}
			lastStreamActivityRef.current[activeInstanceId] = Date.now();
			setStreamingInstances((prev) => new Set(prev).add(activeInstanceId));
			await desktopApi.sendMessage(activeInstanceId, prompt, images, sessionName);
		} catch (caught) {
			if (instanceId) {
				const targetId = instanceId;
				setStreamingInstances((prev) => {
					const next = new Set(prev);
					next.delete(targetId);
					return next;
				});
				clearRunningTools(targetId);
			}
			setTurnProgress(undefined);
			setOptimisticMessage((current) =>
				current === pending || current?.message === pending.message ? undefined : current,
			);
			const messageText = caught instanceof Error ? caught.message : String(caught);
			if (!/已停止|aborted|abort/i.test(messageText)) setError(messageText);
			throw caught;
		} finally {
			setBusy(undefined);
		}
	}

	async function sendTodayPrompt(prompt: string): Promise<void> {
		try {
			await sendMessage(prompt, []);
			setView("chat");
		} catch (caught) {
			// sendMessage may already have navigated to chat while creating a
			// conversation, so this notice must outlive the Today surface.
			setError(`发送失败，今日草稿已保留，可返回「今日」重试：${caught instanceof Error ? caught.message : String(caught)}`);
			throw caught;
		}
	}

	async function steerMessage(message: string, images: ImageContent[] = [], documents: DocumentAttachment[] = []): Promise<void> {
		const instanceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!instanceId) throw new Error("未选择对话。");
		try {
			await desktopApi.steerConversation(instanceId, messageWithDocuments(message, documents), images);
		} catch (caught) {
			const messageText = caught instanceof Error ? caught.message : String(caught);
			setError(messageText);
			throw caught;
		}
	}

	async function followUpMessage(message: string, images: ImageContent[] = [], documents: DocumentAttachment[] = []): Promise<void> {
		const instanceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!instanceId) throw new Error("未选择对话。");
		try {
			const reply = await desktopApi.followUpConversation(instanceId, messageWithDocuments(message, documents), images);
			// D4b: `follow_up` answers with `started` when the turn begins now and
			// `queued` + position when it is parked behind the running turn. A full
			// queue throws above and becomes the error banner — never a silent
			// success. Only `queued` needs a surface here: `started` is covered by
			// the ordinary streaming indicator.
			const outcome = parseFollowUpReply(reply);
			if (outcome.status === "queued") {
				setQueuedFollowUps((current) => ({ ...current, [instanceId]: { position: outcome.position } }));
			} else {
				clearQueuedFollowUp(instanceId);
			}
		} catch (caught) {
			clearQueuedFollowUp(instanceId);
			const messageText = caught instanceof Error ? caught.message : String(caught);
			setError(messageText);
			throw caught;
		}
	}

	/**
	 * Drop the "排队中 #N" acknowledgement for one instance. Local-only: it says
	 * nothing about the daemon's queue, which is the single owner of that state.
	 */
	function clearQueuedFollowUp(instanceId: string): void {
		setQueuedFollowUps((current) => {
			if (!(instanceId in current)) return current;
			const next = { ...current };
			delete next[instanceId];
			return next;
		});
	}

	function selectConversation(instanceId: string): void {
		const cached = conversationCacheRef.current[instanceId];
		setOptimisticMessage(undefined);
		setTurnProgress(undefined);
		setTurnMeta(undefined);
		clearRunningTools();
		// The "排队中 #N" badge only describes a parked turn, and this instance's
		// events were filtered out while it was unselected. If it comes back idle
		// nothing can still be parked (the queue drains on settle, and a stop
		// drops it), so the badge would be stale — converge instead of trusting
		// it. A still-streaming conversation keeps it.
		if (!cached?.state?.isStreaming) clearQueuedFollowUp(instanceId);
		selectedInstanceIdRef.current = instanceId;
		setConversation(cached);
		setSelectedInstanceId(instanceId);
	}

	function abortConversation(reason = "user_action"): void {
		const instanceId = selectedInstanceIdRef.current;
		if (!instanceId) return;
		console.log(`[App:abortConversation] Triggered for instance ${instanceId}, reason: ${reason}`);
		// Stopping drops the daemon's queue for this session, so the parked-message
		// badge has to go with it (the daemon also emits `follow_up_dropped`).
		clearQueuedFollowUp(instanceId);
		setStreamingInstances((prev) => {
			const next = new Set(prev);
			next.delete(instanceId);
			return next;
		});
		setOptimisticMessage(undefined);
		setTurnProgress(undefined);
		clearRunningTools(instanceId);
		setBusy((current) => (current === "send-message" ? undefined : current));
		setConversation((current) => {
			if (!current || current.instance.id !== instanceId) return current;
			const next = { ...current, state: { ...current.state, isStreaming: false } };
			conversationCacheRef.current[instanceId] = next;
			return next;
		});
		void desktopApi.abortConversation(instanceId, reason).catch((caught: unknown) => {
			clearRunningTools(instanceId);
			setError(caught instanceof Error ? caught.message : String(caught));
		});
	}

	async function changeConversationMode(mode: AgentMode): Promise<void> {
		if (selectedAgentInstance?.mode === mode || (!selectedAgentInstance && preferredMode === mode)) return;
		let workspace: string | undefined;
		if (mode === "code") {
			workspace = await desktopApi.selectWorkspace(codeWorkspace ?? selectedAgentInstance?.cwd ?? setup.workspace);
			if (!workspace) return;
			setCodeWorkspace(workspace);
		}
		setPreferredMode(mode);
		if (selectedAgentInstance) await createConversation(mode, workspace);
	}

	async function changeCodeWorkspace(): Promise<void> {
		const workspace = await desktopApi.selectWorkspace(
			selectedAgentInstance?.cwd ?? codeWorkspace ?? setup.workspace,
		);
		if (!workspace) return;
		setCodeWorkspace(workspace);
		setPreferredMode("code");
		if (selectedAgentInstance) await createConversation("code", workspace);
	}

	async function handleSwitchConversationWorkspace(targetCwd?: string): Promise<void> {
		const instanceId = selectedInstanceId;
		if (!instanceId) return;
		try {
			const res = await desktopApi.setConversationWorkspace(instanceId, targetCwd);
			const newCwd = targetCwd ? (res?.cwd || targetCwd) : undefined;
			setSnapshot((current) => ({
				...current,
				instances: current.instances.map((entry) =>
					entry.id === instanceId ? { ...entry, cwd: newCwd } : entry,
				),
			}));
			setConversation((current) => {
				if (!current || current.instance.id !== instanceId) return current;
				return {
					...current,
					instance: {
						...current.instance,
						cwd: newCwd,
					},
				};
			});
			// Git state follows the rendered workspace; do not refresh via an old closure.
			if (!newCwd) setWorkspaceSummary(undefined);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	}

	function handleModeChange(nextMode: AppMode): void {
		setAppMode(nextMode);
		setView("chat");
		const targetAgentMode = nextMode === "code" ? "code" : nextMode === "personal" ? "personal" : "work";
		setPreferredMode(targetAgentMode);
		if (selectedAgentInstance?.mode === targetAgentMode) return;
		// Find the most recent conversation matching the target view
		const candidates = snapshot.instances.filter((i) => {
			if (i.status === "error") return false;
			return i.mode === targetAgentMode;
		});
		const match = candidates
			.sort((a, b) => (conversationOrder[a.id] ?? Infinity) - (conversationOrder[b.id] ?? Infinity))
			.at(-1);
		if (match) {
			selectedInstanceIdRef.current = match.id;
			setConversation(conversationCacheRef.current[match.id]);
			setSelectedInstanceId(match.id);
			setView("chat");
		} else {
			selectedInstanceIdRef.current = undefined;
			setSelectedInstanceId(undefined);
			setConversation(undefined);
		}
	}

	async function renameSelectedConversation(name: string): Promise<void> {
		if (!renamingConversation) return;
		const instance = renamingConversation;
		const trimmedName = name.trim();
		setRenamingConversation(undefined);
		setConversationTitles((current) => ({ ...current, [instance.id]: trimmedName }));
		setSnapshot((prev) => ({
			...prev,
			instances: prev.instances.map((inst) =>
				inst.id === instance.id ? { ...inst, label: trimmedName } : inst,
			),
		}));
		setConversation((current) =>
			current?.instance.id === instance.id
				? {
						...current,
						instance: { ...current.instance, label: trimmedName },
						state: { ...current.state, sessionName: trimmedName },
					}
				: current,
		);
		await perform("rename-conversation", () => desktopApi.renameConversation(instance.id, trimmedName));
	}

	function exportSelectedConversation(): void {
		if (!conversation) {
			setError("没有可导出的对话。");
			return;
		}
		exportAndDownloadConversation(conversation);
	}

	const handleNewConversation = useCallback(() => {
		const isCode = appMode === "code";
		const targetAgentMode: AgentMode = isCode ? "code" : "work";
		const targetAppMode: AppMode = isCode ? "code" : "chat";
		const targetWorkspace = isCode ? (codeWorkspace ?? selectedWorkspace) : undefined;
		setAppMode(targetAppMode);
		setPreferredMode(targetAgentMode);
		clearRunningTools();
		void createConversation(targetAgentMode, targetWorkspace);
	}, [appMode, codeWorkspace, selectedWorkspace, clearRunningTools, createConversation]);

	const handleKeyboardAbort = useCallback((source: "escape" | "cmd_dot") => {
		const el = typeof document !== "undefined" ? document.activeElement : null;
		const activeDesc = el ? `${el.tagName.toLowerCase()}${el.className ? "." + String(el.className).split(" ")[0] : ""}` : "none";
		abortConversation(`keyboard_${source} (focused: ${activeDesc})`);
	}, []);

	const handleButtonAbort = useCallback(() => {
		abortConversation("click_stop_button");
	}, []);

	useGlobalKeybindings({
		onNewConversation: handleNewConversation,
		onToggleSidebar: supportsMainNavigation(view) ? () => setSidebarOpen((prev) => !prev) : undefined,
		onAbort: handleKeyboardAbort,
		onOpenSettings: openSettings,
		onExportMarkdown: exportSelectedConversation,
		onToggleGit: () => setView((prev) => (prev === "git" ? "chat" : "git")),
		onOpenShortcuts: () => setShowShortcutsDialog((prev) => !prev),
		onToggleTheme: () => toggleThemeMode(),
		isWorking,
	});

	useEffect(() => {
		initTheme();
	}, []);

	useEffect(() => {
		const unsubNavigate = desktopApi.onNavigate((targetView) => {
			if (isView(targetView)) {
				setView(normalizeView(targetView));
			}
		});
		const unsubNew = desktopApi.onNewConversation(() => {
			handleNewConversation();
			setView("chat");
		});
		const unsubPrefill = desktopApi.onComposerPrefill?.((draft) => {
			setView("chat");
			setComposerDraftRequest({
				id: Date.now().toString(),
				text: draft.text,
				images: draft.images,
			});
		});
		const unsubSend = desktopApi.onSendMessage?.((payload) => {
			setView("chat");
			void sendMessage(payload.text, payload.images || []).catch(() => undefined);
		});
		const unsubSelect = (window as any).openpi?.onSelectConversation?.((id: string) => {
			selectConversation(id);
			setView("chat");
		});
		return () => {
			unsubNavigate();
			unsubSelect?.();
			unsubNew();
			unsubPrefill?.();
			unsubSend?.();
		};
	}, [handleNewConversation]);

	async function deleteSelectedConversation(): Promise<void> {
		if (!deletingConversation) return;
		const instanceId = deletingConversation.id;
		const targetToDelete = deletingConversation;

		// Immediately dismiss dialog and optimistically remove conversation from state
		setDeletingConversation(undefined);
		draftStore.clearDraft(instanceId);
		setConversationTitles((current) => {
			const next = { ...current };
			delete next[instanceId];
			return next;
		});
		setPendingConversationUiRequests((current) => current.filter((pending) => pending.instanceId !== instanceId));
		setSnapshot((prev) => ({
			...prev,
			instances: prev.instances.filter((inst) => inst.id !== instanceId),
		}));
		if (selectedInstanceId === instanceId) {
			setConversation(undefined);
			setOptimisticMessage(undefined);
			setSelectedInstanceId((current) => {
				if (current !== instanceId) return current;
				const remaining = snapshot.instances.filter((inst) => inst.id !== instanceId);
				return remaining[0]?.id;
			});
		}

		const success = await perform("delete-conversation", () => desktopApi.deleteConversation(instanceId));
		if (!success) {
			// Rollback on failure
			setSnapshot((prev) => ({
				...prev,
				instances: [...prev.instances, targetToDelete],
			}));
		}
	}

	async function removeSelectedProject(): Promise<void> {
		if (!removingProject) return;
		const target = removingProject;
		const targetIds = new Set(target.instances.map((i) => i.id));
		const backupInstances = [...target.instances];

		// Immediately dismiss dialog and optimistically clean up state
		setRemovingProject(undefined);

		// Clear drafts for all project sessions


		// Clean up titles and pending conversation UI requests
		setConversationTitles((current) => {
			const next = { ...current };
			for (const inst of target.instances) {
				delete next[inst.id];
			}
			return next;
		});
		setPendingConversationUiRequests((current) =>
			current.filter((pending) => !targetIds.has(pending.instanceId)),
		);

		// Optimistically filter instances from snapshot
		setSnapshot((prev) => ({
			...prev,
			instances: prev.instances.filter((inst) => !targetIds.has(inst.id)),
		}));

		// If active session belonged to this project, switch away cleanly
		if (selectedInstanceId && targetIds.has(selectedInstanceId)) {
			setConversation(undefined);
			setOptimisticMessage(undefined);
			setSelectedInstanceId((current) => {
				if (!current || !targetIds.has(current)) return current;
				const remaining = snapshot.instances.filter((inst) => !targetIds.has(inst.id));
				return remaining[0]?.id;
			});
		}

		// Reset codeWorkspace if it pointed to the removed project
		if (codeWorkspace === target.cwd) {
			setCodeWorkspace(undefined);
			window.localStorage.removeItem("openpi-code-workspace");
		}

		// Concurrently remove each conversation from daemon
		setBusy("remove-project");
		const results = await Promise.allSettled(target.instances.map(async (inst) => {
const deleted = await desktopApi.deleteConversation(inst.id);
if (!deleted) throw new Error("delete_conversation returned false");
return deleted;
}));
		setBusy(undefined);

		const failedIds = new Set(results ? results.flatMap((result, index) => result.status === "rejected" ? [target.instances[index].id] : []) : target.instances.map((inst) => inst.id));
		for (const inst of target.instances) if (!failedIds.has(inst.id)) draftStore.clearDraft(inst.id);
		if (failedIds.size) {
			setSnapshot((prev) => ({ ...prev, instances: [...prev.instances.filter((inst) => !failedIds.has(inst.id)), ...backupInstances.filter((inst) => failedIds.has(inst.id))] }));
			setError(`${failedIds.size} 个会话删除失败，已保留其草稿和会话`);
			if (codeWorkspace === target.cwd) { setCodeWorkspace(target.cwd); window.localStorage.setItem("openpi-code-workspace", target.cwd); }
		}
	}

	async function loadLog(run: TaskRun, stream: "stdout" | "stderr"): Promise<void> {
		const requestId = ++logRequestId.current;
		setSelectedRunId(run.id);
		setLog(undefined);
		setBusy(`log-${stream}`);
		try {
			const result = await desktopApi.readRunLog(run.id, stream);
			if (requestId === logRequestId.current) setLog(result);
		} catch (caught) {
			if (requestId === logRequestId.current) setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			if (requestId === logRequestId.current) setBusy(undefined);
		}
	}

	async function updateConversationConfiguration(
		key: string,
		action: (instanceId: string) => Promise<ConversationState>,
	): Promise<void> {
		if (!selectedInstanceId) return;
		const instanceId = selectedInstanceId;
		setBusy(key);
		setError(undefined);
		try {
			const state = await action(instanceId);
			setConversation((current) => {
				if (!current || current.instance?.id !== instanceId) return current;
				const mergedState: ConversationState =
					typeof state === "object" && state !== null
						? {
								...current.state,
								...state,
								model: (state as any).model
									? { ...current.state?.model, ...(state as any).model }
									: current.state?.model,
						  }
						: current.state;
				return { ...current, state: mergedState };
			});
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function respondToConversationUi(response: ConversationUiResponse): Promise<void> {
		const pending = pendingConversationUiRequests.find((item) => item.request.id === response.id);
		if (!pending || respondingConversationUiRequestId) return;
		setRespondingConversationUiRequestId(response.id);
		setError(undefined);
		try {
			await desktopApi.respondConversationUi(pending.instanceId, response);
			setPendingConversationUiRequests((current) => current.filter((item) => item.request.id !== response.id));
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setRespondingConversationUiRequestId(undefined);
		}
	}

	async function mutateCapabilities(
		key: string,
		action: (instanceId: string) => Promise<ConversationCapabilities>,
	): Promise<void> {
		const instanceId = selectedInstanceId ?? "";
		setBusy(key);
		setError(undefined);
		try {
			const next = await action(instanceId);
			setCapabilities(next);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function refreshMemory(): Promise<void> {
		if (!selectedWorkspace && memoryScope === "project") {
			setError("Select a conversation workspace first.");
			return;
		}
		setBusy("memory-refresh");
		setError(undefined);
		try {
			const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace());
			const [entries, meta] = await Promise.all([
				desktopApi.listMemoryIndex(cwd, memoryScope),
				desktopApi.memoryMeta(cwd),
			]);
			setWorkspaceMemory(entries);
			setMemoryMeta({
				...meta.meta,
				projectCount: meta.projectCount,
				globalCount: meta.globalCount,
				archiveCount: meta.archiveCount,
				digestCount: meta.digestCount,
				latestDigest: meta.latestDigest,
				hasVectors: meta.hasVectors,
				hasLexicon: meta.hasLexicon,
				features: meta.features,
			});
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function runMemoryMaintain(): Promise<void> {
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace().catch(() => undefined));
		if (!cwd) {
			setError("先选中一个对话或工作区。");
			return;
		}
		if (await perform("memory-maintain", () => desktopApi.maintainMemory(cwd))) {
			await refreshMemory();
		}
	}

	async function saveMemory(): Promise<void> {
		if (!selectedWorkspace && memoryScope === "project") {
			setError("先选中一个对话，再写入记忆。");
			return;
		}
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace());
		const body = memoryDraft.body?.trim() || memoryDraft.value;
		if (
			await perform("write-memory", () =>
				desktopApi.writeMemoryEntry(cwd, memoryDraft.type, memoryDraft.key, memoryDraft.value, body, memoryScope),
			)
		) {
			await refreshMemory();
			setMemoryDraft((current) => ({ ...current, key: "", value: "", body: "" }));
		}
	}

	async function saveMemoryEntry(memoryType: string, key: string, value: string): Promise<void> {
		if (!selectedWorkspace && memoryScope === "project") {
			setError("先选中一个对话，再写入记忆。");
			return;
		}
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace());
		if (
			await perform("write-memory", () =>
				desktopApi.writeMemoryEntry(cwd, memoryType, key, value, value, memoryScope),
			)
		) {
			await refreshMemory();
		}
	}

	function rememberFromChat(text: string): void {
		const body = text.trim();
		if (!body) {
			setError("没有可记住的内容。");
			return;
		}
		setQuickSaveMemoryText(body);
	}

	function openTaskFromChat(prompt: string): void {
		const trimmed = prompt.trim();
		const title = trimmed.length === 0 ? "" : trimmed.length > 40 ? `${trimmed.slice(0, 38)}…` : trimmed;
		setTaskPrefill({ title, prompt: trimmed });
		setShowCreateTask(true);
	}

	async function deleteMemory(memoryType: string, key: string): Promise<void> {
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace().catch(() => undefined));
		if (!cwd) return;
		if (await perform("delete-memory", () => desktopApi.deleteMemoryEntry(cwd, memoryType, key, memoryScope))) {
			await refreshMemory();
		}
	}

	async function refreshIntelligence(): Promise<void> {
		if (!selectedWorkspace) {
			setError("Select a conversation workspace first.");
			return;
		}
		setBusy("intelligence-refresh");
		setError(undefined);
		try {
			const [runs, commands] = await Promise.all([
				desktopApi.listIntelligenceRuns(selectedWorkspace),
				selectedInstanceId ? desktopApi.getConversationCommands(selectedInstanceId) : Promise.resolve([]),
			]);
			setWorkspaceIntelligenceRuns(runs);
			setConversationCommands(commands);
			const currentRunId =
				selectedIntelligenceRunId && runs.includes(selectedIntelligenceRunId)
					? selectedIntelligenceRunId
					: runs[runs.length - 1];
			setSelectedIntelligenceRunId(currentRunId);
			setIntelligenceDetail(
				currentRunId ? await desktopApi.readIntelligenceRun(selectedWorkspace, currentRunId) : "",
			);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function loadIntelligenceRun(runId: string): Promise<void> {
		if (!selectedWorkspace) return;
		setSelectedIntelligenceRunId(runId);
		setBusy("intelligence-detail");
		setError(undefined);
		try {
			setIntelligenceDetail(await desktopApi.readIntelligenceRun(selectedWorkspace, runId));
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	function openCapabilityPrompt(prompt: string): void {
		setComposerDraftRequest({ id: crypto.randomUUID(), text: prompt });
		setView("chat");
	}

	async function refreshCurrentViewData(): Promise<void> {
		if (view === "capabilities") {
			if (selectedInstanceId) await loadCapabilities(selectedInstanceId, true);
			else await refresh();
			return;
		}
		if (view === "memory") {
			await refreshMemory();
			return;
		}
		if (view === "intelligence") {
			await refreshIntelligence();
			return;
		}
		await refresh();
		if (view !== "chat") return;
		const instanceId = selectedInstanceIdRef.current;
		if (!instanceId) return;
		try {
			const next = await desktopApi.getConversation(instanceId);
			if (!next.state?.isStreaming && !streamingInstances.has(instanceId)) {
				next.messages = next.messages.map((m) => {
					if (!m.toolCalls?.some((tc) => tc.status === "running")) return m;
					return {
						...m,
						toolCalls: m.toolCalls.map((tc) =>
							tc.status === "running" ? { ...tc, status: "error", result: "Aborted." } : tc
						),
					};
				});
			}
			if (selectedInstanceIdRef.current === instanceId) setConversation(next);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	}

	refreshCurrentViewRef.current = refreshCurrentViewData;

	useEffect(() => {
		const unsubRefresh = desktopApi.onRefreshData(() => {
			void refreshCurrentViewRef.current();
		});
		const unsubDaemonStatus = desktopApi.onDaemonStatus?.((status) => {
			if (status === "connected") {
				void refreshCurrentViewRef.current();
			}
		});
		return () => {
			unsubRefresh();
			unsubDaemonStatus?.();
		};
	}, []);


	let pageContent: ReactNode = null;
	let mainContent: ReactNode;
	if (view === "today") {
		// Agent OS 主屏：世界状态（我知道 / 我在做 / 我建议），Chat 退居为指令仪器。
		pageContent = (
			<NowSurface
				workspace={selectedWorkspace ?? setup.workspace}
				gitStatus={gitStatus}
				gitLoading={gitLoading}
				userProfile={userProfile}
				instances={snapshot.instances}
				taskRuns={snapshot.runs}
					isStreaming={Boolean(isStreaming)}
					runningTools={runningTools}
					onNavigate={(next) => setView(next)}
					onSendPrompt={sendTodayPrompt}
					sending={busy === "send-message"}
					onRefreshGit={() => void loadGitStatus()}
					onOpenSettings={openSettings}
				/>
		);
	} else if (view === "capabilities") {
		pageContent = (
			<CapabilitiesSurface
				conversation={conversation}
				capabilities={capabilities}
				loading={loadingCapabilities}
				busy={busy}
				onClose={closeSettings}
				onReload={async () => {
					if (selectedInstanceId) {
						await loadCapabilities(selectedInstanceId, true);
					}
					await desktopApi.getSnapshot().then(setSnapshot).catch(() => {});
				}}
				onUseSkill={(name) => openCapabilityPrompt(`/skill:${name} `)}
				onConfigureMcp={() => openCapabilityPrompt("/mcp setup")}
				onInstallPackage={(marketPackage) => {
					if (marketPackage.kind === "skills") {
						const skillId = marketPackage.id.replace(/^skill-/, "");
						void mutateCapabilities(`install-skill-${skillId}`, (instanceId) =>
							desktopApi.installSkill({
								id: skillId,
								name: marketPackage.name,
								description: marketPackage.description,
								content: marketPackage.skillContent,
								instanceId,
							}),
						);
						return;
					}
					void mutateCapabilities(`install-market-${marketPackage.id}`, (instanceId) =>
						desktopApi.installConversationPackage(instanceId, marketPackage.source),
					);
				}}
				onInstallSkill={(skill) => {
					const skillId = skill.id.replace(/^skill-/, "");
					void mutateCapabilities(`install-skill-${skillId}`, (instanceId) =>
						desktopApi.installSkill({
							id: skillId,
							name: skill.name,
							description: skill.description,
							content: skill.skillContent,
							instanceId,
						}),
					);
				}}
				onRemoveSkill={(id) => {
					const skillId = id.replace(/^skill-/, "").replace(/^skill:/, "");
					void mutateCapabilities(`remove-skill-${skillId}`, (instanceId) =>
						desktopApi.removeSkill({ id: skillId, instanceId }),
					);
				}}
				onRemoveMcp={(source, local) =>
					void mutateCapabilities("remove-mcp", (instanceId) =>
						desktopApi.removeConversationPackage(instanceId, source, local),
					)
				}
				onRemovePackage={(source) => {
					if (source.startsWith("skill:")) {
						const skillId = source.replace(/^skill:/, "");
						void mutateCapabilities(`remove-skill-${skillId}`, (instanceId) =>
							desktopApi.removeSkill({ id: skillId, instanceId }),
						);
						return;
					}
					void mutateCapabilities(`remove-${source}`, (instanceId) =>
						desktopApi.removeConversationPackage(instanceId, source),
					);
				}}
			/>
		);
	} else if (view === "git") {
		pageContent = (
			<GitSurface
				cwd={selectedWorkspace ?? setup.workspace}
				gitStatus={gitStatus}
				loading={gitLoading}
				onRefresh={() => void loadGitStatus()}
				onClose={() => setView("chat")}
			/>
		);
	} else if (view === "tasks") {
		pageContent = (
			<TasksSurface
				tasks={tasks}
				taskCount={snapshot.tasks.length}
				selectedTask={selectedTask}
				taskRuns={taskRuns}
				selectedRun={selectedRun}
				filter={taskFilter}
				query={taskQuery}
				log={log}
				busy={busy}
				onFilterChange={setTaskFilter}
				onQueryChange={setTaskQuery}
				onSelectTask={(taskId) => {
					setSelectedTaskId(taskId);
					setSelectedRunId(undefined);
					setLog(undefined);
				}}
				onSelectRun={(runId) => {
					setSelectedRunId(runId);
					setLog(undefined);
				}}
				onNew={() => setShowCreateTask(true)}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onRun={(taskId) => perform("run", () => desktopApi.runTask(taskId))}
				onPause={(taskId, paused) => perform("pause", () => desktopApi.setTaskPaused(taskId, paused))}
				onDelete={(taskId) => perform("delete", () => desktopApi.deleteTask(taskId))}
				onCancel={(runId) => perform("cancel", () => desktopApi.cancelRun(runId))}
				onLoadLog={loadLog}
			/>
		);
	} else if (view === "memory") {
		pageContent = (
			<MemorySurface
				workspace={selectedWorkspace}
				entries={workspaceMemory}
				draft={memoryDraft}
				scope={memoryScope}
				meta={memoryMeta}
				busy={busy}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onRefresh={() => void refreshMemory()}
				onScopeChange={(scope) => {
					setMemoryScope(scope);
					queueMicrotask(() => void refreshMemory());
				}}
				onMaintain={() => void runMemoryMaintain()}
				onDraftChange={(field, value) => setMemoryDraft((current) => ({ ...current, [field]: value }))}
				onSave={() => void saveMemory()}
				onSaveEntry={(memoryType, key, value) => void saveMemoryEntry(memoryType, key, value)}
				onDelete={(memoryType, key) => void deleteMemory(memoryType, key)}
			/>
		);
	} else if (view === "intelligence") {
		pageContent = (
			<IntelligenceSurface
				workspace={selectedWorkspace}
				runs={workspaceIntelligenceRuns}
				commands={conversationCommands}
				selectedRunId={selectedIntelligenceRunId}
				detail={intelligenceDetail}
				busy={busy}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onRefresh={() => void refreshIntelligence()}
				onSelectRun={(runId) => void loadIntelligenceRun(runId)}
			/>
		);
	} else if (view === "daemon") {
		pageContent = (
			<DaemonSurface
				snapshot={snapshot}
				busy={busy}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onStart={() => void perform("daemon-start", desktopApi.startDaemon)}
				onStop={() => void perform("daemon-stop", desktopApi.stopDaemon)}
				onRestart={() => void perform("daemon-restart", desktopApi.restartDaemon)}
				onStopInstance={(instanceId) =>
					void perform("stop-instance", () => desktopApi.stopInstance(instanceId))
				}
				onPruneStopped={() => void perform("prune-stopped", desktopApi.pruneStoppedInstances)}
			/>
		);
	} else if (view === "goals") {
		pageContent = (
			<GoalsSurface
				workspace={selectedWorkspace}
				onStartGoalWork={(goalTitle) => {
					setView("chat");
					setComposerDraftRequest({
						id: crypto.randomUUID(),
						text: `请针对主线目标【${goalTitle}】制定推进方案并开始执行。`,
					});
				}}
				onClose={() => setView("today")}
			/>
		);
	} else if (view === "projects") {
		pageContent = (
						<ProjectsSurface
							projects={conversationList.projects}
							conversationTitles={conversationTitles}
							activeWorkspace={selectedWorkspace}
				onOpenProject={(instanceId) => {
					setView("chat");
					const project = snapshot.instances.find((instance) => instance.id === instanceId);
					setAppMode("code");
					setPreferredMode("code");
					if (project?.cwd) setCodeWorkspace(project.cwd);
					selectConversation(instanceId);
				}}
				onNewProjectSession={(workspace) => {
					setView("chat");
					setAppMode("code");
					setPreferredMode("code");
					setCodeWorkspace(workspace);
					clearRunningTools();
					void createConversation("code", workspace);
				}}
				onSelectProjectFolder={async () => {
					const ws = await desktopApi.selectWorkspace(selectedWorkspace);
					if (ws) {
						setView("chat");
						setAppMode("code");
						setPreferredMode("code");
						setCodeWorkspace(ws);
						clearRunningTools();
						void createConversation("code", ws);
					}
				}}
			/>
		);
	} else if (view === "activity") {
		pageContent = (
			<ActivitySurface
				cwd={selectedWorkspace ?? setup.workspace}
				gitStatus={gitStatus}
				loading={gitLoading}
				taskRuns={taskRuns}
				allTaskRuns={snapshot.runs}
				onRefresh={() => void loadGitStatus()}
				onClose={() => setView("today")}
			/>
		);
	} else if (view === "agent") {
		pageContent = (
			<AgentSurface
				safetyStatus={null}
				snapshot={snapshot}
				onClose={() => setView("today")}
				onNavigate={(next) => setView(next as View)}
			/>
		);
	}

	mainContent = (
		<ReferenceWorkspacePreview
			activeView={view}
			customContent={pageContent}
			projectInstances={conversationList.projects}
			chatInstances={conversations}
			selectedInstanceId={selectedInstanceId}
			conversation={conversation}
			conversationTitles={conversationTitles}
			workspaceSummary={workspaceSummary}
			runningTools={runningTools}
			taskRuns={snapshot.runs}
			toolDurations={toolDurations}
			turnProgress={turnProgress}
			todoState={todoState}
			optimisticMessage={
				optimisticMessage &&
				(optimisticMessage.instanceId === undefined || optimisticMessage.instanceId === selectedInstanceId)
					? optimisticMessage.message
					: undefined
			}
			memoryEntries={workspaceMemory}
			memoryCount={memoryMeta.projectCount ?? workspaceMemory.length}
			stats={conversationStats}
			providerBalance={providerBalance}
			modelOptions={conversationModels}
			visionFallback={visionFallback}
			loadingModels={loadingConversationModels}
			configuring={busy === "set-model" || busy === "set-thinking"}
			sending={busy === "send-message"}
			queuedFollowUp={selectedInstanceId ? queuedFollowUps[selectedInstanceId] : undefined}
			appMode={appMode}
			sidebarOpen={sidebarOpen}
			userProfile={userProfile}
			onOpenAccount={() => setAccountDialogOpen(true)}
			onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
			onCollapseSidebar={() => setSidebarOpen(false)}
			onSelectConversation={(instanceId) => {
				// 打开具体会话 → 进入对话面板（Today 已是 Agent OS 主屏，不再等同 Chat）
				setView("chat");
				setAppMode("chat");
				setPreferredMode("work");
				selectConversation(instanceId);
			}}
			onOpenProject={(instanceId) => {
				setView("chat");
				const project = snapshot.instances.find((instance) => instance.id === instanceId);
				setAppMode("code");
				setPreferredMode("code");
				if (project?.cwd) setCodeWorkspace(project.cwd);
				selectConversation(instanceId);
			}}
			onNewProjectSession={(workspace) => {
				setView("chat");
				setAppMode("code");
				setPreferredMode("code");
				setCodeWorkspace(workspace);
				clearRunningTools();
				void createConversation("code", workspace);
			}}
			onNewConversation={() => {
				setView("chat");
				setAppMode("chat");
				setPreferredMode("work");
				clearRunningTools();
				void createConversation("work", undefined);
			}}
			onOpenSettings={openSettings}
			onOpenShortcuts={() => setShowShortcutsDialog((prev) => !prev)}
			onSend={sendMessage}
			onSteer={steerMessage}
			onFollowUp={followUpMessage}
			onAbort={handleButtonAbort}
			onRenameConversation={(target) => {
				const inst = target ?? selectedAgentInstance;
				if (inst) setRenamingConversation(inst);
			}}
			onExportConversation={exportSelectedConversation}
			onDeleteConversation={(target) => {
				const inst = target ?? selectedAgentInstance;
				if (inst) setDeletingConversation(inst);
			}}
			onRemoveProject={(target) => {
				setRemovingProject(target);
			}}
			onRemember={(text) => rememberFromChat(text)}
			onCreateTaskFromChat={openTaskFromChat}
			onModelChange={(model) =>
				void updateConversationConfiguration("set-model", async (instanceId) => {
					const res = await desktopApi.setConversationModel(instanceId, model.provider, model.id);
					if (modelSupportsReasoning(model)) {
						const highest = getHighestThinkingLevel(model);
						await desktopApi.setConversationThinkingLevel(instanceId, highest).catch(() => {});
					}
					return {
						...res,
						model: {
							provider: model.provider,
							id: model.id,
							name: model.name,
							contextWindow: model.contextWindow,
							maxTokens: model.maxTokens,
							reasoning: modelSupportsReasoning(model),
						},
					} as ConversationState;
				})
			}
			onThinkingLevelChange={(level) =>
				void updateConversationConfiguration("set-thinking", (instanceId) =>
					desktopApi.setConversationThinkingLevel(instanceId, level),
				)
			}
			onAppModeChange={handleModeChange}
			slashCommands={conversationCommands}
			gitStatus={gitStatus}
			gitLoading={gitLoading}
			onRefreshGit={loadGitStatus}
			onOpenGit={() => setView("git")}
			onNavigate={(next) => setView(next)}
			onSwitchWorkspace={handleSwitchConversationWorkspace}
			prefillDraft={composerDraftRequest}
		/>
	);


	return (
		<FilePreviewContext.Provider value={filePreviewContextValue}>
			{extensionNotice && (
				<div className={`notice-banner ${extensionNotice.type}`} style={{ position: "fixed", top: 12, right: 24, zIndex: 9999, maxWidth: 460 }}>
					<Bell size={15} />
					<span>{extensionNotice.message}</span>
					<button
						className="icon-button quiet"
						title="关闭通知"
						aria-label="关闭通知"
						onClick={() => setExtensionNotice(undefined)}
					>
						<X size={15} />
					</button>
				</div>
			)}
			{error && (
				<div className="error-banner" style={{ position: "fixed", top: 12, right: 24, zIndex: 9999, maxWidth: 460 }}>
					<span>{error}</span>
					<button
						className="icon-button quiet"
						title="关闭错误"
						aria-label="关闭错误"
						onClick={() => setError(undefined)}
					>
						<X size={15} />
					</button>
				</div>
			)}
			{mainContent}

			{showCreateTask && (
				<CreateTaskDialog
					busy={busy === "create-task"}
					initialTitle={taskPrefill.title}
					initialPrompt={taskPrefill.prompt}
					initialCwd={selectedWorkspace ?? ""}
					onClose={() => {
						setShowCreateTask(false);
						setTaskPrefill({});
					}}
					onCreate={async (input) => {
						if (await perform("create-task", () => desktopApi.createTask(input))) {
							setShowCreateTask(false);
							setTaskPrefill({});
						}
					}}
				/>
			)}

			{quickSaveMemoryText !== null && (
				<QuickSaveMemoryDialog
					initialText={quickSaveMemoryText}
					workspace={selectedWorkspace}
					busy={busy === "write-memory"}
					onClose={() => setQuickSaveMemoryText(null)}
					onSave={async (entry) => {
						const cwd =
							(entry.scope === "project" ? selectedWorkspace : undefined) ||
							(await desktopApi.defaultWorkspace().catch(() => ""));
						if (
							await perform("write-memory", () =>
								desktopApi.writeMemoryEntry(
									cwd,
									entry.type,
									entry.key,
									entry.value,
									entry.body,
									entry.scope,
								),
							)
						) {
							await refreshMemory();
							setExtensionNotice({
								id: `mem-${Date.now()}`,
								type: "info",
								message: `已记入长期记忆 [${entry.scope === "global" ? "全局" : "项目"}]: ${entry.key}`,
							});
						}
					}}
				/>
			)}

			{renamingConversation && (
				<RenameConversationDialog
					conversation={renamingConversation}
					busy={busy === "rename-conversation"}
					onClose={() => setRenamingConversation(undefined)}
					onRename={renameSelectedConversation}
				/>
			)}

			{(editingProfile || accountDialogOpen) && (
				<AuthAccountDialog
					profile={userProfile}
					busy={busy === "save-profile"}
					onClose={() => {
						setEditingProfile(false);
						setAccountDialogOpen(false);
					}}
					onSaveLocalProfile={saveUserProfile}
					onProfileChanged={(updated) => setUserProfile((prev) => ({ ...prev, ...updated }))}
				/>
			)}

			{authDialog && (
				<ProviderAuthDialog
					auth={authDialog}
					busy={false}
					onClose={() => setAuthDialog(undefined)}
					onOpenUrl={(url) => {
						void desktopApi.openExternal(url).catch((caught: unknown) => {
							setError(caught instanceof Error ? caught.message : String(caught));
						});
					}}
					onDone={() => setAuthDialog(undefined)}
				/>
			)}

			{deletingConversation && (
				<DeleteConversationDialog
					conversation={deletingConversation}
					busy={busy === "delete-conversation"}
					onClose={() => setDeletingConversation(undefined)}
					onDelete={deleteSelectedConversation}
				/>
			)}

			{removingProject && (
				<DeleteProjectDialog
					target={removingProject}
					busy={busy === "remove-project"}
					onClose={() => setRemovingProject(undefined)}
					onDelete={removeSelectedProject}
				/>
			)}

			<ShortcutsDialog
				isOpen={showShortcutsDialog}
				onClose={() => setShowShortcutsDialog(false)}
			/>

			{activeConversationUiRequest && (
				<ConversationUiDialog
					key={activeConversationUiRequest.request.id}
					request={activeConversationUiRequest.request}
					busy={respondingConversationUiRequestId === activeConversationUiRequest.request.id}
					onRespond={respondToConversationUi}
				/>
			)}

			{previewFileRequest && (
				<FilePreviewDialog
					request={previewFileRequest}
					workspace={selectedWorkspace ?? codeWorkspace ?? setup.workspace}
					onClose={() => setPreviewFileRequest(null)}
				/>
			)}
		</FilePreviewContext.Provider>
	);
}
