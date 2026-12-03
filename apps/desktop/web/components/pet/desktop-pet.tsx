import { type DragEvent, type MouseEvent, type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../../api";
import { contentText, prepareDocumentAttachment, prepareImageAttachment, visibleMessageText } from "../../lib/helpers";
import { MarkdownText } from "../../lib/markdown";
import {
	detectInlineOptionChips,
	MessageInteractionContext,
	type MessageInteractionContextValue,
} from "../../lib/message-interactions";
import {
	buildAmbientSuggestions,
	extractClipboardUrl,
	formatAmbientContextForPrompt,
	isValidSessionId,
	summarizeAmbientSource,
	type AmbientSuggestion,
	type DesktopAmbientContext,
	type ProactiveAction,
	type ProactiveNudge,
} from "../../lib/ambient-context";
import { extractSpokenSubtitle, speakStageText, stopStageSpeech } from "../../lib/living-stage";
import type { ImageContent } from "../../types";
import { BrainCircuit, Check, ChevronRight, Copy, Eye, EyeOff, ExternalLink, RefreshCw, Save, Send, Sparkles, Square, X, Zap } from "../icons";
import "./desktop-pet.css";

export type PetStatus =
	| "idle"
	| "greeting"
	| "thinking"
	| "reading"
	| "working"
	| "done"
	| "surprised"
	| "sleepy";

interface PetStatePayload {
	status?: PetStatus;
	ambientPose?: PetStatus;
	label?: string;
	murmur?: string;
	expanded?: boolean;
	instanceId?: string;
	ambientContext?: DesktopAmbientContext;
	proactiveNudge?: ProactiveNudge | null;
	proactiveEnabled?: boolean;
	proactiveSnoozeUntil?: number;
	visualPerceptionEnabled?: boolean;
	screenPermissionGranted?: boolean;
	ambientRadar?: string;
}

const POSE_SPRITES: Record<PetStatus, string> = {
	idle: "./aether-pet-idle.png",
	greeting: "./aether-pet-greeting.png",
	thinking: "./aether-pet-thinking.png",
	reading: "./aether-pet-reading.png",
	working: "./aether-pet-working.png",
	done: "./aether-pet-done.png",
	surprised: "./aether-pet-surprised.png",
	sleepy: "./aether-pet-sleepy.png",
};

const POSE_ORDER: PetStatus[] = [
	"idle",
	"greeting",
	"thinking",
	"reading",
	"working",
	"done",
	"surprised",
	"sleepy",
];

const POKE_POSES: PetStatus[] = ["done", "greeting", "surprised", "reading"];

function getAetherBridge() {
	return (window as unknown as {
		aether?: {
			platform?: string;
			onPetState?: (handler: (payload: PetStatePayload) => void) => () => void;
			onThemeSync?: (handler: (theme: string) => void) => () => void;
			onConversationEvent?: (handler: (payload: { instanceId?: string; event?: Record<string, unknown> }) => void) => () => void;
			onSelectConversation?: (handler: (instanceId: string) => void) => () => void;
			emitSelectConversation?: (instanceId: string) => void;
			invoke?: (channel: string, args?: unknown) => Promise<unknown>;
		};
	}).aether;
}

/** Label that identifies the pet window's own durable conversation. */
const COMPANION_SESSION_LABEL = "小窗对话";

export function DesktopPet() {
	const [agentStatus, setAgentStatus] = useState<PetStatus>("idle");
	const [overridePose, setOverridePose] = useState<PetStatus | null>("greeting");
	const [statusLabel, setStatusLabel] = useState<string>("");
	const interactiveHoverRef = useRef(false);
	useEffect(() => {
		const bridge = getAetherBridge();
		if (bridge?.platform !== "macos" && bridge?.platform !== "windows") return;
		let ignoring = true;
		const setIgnoring = (ignore: boolean) => {
			if (ignore === ignoring) return;
			ignoring = ignore;
			void bridge.invoke?.("set_pet_mouse_passthrough", { ignore }).catch(() => undefined);
		};
		const move = (event: globalThis.MouseEvent) => {
			if (event.buttons) return;
			const target = document.elementFromPoint(event.clientX, event.clientY);
			interactiveHoverRef.current = Boolean(target?.closest(".aether-pet-sprite-stack, .aether-pet-pill.is-visible, .aether-proactive-card, .aether-companion-card"));
			setIgnoring(!interactiveHoverRef.current);
		};
		const leave = () => {
			interactiveHoverRef.current = false;
			setIgnoring(true);
			// Hand the keyboard back to whatever the user moved on to, so a stray Escape or
			// ⌥Space keeps going there instead of collapsing the card they are still reading.
			if (expandedRef.current) void bridge.invoke?.("pet_release_keyboard_focus").catch(() => undefined);
		};
		document.addEventListener("mousemove", move);
		document.documentElement.addEventListener("mouseleave", leave);
		return () => {
			document.removeEventListener("mousemove", move);
			document.documentElement.removeEventListener("mouseleave", leave);
			setIgnoring(true);
		};
	}, []);
	const [liveMurmur, setLiveMurmur] = useState<string>("");
	const [hovered, setHovered] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [dragOverFile, setDragOverFile] = useState(false);

	// Pillar 3: Windowless Ambient Desktop Companion + Real macOS Perception
	const [expanded, setExpanded] = useState(false);
	const [assistantName, setAssistantName] = useState("Sakurana");
	const [sessionId, setSessionId] = useState<string | null>(null);
	const [replyText, setReplyText] = useState<string>("");
	const [lastPrompt, setLastPrompt] = useState<string>("");
	const [draft, setDraft] = useState<string>("");
	const [droppedHint, setDroppedHint] = useState<{ name: string; contentBlock?: string; image?: ImageContent } | null>(null);
	const [isStreaming, setIsStreaming] = useState(false);
	const [sending, setSending] = useState(false);
	const [voiceEnabled, setVoiceEnabled] = useState(false);
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	// Real macOS perception + Proactive AI state
	const [ambient, setAmbient] = useState<DesktopAmbientContext | null>(null);
	const [attachAppContext, setAttachAppContext] = useState(true);
	const [attachClipboard, setAttachClipboard] = useState(false);
	const [screenShot, setScreenShot] = useState<{ mimeType: string; data: string; previewUrl: string } | null>(null);
	const [capturingScreen, setCapturingScreen] = useState(false);

	const [proactiveEnabled, setProactiveEnabled] = useState(true);
	const [proactiveSnoozeUntil, setProactiveSnoozeUntil] = useState(0);
	const [visualPerceptionEnabled, setVisualPerceptionEnabled] = useState(true);
	const [screenPermissionGranted, setScreenPermissionGranted] = useState(false);
	const [ambientRadar, setAmbientRadar] = useState("");
	const [proactiveNudge, setProactiveNudge] = useState<ProactiveNudge | null>(null);
	const [inlineInsight, setInlineInsight] = useState<ProactiveNudge | null>(null);
	const [nudgeHovered, setNudgeHovered] = useState(false);
	const [nudgeRemainingMs, setNudgeRemainingMs] = useState(0);
	const [scanningProactive, setScanningProactive] = useState(false);
	const [copiedNudgeId, setCopiedNudgeId] = useState<string | null>(null);
	const [savedMemoryNudgeId, setSavedMemoryNudgeId] = useState<string | null>(null);
	const [savingMemoryNudgeId, setSavingMemoryNudgeId] = useState<string | null>(null);

	const doneTimerRef = useRef<number | undefined>(undefined);
	const overrideTimerRef = useRef<number | undefined>(undefined);
	const pokeIndexRef = useRef(0);
	const lastActivityRef = useRef(Date.now());
	const inputRef = useRef<HTMLInputElement | null>(null);
	const sessionIdRef = useRef<string | null>(null);
	sessionIdRef.current = sessionId;
	const expandedRef = useRef(false);
	expandedRef.current = expanded;
	const voiceEnabledRef = useRef(false);
	voiceEnabledRef.current = voiceEnabled;
	const dragRef = useRef<{ active: boolean; moved: boolean; lastX: number; lastY: number }>({
		active: false,
		moved: false,
		lastX: 0,
		lastY: 0,
	});

	const scheduleOverrideClear = (ms: number) => {
		if (overrideTimerRef.current !== undefined) window.clearTimeout(overrideTimerRef.current);
		overrideTimerRef.current = window.setTimeout(() => {
			setOverridePose(null);
			overrideTimerRef.current = undefined;
		}, ms);
	};

	const attachmentDefaultsInitialized = useRef(false);
	const applyAmbientContext = useCallback((ctx: DesktopAmbientContext | null | undefined) => {
		if (!ctx) return;
		setAmbient(ctx);
		if (attachmentDefaultsInitialized.current) return;
		attachmentDefaultsInitialized.current = true;
		setAttachAppContext(!ctx.isSelf);
		// Auto-arm clipboard when it looks like a high-signal error, foreign passage, or URL
		setAttachClipboard(
			Boolean(
				ctx.clipboardText
					&& (ctx.clipboardKind === "error" || ctx.clipboardKind === "url" || ctx.clipboardKind === "foreign"),
			),
		);
	}, []);

	const companionSessionRef = useRef<string | null>(null);
	const perceptionSessionRef = useRef<string | null>(null);

	// The pet owns its sessions. The main window's active conversation is never read or
	// written here, so the user's chat is neither polluted nor mirrored into the bubble.
	const refreshCompanionContext = useCallback(async () => {
		try {
			const ctx = await getAetherBridge()?.invoke?.("get_pet_companion_context") as
				| {
						ambientContext?: DesktopAmbientContext | null;
						proactiveEnabled?: boolean;
						proactiveSnoozeUntil?: number;
						visualPerceptionEnabled?: boolean;
						screenPermissionGranted?: boolean;
						proactiveNudge?: ProactiveNudge | null;
						ambientRadar?: string;
				  }
				| undefined;
			if (ctx?.ambientContext) applyAmbientContext(ctx.ambientContext);
			if (typeof ctx?.proactiveEnabled === "boolean") setProactiveEnabled(ctx.proactiveEnabled);
			if (typeof ctx?.proactiveSnoozeUntil === "number") setProactiveSnoozeUntil(ctx.proactiveSnoozeUntil);
			if (typeof ctx?.visualPerceptionEnabled === "boolean") setVisualPerceptionEnabled(ctx.visualPerceptionEnabled);
			if (typeof ctx?.screenPermissionGranted === "boolean") setScreenPermissionGranted(ctx.screenPermissionGranted);
			if (typeof ctx?.ambientRadar === "string") setAmbientRadar(ctx.ambientRadar);
			if (ctx?.proactiveNudge && !expandedRef.current) {
				setProactiveNudge(ctx.proactiveNudge);
				setNudgeRemainingMs(Math.max(6_000, ctx.proactiveNudge.expiresAt - Date.now()));
			}
		} catch { /* the main process may not be ready yet */ }
	}, [applyAmbientContext]);

	/** Find the pet's own long-lived conversation; never falls back to a user session. */
	const resolveCompanionSessionId = useCallback(async (): Promise<string | null> => {
		if (isValidSessionId(companionSessionRef.current)) return companionSessionRef.current;
		try {
			const snap = await desktopApi.getSnapshot({ includeStopped: true });
			const match = [...(snap.instances ?? [])]
				.filter((inst) => isValidSessionId(inst?.id) && inst.label === COMPANION_SESSION_LABEL)
				.sort((a, b) =>
					String(b.lastSeenAt ?? b.createdAt ?? "").localeCompare(String(a.lastSeenAt ?? a.createdAt ?? "")),
				)[0];
			if (match) {
				companionSessionRef.current = match.id;
				return match.id;
			}
		} catch { /* ignore */ }
		return null;
	}, []);

	const ensureCompanionSession = useCallback(async (forceNew = false): Promise<string> => {
		if (!forceNew) {
			const existing = await resolveCompanionSessionId();
			if (isValidSessionId(existing)) {
				sessionIdRef.current = existing;
				setSessionId(existing);
				return existing;
			}
		}
		companionSessionRef.current = null;
		const created = await desktopApi.createConversation({ mode: "work", label: COMPANION_SESSION_LABEL, pet: true });
		companionSessionRef.current = created.id;
		sessionIdRef.current = created.id;
		setSessionId(created.id);
		return created.id;
	}, [resolveCompanionSessionId]);

	/** Perception prompts ("智能感知") get a throwaway session that dies with its answer. */
	const disposePerceptionSession = useCallback(async () => {
		const id = perceptionSessionRef.current;
		perceptionSessionRef.current = null;
		if (!isValidSessionId(id)) return;
		if (sessionIdRef.current === id) {
			sessionIdRef.current = null;
			setSessionId(companionSessionRef.current);
		}
		// The daemon emits `agent_settled` before it unregisters the finished turn, so the
		// first delete can be refused as "still running"; retry briefly instead of leaking
		// the throwaway thread. Daemon startup prunes anything a crash leaves behind.
		for (const delayMs of [0, 400, 1_200]) {
			if (delayMs) await new Promise((resolve) => window.setTimeout(resolve, delayMs));
			try {
				await desktopApi.deleteConversation(id);
				return;
			} catch { /* the finished turn is still registered; try again shortly */ }
		}
	}, []);

	const ensurePerceptionSession = useCallback(async (forceNew = false): Promise<string> => {
		const existing = perceptionSessionRef.current;
		if (!forceNew && isValidSessionId(existing)) {
			sessionIdRef.current = existing;
			setSessionId(existing);
			return existing;
		}
		if (isValidSessionId(existing)) {
			// The cached id was deleted or the daemon restarted: drop it before rebuilding.
			perceptionSessionRef.current = null;
			if (sessionIdRef.current === existing) {
				sessionIdRef.current = null;
				setSessionId(companionSessionRef.current);
			}
			void desktopApi.deleteConversation(existing).catch(() => undefined);
		}
		const created = await desktopApi.createConversation({ mode: "work", label: "感知会话", ephemeral: true });
		perceptionSessionRef.current = created.id;
		sessionIdRef.current = created.id;
		setSessionId(created.id);
		return created.id;
	}, []);

	const sessionLoadGeneration = useRef(0);
	const loadSessionLatest = useCallback(async (preferredId?: string | null) => {
		const generation = ++sessionLoadGeneration.current;
		try {
			void refreshCompanionContext();
			const targetId = isValidSessionId(preferredId) ? preferredId : await resolveCompanionSessionId();
			if (generation !== sessionLoadGeneration.current || !isValidSessionId(targetId)) return;
			setSessionId(targetId);
			const conv = await desktopApi.getConversation(targetId);
			if (generation !== sessionLoadGeneration.current) return;
			const msgs = conv?.messages ?? [];
			let latestAssistant = "";
			let latestUser = "";
			for (let i = msgs.length - 1; i >= 0; i--) {
				const m = msgs[i];
				if (!latestAssistant && m?.role === "assistant") {
					const t = visibleMessageText(contentText(m.content));
					if (t) latestAssistant = t;
				}
				if (!latestUser && m?.role === "user") {
					const t = visibleMessageText(contentText(m.content));
					if (t) latestUser = t;
				}
				if (latestAssistant && latestUser) break;
			}
			setReplyText(latestAssistant);
			setLastPrompt(latestUser);
			setIsStreaming(Boolean(conv?.state?.isStreaming));
		} catch (caught) {
			const msg = caught instanceof Error ? caught.message : String(caught);
			if (generation === sessionLoadGeneration.current && /unknown session/i.test(msg)) {
				setSessionId(null);
			}
		}
	}, [refreshCompanionContext, resolveCompanionSessionId]);

	const refreshAmbientContext = useCallback(async (forceRefresh = false) => {
		try {
			const ctx = await getAetherBridge()?.invoke?.("get_pet_ambient_context", { refresh: forceRefresh }) as
				| DesktopAmbientContext
				| undefined;
			if (ctx) applyAmbientContext(ctx);
		} catch { /* ignore */ }
	}, [applyAmbientContext]);

	const toggleExpanded = useCallback((next: boolean, opts?: { preserveAmbient?: boolean }) => {
		setExpanded(next);
		if (next) setProactiveNudge(null);
		void getAetherBridge()?.invoke?.("set_pet_expanded", {
			expanded: next,
			preserveAmbient: opts?.preserveAmbient === true,
		});
		if (next) {
			setErrorMsg(null);
			void loadSessionLatest();
			if (!opts?.preserveAmbient) void refreshAmbientContext(false);
			window.setTimeout(() => inputRef.current?.focus(), 80);
		} else {
			stopStageSpeech();
		}
	}, [loadSessionLatest, refreshAmbientContext]);

	useEffect(() => {
		scheduleOverrideClear(3600);
		void desktopApi.getUserProfile().then((profile) => {
			if (profile?.assistantName?.trim()) setAssistantName(profile.assistantName.trim());
		}).catch(() => {});
		void getAetherBridge()?.invoke?.("get_proactive_status").then((raw) => {
			const st = raw as {
				enabled?: boolean;
				snoozeUntil?: number;
				visualPerceptionEnabled?: boolean;
				screenPermissionGranted?: boolean;
				currentNudge?: ProactiveNudge | null;
				ambientRadar?: string;
			} | undefined;
			if (!st) return;
			if (typeof st.enabled === "boolean") setProactiveEnabled(st.enabled);
			if (typeof st.snoozeUntil === "number") setProactiveSnoozeUntil(st.snoozeUntil);
			if (typeof st.visualPerceptionEnabled === "boolean") setVisualPerceptionEnabled(st.visualPerceptionEnabled);
			if (typeof st.screenPermissionGranted === "boolean") setScreenPermissionGranted(st.screenPermissionGranted);
			if (typeof st.ambientRadar === "string") setAmbientRadar(st.ambientRadar);
			if (st.currentNudge && !expandedRef.current) {
				setProactiveNudge(st.currentNudge);
				setNudgeRemainingMs(Math.max(8_000, st.currentNudge.expiresAt - Date.now()));
			}
		}).catch(() => {});
		return () => {
			if (overrideTimerRef.current !== undefined) window.clearTimeout(overrideTimerRef.current);
			stopStageSpeech();
		};
	}, []);

	// Subscribe to Electron pet state, active conversation selection, and live conversation stream
	useEffect(() => {
		const aether = getAetherBridge();

		const unsubState = aether?.onPetState?.((payload) => {
			if (!payload) return;
			if (isValidSessionId(payload.instanceId)) {
				setSessionId(payload.instanceId);
			}
			if (payload.ambientContext) {
				applyAmbientContext(payload.ambientContext);
			}
			if (typeof payload.proactiveEnabled === "boolean") {
				setProactiveEnabled(payload.proactiveEnabled);
			}
			if (typeof payload.proactiveSnoozeUntil === "number") {
				setProactiveSnoozeUntil(payload.proactiveSnoozeUntil);
			}
			if (typeof payload.visualPerceptionEnabled === "boolean") {
				setVisualPerceptionEnabled(payload.visualPerceptionEnabled);
			}
			if (typeof payload.screenPermissionGranted === "boolean") {
				setScreenPermissionGranted(payload.screenPermissionGranted);
			}
			if (typeof payload.ambientRadar === "string") {
				setAmbientRadar(payload.ambientRadar);
			}
			if ("proactiveNudge" in payload) {
				const incoming = payload.proactiveNudge ?? null;
				if (incoming && expandedRef.current) {
					setInlineInsight(incoming);
					setProactiveNudge(null);
				} else {
					setProactiveNudge((prev) => {
						const isInPlaceUpgrade = Boolean(prev && incoming && prev.id === incoming.id);
						if (incoming) {
							setNudgeRemainingMs(
								isInPlaceUpgrade
									? Math.max(18_000, incoming.expiresAt - Date.now())
									: Math.max(12_000, incoming.expiresAt - Date.now()),
							);
							if (voiceEnabledRef.current && (!isInPlaceUpgrade || incoming.source === "ai")) {
								speakStageText(incoming.whisper);
							}
						}
						return incoming;
					});
				}
			}
			if (typeof payload.ambientPose === "string") {
				lastActivityRef.current = Date.now();
				setOverridePose(payload.ambientPose as PetStatus);
				scheduleOverrideClear(3600);
			}
			if (typeof payload.expanded === "boolean") {
				setExpanded(payload.expanded);
				if (payload.expanded) {
					setProactiveNudge(null);
					setErrorMsg(null);
					void loadSessionLatest(isValidSessionId(payload.instanceId) ? payload.instanceId : undefined);
					if (!payload.ambientContext) void refreshAmbientContext(false);
					window.setTimeout(() => inputRef.current?.focus(), 80);
				}
			}
			if (typeof payload.label === "string") setStatusLabel(payload.label);
			if (typeof payload.murmur === "string") setLiveMurmur(payload.murmur);
			if (typeof payload.status === "string") {
				const nextStatus = payload.status as PetStatus;
				lastActivityRef.current = Date.now();
				setOverridePose(null);
				if (overrideTimerRef.current !== undefined) {
					window.clearTimeout(overrideTimerRef.current);
					overrideTimerRef.current = undefined;
				}
				if (doneTimerRef.current !== undefined) {
					window.clearTimeout(doneTimerRef.current);
					doneTimerRef.current = undefined;
				}
				setAgentStatus(nextStatus);
				if (nextStatus === "thinking" || nextStatus === "reading" || nextStatus === "working") {
					setIsStreaming(true);
				} else if (nextStatus === "done" || nextStatus === "surprised" || nextStatus === "idle") {
					setIsStreaming(false);
				}
				if (nextStatus === "done" || nextStatus === "surprised") {
					doneTimerRef.current = window.setTimeout(() => {
						setAgentStatus("idle");
						setLiveMurmur("");
						setStatusLabel("");
						doneTimerRef.current = undefined;
					}, 5200);
				}
			}
		});

		const unsubSelect = aether?.onSelectConversation?.((id) => {
			if (isValidSessionId(id)) {
				setSessionId(id);
				void loadSessionLatest(id);
			}
		});

		const unsubConv = aether?.onConversationEvent?.((payload) => {
			const instId = payload?.instanceId;
			const event = payload?.event;
			if (!event || typeof event !== "object") return;
			// Ignore wildcard "*" runtime events — never treat "*" as a chat session!
			if (!isValidSessionId(instId)) return;
			// Only the session the bubble is showing: adopting foreign ids would mirror the
			// user's own conversation into the pet.
			if (!isValidSessionId(sessionIdRef.current) || instId !== sessionIdRef.current) return;

			const type = typeof event.type === "string" ? event.type : "";
			if (type === "turn_start" || type === "agent_start") {
				setIsStreaming(true);
				setErrorMsg(null);
			} else if (type === "message_update") {
				const am = event.assistantMessageEvent as Record<string, unknown> | undefined;
				const amType = typeof am?.type === "string" ? am.type : "";
				if (amType === "text_start") {
					setReplyText("");
					setIsStreaming(true);
				} else if (amType === "text_delta" && typeof am?.delta === "string") {
					setIsStreaming(true);
					setReplyText((prev) => prev + am.delta);
				} else if ((amType === "thinking_delta" || amType === "reasoning_delta") && typeof am?.delta === "string") {
					const chunk = am.delta.replace(/\s+/g, " ").trim();
					if (chunk.length > 2) {
						setLiveMurmur((prev) => `${prev}${chunk}`.slice(-72));
					}
				}
			} else if (type === "provider_retry_status") {
				if (event.recovered === true) {
					setLiveMurmur("连接已恢复，继续回复中…");
				} else {
					setIsStreaming(true);
					const msg = typeof event.message === "string" ? event.message : "模型限流自动重试中…";
					setLiveMurmur(msg);
				}
			} else if (type === "pi_runtime_diagnostics") {
				const list = Array.isArray(event.diagnostics) ? (event.diagnostics as Array<{ type?: string; message?: string }>) : [];
				const warn = list.find((d) => (d.type === "error" || d.type === "warning") && typeof d.message === "string");
				if (warn?.message) setLiveMurmur(warn.message.slice(0, 68));
			} else if (type === "pi_session_notice") {
				if (event.severity === "warning" && typeof event.message === "string" && event.message.trim()) {
					setLiveMurmur(event.message.trim().slice(0, 68));
				}
			} else if (
				type === "agent_settled" ||
				type === "agent_end" ||
				(type === "turn_end" && ["succeeded", "failed", "cancelled", "interrupted"].includes(String(event.status)))
			) {
				setIsStreaming(false);
				if (instId === perceptionSessionRef.current) {
					// One prompt per perception session: destroy the thread as soon as it answers.
					// The reply stays in `replyText`, so the bubble keeps what the user just read.
					void disposePerceptionSession();
				} else {
					void loadSessionLatest(instId);
				}
			} else if (type === "send_error" || type === "error" || type === "pi_error") {
				setIsStreaming(false);
				const msg = typeof event.message === "string" ? event.message : typeof event.error === "string" ? event.error : "发送失败";
				setErrorMsg(msg);
			}
		});

		// Theme synchronization is owned by initTheme(), including system mode and flavor. 

		// Restore the pet's own last exchange so the small window reopens where it left off.
		void loadSessionLatest();
		void aether?.invoke?.("pet_renderer_ready").catch(() => undefined);
		return () => {
			unsubState?.();
			unsubSelect?.();
			unsubConv?.();
			if (doneTimerRef.current !== undefined) window.clearTimeout(doneTimerRef.current);
			void disposePerceptionSession();
		};
	}, [applyAmbientContext, disposePerceptionSession, loadSessionLatest, refreshAmbientContext]);

	// Voice narration when enabled and turn settles in expanded mode
	const lastSpokenRef = useRef("");
	useEffect(() => {
		if (!voiceEnabled || !expanded || isStreaming || !replyText) return;
		const spoken = extractSpokenSubtitle(replyText, 120);
		if (!spoken || spoken === lastSpokenRef.current) return;
		lastSpokenRef.current = spoken;
		speakStageText(spoken);
	}, [voiceEnabled, expanded, isStreaming, replyText]);

	// Escape collapses the ambient companion cleanly
	useEffect(() => {
		if (!expanded) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				// Only a pointer that is actually on the small window counts as intent: the HUD
				// keeps keyboard focus after the cursor leaves, and an Escape aimed at another app
				// used to close the card mid-read.
				if (!interactiveHoverRef.current) return;
				e.preventDefault();
				toggleExpanded(false);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [expanded, toggleExpanded]);

	// Hover-paused auto-dismiss countdown for floating proactive nudge bubble
	useEffect(() => {
		if (!proactiveNudge || expanded) return;
		const tick = window.setInterval(() => {
			if (nudgeHovered) return;
			setNudgeRemainingMs((prev) => {
				const next = prev - 250;
				if (next <= 0) {
					const expiredId = proactiveNudge.id;
					setProactiveNudge(null);
					void getAetherBridge()?.invoke?.("dismiss_proactive_nudge", { id: expiredId, autoExpired: true });
					return 0;
				}
				return next;
			});
		}, 250);
		return () => window.clearInterval(tick);
	}, [proactiveNudge, expanded, nudgeHovered]);

	// Autonomous idle life when collapsed (low-frequency, pauses when hidden or already sleepy)
	useEffect(() => {
		const interval = window.setInterval(() => {
			if (document.hidden) return;
			if (agentStatus !== "idle" || hovered || expanded || proactiveNudge) return;
			const quietMs = Date.now() - lastActivityRef.current;
			if (quietMs >= 90_000) {
				setOverridePose((prev) => (prev === "sleepy" ? prev : "sleepy"));
				return;
			}
			if (Math.random() < 0.3) {
				const spontaneous: PetStatus[] = ["greeting", "reading", "thinking"];
				const pick = spontaneous[Math.floor(Math.random() * spontaneous.length)]!;
				setOverridePose(pick);
				scheduleOverrideClear(3400);
			}
		}, 30_000);
		return () => window.clearInterval(interval);
	}, [agentStatus, hovered, expanded, proactiveNudge]);

	const captureScreenNow = useCallback(async (): Promise<{ mimeType: string; data: string; previewUrl: string } | null> => {
		setCapturingScreen(true);
		setErrorMsg(null);
		try {
			const res = await getAetherBridge()?.invoke?.("capture_ambient_screen") as
				| { mimeType?: string; data?: string; previewUrl?: string; error?: string }
				| undefined;
			if (res?.data && res.mimeType && res.previewUrl) {
				const shot = { mimeType: res.mimeType, data: res.data, previewUrl: res.previewUrl };
				setScreenShot(shot);
				return shot;
			}
			if (res?.error) setErrorMsg(res.error);
			return null;
		} catch (caught) {
			setErrorMsg(caught instanceof Error ? caught.message : String(caught));
			return null;
		} finally {
			setCapturingScreen(false);
		}
	}, []);

	const sendCompanionPrompt = useCallback(
		async (
			rawText: string,
			opts?: {
				mode?: "auto" | "steer";
				extraImages?: ImageContent[];
				forceClipboard?: boolean;
				forceAppContext?: boolean;
				skipAmbient?: boolean;
				overrideAmbient?: DesktopAmbientContext | null;
				/** Set for perception dispatches: one throwaway thread instead of the pet's own chat. */
				perception?: boolean;
			},
		) => {
			const trimmed = rawText.trim();
			const images: ImageContent[] = [...(opts?.extraImages ?? [])];
			if (screenShot) {
				images.push({ type: "image", mimeType: screenShot.mimeType, data: screenShot.data });
			}
			if (droppedHint?.image) {
				images.push(droppedHint.image);
			}

			if (!trimmed && !droppedHint && images.length === 0) return;

			const effectiveAmbient = opts?.overrideAmbient !== undefined ? opts.overrideAmbient : ambient;
			const contextPrefix = opts?.skipAmbient
				? ""
				: formatAmbientContextForPrompt(effectiveAmbient, {
						includeApp: Boolean(opts?.forceAppContext ?? attachAppContext),
						includeClipboard: Boolean(opts?.forceClipboard || attachClipboard),
					});

			const userBody = droppedHint?.contentBlock
				? `${trimmed || `请帮我看看这个文件（${droppedHint.name}）`}\n\n${droppedHint.contentBlock}`
				: trimmed || "请帮我看看附带的画面。";

			const outgoing = contextPrefix ? `${contextPrefix}\n\n${userBody}` : userBody;

			setSending(true);
			setErrorMsg(null);
			setInlineInsight(null);
			setDraft("");
			setDroppedHint(null);
			setScreenShot(null);
			setLastPrompt(trimmed || (images.length > 0 ? "看当前屏幕画面" : `分析 ${droppedHint?.name}`));
			lastActivityRef.current = Date.now();

			const dispatchToSession = async (targetId: string) => {
				if (isStreaming || opts?.mode === "steer") {
					setOverridePose("surprised");
					scheduleOverrideClear(1600);
					setLiveMurmur("收到插话！马上转向～");
					await desktopApi.steerConversation(targetId, outgoing, images);
				} else {
					setReplyText("");
					setIsStreaming(true);
					setAgentStatus("thinking");
					setLiveMurmur("收到，马上帮你看…");
					await desktopApi.sendMessage(
						targetId,
						outgoing,
						images,
						`pet-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					);
				}
			};

			try {
				const targetId = opts?.perception ? await ensurePerceptionSession(false) : await ensureCompanionSession();
				try {
					await dispatchToSession(targetId);
				} catch (firstErr) {
					const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
					// Auto-recover if cached session was deleted/invalid
					if (/unknown session/i.test(msg)) {
						setSessionId(null);
						const freshId = opts?.perception ? await ensurePerceptionSession(true) : await ensureCompanionSession(true);
						await dispatchToSession(freshId);
					} else {
						throw firstErr;
					}
				}
			} catch (caught) {
				setErrorMsg(caught instanceof Error ? caught.message : String(caught));
				setIsStreaming(false);
			} finally {
				setSending(false);
			}
		},
		[ambient, attachAppContext, attachClipboard, droppedHint, ensureCompanionSession, ensurePerceptionSession, isStreaming, screenShot],
	);

	const runAmbientSuggestion = useCallback(async (suggestion: AmbientSuggestion) => {
		if (suggestion.kind === "open_url" || suggestion.kind === "activate_app") {
			await getAetherBridge()?.invoke?.("execute_proactive_native_action", {
				kind: suggestion.kind,
				url: suggestion.url,
				appName: suggestion.appName,
				bundleId: suggestion.bundleId,
				triggerKind: suggestion.kind === "open_url" ? "clipboard_url" : "social_notification",
			});
			return;
		}
		const extraImages: ImageContent[] = [];
		if (suggestion.attachScreen) {
			const shot = screenShot ?? (await captureScreenNow());
			if (!shot) return;
			if (!screenShot) {
				extraImages.push({ type: "image", mimeType: shot.mimeType, data: shot.data });
			}
		}
		if (suggestion.attachClipboardImage) {
			try {
				const clipImg = await getAetherBridge()?.invoke?.("read_clipboard_image") as
					| { mimeType: string; data: string }
					| null
					| undefined;
				if (clipImg?.data) {
					extraImages.push({ type: "image", mimeType: clipImg.mimeType, data: clipImg.data });
				}
			} catch { /* ignore */ }
		}
		await sendCompanionPrompt(suggestion.prompt, {
			extraImages,
			forceClipboard: suggestion.attachClipboard,
			perception: true,
		});
	}, [captureScreenNow, screenShot, sendCompanionPrompt]);

	const dismissProactiveNudge = useCallback((id?: string) => {
		setProactiveNudge(null);
		setNudgeHovered(false);
		void getAetherBridge()?.invoke?.("dismiss_proactive_nudge", { id, accepted: false });
	}, []);

	const snoozeProactive = useCallback(async (minutes = 30) => {
		setProactiveNudge(null);
		setNudgeHovered(false);
		try {
			const res = await getAetherBridge()?.invoke?.("snooze_proactive", { minutes }) as { snoozeUntil?: number } | undefined;
			if (typeof res?.snoozeUntil === "number") setProactiveSnoozeUntil(res.snoozeUntil);
		} catch { /* ignore */ }
	}, []);

	const toggleProactiveEnabled = useCallback(async () => {
		const isCurrentlySnoozed = proactiveSnoozeUntil > Date.now();
		if (isCurrentlySnoozed) {
			await snoozeProactive(0);
			return;
		}
		const next = !proactiveEnabled;
		setProactiveEnabled(next);
		try {
			await getAetherBridge()?.invoke?.("set_proactive_enabled", { enabled: next });
		} catch { /* ignore */ }
	}, [proactiveEnabled, proactiveSnoozeUntil, snoozeProactive]);

	const toggleVisualPerception = useCallback(async () => {
		const next = !visualPerceptionEnabled;
		setVisualPerceptionEnabled(next);
		try {
			const res = await getAetherBridge()?.invoke?.("set_visual_perception_enabled", { enabled: next }) as
				| { visualPerceptionEnabled?: boolean; screenPermissionGranted?: boolean }
				| undefined;
			if (typeof res?.visualPerceptionEnabled === "boolean") setVisualPerceptionEnabled(res.visualPerceptionEnabled);
			if (typeof res?.screenPermissionGranted === "boolean") setScreenPermissionGranted(res.screenPermissionGranted);
		} catch { /* ignore */ }
	}, [visualPerceptionEnabled]);

	const copyProactiveDeliverable = useCallback(async (nudge: ProactiveNudge) => {
		if (!nudge.copyText) return;
		try {
			await getAetherBridge()?.invoke?.("copy_proactive_text", { text: nudge.copyText });
			setCopiedNudgeId(nudge.id);
			setNudgeRemainingMs((prev) => Math.max(prev, 6_000));
			window.setTimeout(() => {
				setCopiedNudgeId((cur) => (cur === nudge.id ? null : cur));
			}, 1_800);
		} catch { /* ignore */ }
	}, []);

	const saveProactiveMemory = useCallback(async (nudge: ProactiveNudge) => {
		const content = nudge.saveMemoryText?.trim();
		if (!content || savingMemoryNudgeId === nudge.id || savedMemoryNudgeId === nudge.id) return;
		setSavingMemoryNudgeId(nudge.id);
		try {
			let host: string | undefined;
			if (nudge.ambientContext?.browserUrl) {
				try {
					host = new URL(nudge.ambientContext.browserUrl).hostname.replace(/^www\./, "");
				} catch { /* ignore */ }
			}
			await desktopApi.recordProactiveHabitMemory({
				content,
				category: "experience",
				appName: nudge.ambientContext?.appName && !nudge.ambientContext.isSelf ? nudge.ambientContext.appName : undefined,
				host,
				tags: ["proactive", nudge.triggerKind],
			});
			void getAetherBridge()?.invoke?.("record_proactive_feedback", {
				triggerKind: nudge.triggerKind,
				outcome: "accepted",
			});
			setSavedMemoryNudgeId(nudge.id);
			setNudgeRemainingMs((prev) => Math.max(prev, 6_000));
		} catch (caught) {
			setErrorMsg(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setSavingMemoryNudgeId((cur) => (cur === nudge.id ? null : cur));
		}
	}, [savedMemoryNudgeId, savingMemoryNudgeId]);

	const triggerProactiveNow = useCallback(async () => {
		setScanningProactive(true);
		setErrorMsg(null);
		try {
			const res = await getAetherBridge()?.invoke?.("trigger_proactive_now", { forceRetryPermissions: true }) as
				| { shouldNudge?: boolean; nudge?: ProactiveNudge }
				| undefined;
			if (res?.shouldNudge && res.nudge) {
				if (res.nudge.ambientContext) applyAmbientContext(res.nudge.ambientContext);
				if (expandedRef.current) setInlineInsight(res.nudge);
				else {
					setProactiveNudge(res.nudge);
					setNudgeRemainingMs(24_000);
				}
			}
		} catch (caught) {
			setErrorMsg(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setScanningProactive(false);
		}
	}, [applyAmbientContext]);

	const executeProactiveAction = useCallback(async (action: ProactiveAction, nudge: ProactiveNudge) => {
		const capturedCtx = nudge.ambientContext ?? ambient;
		setProactiveNudge(null);
		setInlineInsight(null);
		setNudgeHovered(false);

		// Direct native actions (open URL in browser, switch to social app) execute immediately
		// WITHOUT expanding the companion chat or activating the AetherOS main window!
		if (action.kind === "open_url" || action.kind === "activate_app") {
			try {
				await getAetherBridge()?.invoke?.("execute_proactive_native_action", {
					kind: action.kind,
					url: action.url,
					appName: action.appName,
					bundleId: action.bundleId,
					triggerKind: nudge.triggerKind,
					nudgeId: nudge.id,
				});
			} catch (caught) {
				setErrorMsg(caught instanceof Error ? caught.message : String(caught));
			}
			return;
		}

		if (capturedCtx) applyAmbientContext(capturedCtx);
		const copiedUrl = nudge.triggerKind === "clipboard_url"
			? extractClipboardUrl(capturedCtx?.clipboardText)
			: undefined;
		void getAetherBridge()?.invoke?.("record_proactive_feedback", {
			triggerKind: nudge.triggerKind,
			outcome: "accepted",
			...(copiedUrl ? { urlIntent: "agent_prompt", url: copiedUrl } : {}),
		});

		const extraImages: ImageContent[] = [];
		// Capture screen BEFORE expanding over the user's workspace if requested
		if (action.attachScreen) {
			const shot = await captureScreenNow();
			if (shot) {
				extraImages.push({ type: "image", mimeType: shot.mimeType, data: shot.data });
			}
		}
		if (action.attachClipboardImage) {
			try {
				const clipImg = await getAetherBridge()?.invoke?.("read_clipboard_image") as
					| { mimeType: string; data: string }
					| null
					| undefined;
				if (clipImg?.data) {
					extraImages.push({ type: "image", mimeType: clipImg.mimeType, data: clipImg.data });
				}
			} catch { /* ignore */ }
		}

		if (!expandedRef.current) {
			setExpanded(true);
			await getAetherBridge()?.invoke?.("set_pet_expanded", { expanded: true, preserveAmbient: true });
		}

		const finalPrompt = action.filePath && !action.prompt.includes(action.filePath)
			? `${action.prompt}\n（本地文件路径：${action.filePath}）`
			: action.prompt;

		await sendCompanionPrompt(finalPrompt, {
			extraImages,
			forceClipboard: Boolean(action.attachClipboard),
			forceAppContext: Boolean(capturedCtx && !capturedCtx.isSelf),
			overrideAmbient: capturedCtx,
			perception: true,
		});
	}, [ambient, applyAmbientContext, captureScreenNow, sendCompanionPrompt]);

	const openMain = () => {
		const aether = getAetherBridge();
		// Open the pet's own conversation; a perception thread is disposable and already gone.
		const targetId = isValidSessionId(companionSessionRef.current) ? companionSessionRef.current : null;
		if (targetId) aether?.emitSelectConversation?.(targetId);
		void aether?.invoke?.("open_main_from_pet", {
			...(targetId ? { instanceId: targetId } : {}),
		});
	};

	const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
		event.preventDefault();
		void getAetherBridge()?.invoke?.("show_pet_context_menu");
	};

	const handleMouseEnter = () => {
		setHovered(true);
		lastActivityRef.current = Date.now();
		if (overridePose === "sleepy" && agentStatus === "idle") {
			setOverridePose("greeting");
			scheduleOverrideClear(2400);
		}
	};

	const triggerPoke = () => {
		lastActivityRef.current = Date.now();
		if (agentStatus !== "idle") return;
		const pose = POKE_POSES[pokeIndexRef.current % POKE_POSES.length]!;
		pokeIndexRef.current += 1;
		setOverridePose(pose);
		scheduleOverrideClear(2400);
	};

	const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		event.currentTarget.setPointerCapture(event.pointerId);
		dragRef.current = {
			active: true,
			moved: false,
			lastX: event.screenX,
			lastY: event.screenY,
		};
		setDragging(true);
	};

	const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag.active) return;
		const dx = event.screenX - drag.lastX;
		const dy = event.screenY - drag.lastY;
		if (!drag.moved && Math.hypot(dx, dy) < 4) return;
		drag.moved = true;
		drag.lastX = event.screenX;
		drag.lastY = event.screenY;
		void getAetherBridge()?.invoke?.("move_pet_window", { dx, dy });
	};

	const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag.active) return;
		drag.active = false;
		setDragging(false);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
		if (!drag.moved) {
			if (expanded) {
				triggerPoke();
			} else {
				triggerPoke();
				toggleExpanded(true, { preserveAmbient: Boolean(proactiveNudge) });
			}
		} else if (!expanded) {
			void getAetherBridge()?.invoke?.("restore_pet_external_focus");
		}
	};

	const handleDropFiles = async (event: DragEvent<HTMLDivElement>) => {
		event.preventDefault();
		setDragOverFile(false);
		const file = event.dataTransfer?.files?.[0];
		if (!file) return;
		toggleExpanded(true);
		try {
			if (file.type.startsWith("image/")) {
				const prepared = await prepareImageAttachment(file);
				setDroppedHint({
					name: prepared.name,
					image: { type: "image", mimeType: prepared.mimeType, data: prepared.data },
				});
				setDraft(`请看看这张图片 ${prepared.name}`);
			} else {
				const doc = await prepareDocumentAttachment(file, desktopApi.extractDocumentText);
				setDroppedHint({
					name: doc.name,
					contentBlock: `<aether-attachments><file name="${doc.name}">${doc.text.slice(0, 12_000)}</file></aether-attachments>`,
				});
			}
			window.setTimeout(() => inputRef.current?.focus(), 100);
		} catch {
			setDroppedHint({ name: file.name });
		}
	};

	const activePose: PetStatus =
		!expanded && proactiveNudge
			? proactiveNudge.pose
			: agentStatus !== "idle"
				? agentStatus
				: (overridePose ?? "idle");
	const quickChoices = useMemo(() => (isStreaming ? [] : detectInlineOptionChips(replyText)), [isStreaming, replyText]);
	const ambientSource = useMemo(() => (ambient && !ambient.isSelf ? summarizeAmbientSource(ambient) : null), [ambient]);
	const ambientSuggestions = useMemo(() => buildAmbientSuggestions(ambient), [ambient]);
	const isSnoozed = proactiveSnoozeUntil > Date.now();
	const snoozeTimeText = isSnoozed
		? new Date(proactiveSnoozeUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
		: "";
	const hasFloatingNudge = !expanded && Boolean(proactiveNudge);
	const nudgeTotalMs = proactiveNudge ? Math.max(12_000, proactiveNudge.expiresAt - proactiveNudge.createdAt) : 24_000;
	const nudgeProgressPct = Math.max(0, Math.min(100, (nudgeRemainingMs / nudgeTotalMs) * 100));
	const compactBubbleText =
		liveMurmur
		|| statusLabel
		|| (hovered
			? ambientRadar
				? `${ambientRadar} · 点我聊`
				: proactiveEnabled && !isSnoozed
					? "主动感知守护中 · ⌥Space"
					: "点我直接聊 · ⌥Space"
			: "");
	const showCompactBubble = !expanded && !hasFloatingNudge && Boolean(compactBubbleText || dragOverFile);

	const companionInteraction = useMemo<MessageInteractionContextValue>(
		() => ({
			onSendPrompt: (text: string) => void sendCompanionPrompt(text),
			onPrefillPrompt: (text: string) => {
				setDraft(text);
				inputRef.current?.focus();
			},
		}),
		[sendCompanionPrompt],
	);

	return (
		<div
			className={`aether-pet-stage is-${activePose}${dragging ? " is-dragging" : ""}${expanded ? " is-expanded" : ""}${hasFloatingNudge ? " is-proactive-nudge" : ""}${dragOverFile ? " is-drag-file" : ""}`}
			onMouseEnter={handleMouseEnter}
			onMouseLeave={() => setHovered(false)}
			onContextMenu={handleContextMenu}
			onDragOver={(e) => {
				e.preventDefault();
				setDragOverFile(true);
			}}
			onDragLeave={() => setDragOverFile(false)}
			onDrop={(e) => void handleDropFiles(e)}
		>
			{/* Floating Non-Focus-Stealing Proactive AI Thought Bubble */}
			{hasFloatingNudge && proactiveNudge && (
				<div
					className={`aether-proactive-card is-${proactiveNudge.urgency}${proactiveNudge.bullets?.length || proactiveNudge.copyText || proactiveNudge.saveMemoryText ? " is-rich" : ""}`}
					role="status"
					aria-live="polite"
					onMouseEnter={() => setNudgeHovered(true)}
					onMouseLeave={() => setNudgeHovered(false)}
				>
					<div className="aether-proactive-head">
						<div className="aether-proactive-meta">
							<span className="aether-proactive-badge">{proactiveNudge.badge}</span>
							<span className={`aether-proactive-tag ${proactiveNudge.refining ? "is-refining" : ""}`}>
								{proactiveNudge.refining
									? "⚡ 秒级感知 · AI 深化中…"
									: proactiveNudge.source === "ai"
										? "✨ AI 主动洞察"
										: "⚡ 实时感知"}
							</span>
						</div>
						<div className="aether-proactive-controls">
							<button
								type="button"
								className="aether-proactive-icon-btn"
								title="专注静默 30 分钟"
								aria-label="专注静默 30 分钟"
								onClick={(e) => {
									e.stopPropagation();
									void snoozeProactive(30);
								}}
							>
								🔕
							</button>
							<button
								type="button"
								className="aether-proactive-icon-btn"
								title="暂不需要"
								aria-label="关闭主动提示"
								onClick={(e) => {
									e.stopPropagation();
									dismissProactiveNudge(proactiveNudge.id);
								}}
							>
								<X size={12} />
							</button>
						</div>
					</div>

					{(proactiveNudge.visionUsed || proactiveNudge.webFetched || proactiveNudge.memoryLinked) && (
						<div className="aether-proactive-provenance">
							{proactiveNudge.visionUsed && <span className="aether-proactive-pill vision">👁️ 已读屏</span>}
							{proactiveNudge.webFetched && <span className="aether-proactive-pill web">🌐 已读全文</span>}
							{proactiveNudge.memoryLinked && <span className="aether-proactive-pill memory">🧠 关联记忆</span>}
						</div>
					)}

					<div className="aether-proactive-headline">{proactiveNudge.headline}</div>
					<div className="aether-proactive-whisper">{proactiveNudge.whisper}</div>

					{proactiveNudge.bullets && proactiveNudge.bullets.length > 0 && (
						<ul className="aether-proactive-bullets">
							{proactiveNudge.bullets.map((item, idx) => (
								<li key={idx}>{item}</li>
							))}
						</ul>
					)}

					<div className="aether-proactive-actions">
						{proactiveNudge.copyText && (
							<button
								type="button"
								className={`aether-proactive-cta deliverable${copiedNudgeId === proactiveNudge.id ? " is-done" : ""}`}
								title="直接复制到剪贴板，无需打开主窗口"
								onClick={() => void copyProactiveDeliverable(proactiveNudge)}
							>
								{copiedNudgeId === proactiveNudge.id ? <Check size={11} /> : <Copy size={11} />}
								<span>{copiedNudgeId === proactiveNudge.id ? "已复制" : (proactiveNudge.copyLabel || "复制方案")}</span>
							</button>
						)}
						{proactiveNudge.saveMemoryText && (
							<button
								type="button"
								className={`aether-proactive-cta memory${savedMemoryNudgeId === proactiveNudge.id ? " saved" : ""}`}
								disabled={savingMemoryNudgeId === proactiveNudge.id}
								title={`沉淀到个人长期记忆：${proactiveNudge.saveMemoryText}`}
								onClick={() => void saveProactiveMemory(proactiveNudge)}
							>
								{savedMemoryNudgeId === proactiveNudge.id ? <Check size={11} /> : <Save size={11} />}
								<span>{savedMemoryNudgeId === proactiveNudge.id ? "已存记忆" : "存记忆"}</span>
							</button>
						)}
						<button
							type="button"
							className="aether-proactive-cta primary"
							disabled={sending || capturingScreen}
							onClick={() => void executeProactiveAction(proactiveNudge.primaryAction, proactiveNudge)}
						>
							<span>{proactiveNudge.primaryAction.label}</span>
							<ChevronRight size={11} />
						</button>
						{proactiveNudge.secondaryAction && (
							<button
								type="button"
								className="aether-proactive-cta secondary"
								disabled={sending || capturingScreen}
								onClick={() => void executeProactiveAction(proactiveNudge.secondaryAction!, proactiveNudge)}
							>
								<span>{proactiveNudge.secondaryAction.label}</span>
							</button>
						)}
						<button
							type="button"
							className="aether-proactive-cta ghost"
							title="展开对话自由提问"
							onClick={() => toggleExpanded(true, { preserveAmbient: true })}
						>
							聊聊
						</button>
					</div>

					<div className="aether-proactive-timer" aria-hidden="true">
						<div className="aether-proactive-timer-fill" style={{ width: `${nudgeProgressPct}%` }} />
					</div>
				</div>
			)}

			{/* Expanded Ambient Desktop Companion Card */}
			{expanded && (
				<div className="aether-companion-card" role="dialog" aria-label={`${assistantName} 桌面伴侣`}>
					<div className="aether-companion-head">
						<div className="aether-companion-identity">
							<span className={`aether-pet-dot is-${activePose}`} />
							<strong>{assistantName}</strong>
							<span className="aether-companion-status">
								{isStreaming
									? (statusLabel || "共在中…")
									: !proactiveEnabled
										? "主动感知已关"
										: isSnoozed
											? `专注静默至 ${snoozeTimeText}`
											: "主动感知守护中"}
							</span>
						</div>
						<div className="aether-companion-tools">
							<button
								type="button"
								className={`aether-companion-icon-btn proactive-toggle ${proactiveEnabled && !isSnoozed ? "active" : ""}`}
								title={
									isSnoozed
										? `专注静默中（至 ${snoozeTimeText}），点击立即恢复主动感知`
										: proactiveEnabled
											? "主动式 AI 感知已开启（点击关闭）"
											: "主动式 AI 感知已关闭（点击开启）"
								}
								onClick={() => void toggleProactiveEnabled()}
							>
								<BrainCircuit size={12} />
							</button>
							<button
								type="button"
								className={`aether-companion-icon-btn vision-toggle ${visualPerceptionEnabled ? "active" : ""}`}
								title={
									visualPerceptionEnabled
										? screenPermissionGranted
											? "本地视觉读屏感知（Apple Vision OCR）已开启 · 已获屏幕录制授权（点击关闭）"
											: "本地视觉读屏感知已开启 · 剪贴板截图即时 OCR，授权屏幕录制后可静默读屏（点击关闭）"
										: "本地视觉读屏感知已关闭（点击开启）"
								}
								onClick={() => void toggleVisualPerception()}
							>
								{visualPerceptionEnabled ? <Eye size={12} /> : <EyeOff size={12} />}
							</button>
							<button
								type="button"
								className="aether-companion-icon-btn"
								title="重新扫描剪贴板与环境"
								onClick={() => void refreshAmbientContext(true)}
							>
								<RefreshCw size={11} />
							</button>
							<button
								type="button"
								className={`aether-companion-icon-btn ${voiceEnabled ? "active" : ""}`}
								title={voiceEnabled ? "关闭语音播报" : "开启语音播报"}
								onClick={() => {
									setVoiceEnabled((v) => {
										const next = !v;
										if (!next) stopStageSpeech();
										return next;
									});
								}}
							>
								{voiceEnabled ? "🔊" : "🔇"}
							</button>
							<button
								type="button"
								className="aether-companion-icon-btn"
								title="推到主舞台展开完整视图"
								onClick={openMain}
							>
								<ExternalLink size={12} />
							</button>
							<button
								type="button"
								className="aether-companion-icon-btn"
								title="收起 (Esc)"
								aria-label="收起桌面伴侣"
								onClick={(e) => {
									e.stopPropagation();
									toggleExpanded(false);
								}}
							>
								<X size={13} />
							</button>
						</div>
					</div>

					{/* Real macOS Ambient Perception Strip */}
					<div className="aether-ambient-bar" role="region" aria-label="桌面环境感知">
						{ambientSource && (
							<button
								type="button"
								className={`aether-ambient-pill ${attachAppContext ? "is-on" : ""}`}
								title={
									attachAppContext
										? `已附带眼前应用上下文（点击取消）：${ambientSource.detail ?? ambientSource.label}`
										: `点击附带眼前应用上下文：${ambientSource.detail ?? ambientSource.label}`
								}
								onClick={() => setAttachAppContext((v) => !v)}
							>
								<span className="aether-ambient-dot" />
								<span>{ambientSource.icon} {ambientSource.label}</span>
							</button>
						)}

						{ambient?.clipboardText && (
							<button
								type="button"
								className={`aether-ambient-pill ${attachClipboard ? "is-on" : ""}`}
								title={
									attachClipboard
										? `已附带剪贴板内容（点击取消）：${ambient.clipboardText.slice(0, 120)}`
										: `点击附带剪贴板内容：${ambient.clipboardText.slice(0, 120)}`
								}
								onClick={() => setAttachClipboard((v) => !v)}
							>
								<span className="aether-ambient-dot" />
								<span>
									📋 {ambient.clipboardKind === "error"
										? "剪贴板报错"
										: ambient.clipboardKind === "foreign"
											? "剪贴板英文"
											: ambient.clipboardKind === "url"
												? "剪贴板链接"
												: ambient.clipboardKind === "code"
													? "剪贴板代码"
													: `剪贴板 (${ambient.clipboardText.length}字)`}
								</span>
							</button>
						)}

						<button
							type="button"
							className={`aether-ambient-pill screen-btn ${screenShot ? "is-on" : ""}`}
							disabled={capturingScreen}
							title={screenShot ? "点击移除当前截屏" : "截取你当前屏幕画面一并发给助手看"}
							onClick={() => {
								if (screenShot) setScreenShot(null);
								else void captureScreenNow();
							}}
						>
							<Eye size={11} />
							<span>{capturingScreen ? "截屏中…" : screenShot ? "已附当前屏幕 ✕" : "看我屏幕"}</span>
						</button>

						<button
							type="button"
							className={`aether-ambient-pill insight-btn ${scanningProactive ? "is-on" : ""}`}
							disabled={scanningProactive || isStreaming}
							title="让 AI 主动扫描你当前桌面与剪贴板并给出针对性洞察"
							onClick={() => void triggerProactiveNow()}
						>
							<Zap size={11} />
							<span>{scanningProactive ? "洞察中…" : "主动洞察"}</span>
						</button>
					</div>

					{ambient?.appState && !ambient.isSelf && (
						<div className="aether-foreground-state" role="status">
							<span title={ambient.appState.summary}>{ambient.appState.summary}</span>
							{ambient.appState.flowProtection !== "normal" && (
								<span className="aether-flow-shield">🛡️ {{ typing_shield: "输入保护", meeting_dnd: "会议免打扰", media_dnd: "播放免打扰", sensitive_shield: "敏感内容保护" }[ambient.appState.flowProtection]}</span>
							)}
						</div>
					)}

					{ambient?.permissionHint && (
						<div className="aether-ambient-hint">{ambient.permissionHint}</div>
					)}

					{screenShot && (
						<div className="aether-ambient-shot-preview">
							<img src={screenShot.previewUrl} alt="当前屏幕预览" />
							<span>发送时将一并让 {assistantName} 查看当前画面</span>
							<button type="button" onClick={() => setScreenShot(null)} aria-label="移除截屏">
								<X size={11} />
							</button>
						</div>
					)}

					<div className="aether-companion-body">
						{inlineInsight && !isStreaming && (
							<div className="aether-inline-insight">
								<div className="aether-inline-insight-head">
									<span>{inlineInsight.badge} · {inlineInsight.headline}</span>
									<button type="button" onClick={() => setInlineInsight(null)} aria-label="关闭洞察">
										<X size={11} />
									</button>
								</div>
								{(inlineInsight.visionUsed || inlineInsight.webFetched || inlineInsight.memoryLinked) && (
									<div className="aether-proactive-provenance">
										{inlineInsight.visionUsed && <span className="aether-proactive-pill vision">👁️ 已读屏</span>}
										{inlineInsight.webFetched && <span className="aether-proactive-pill web">🌐 已读全文</span>}
										{inlineInsight.memoryLinked && <span className="aether-proactive-pill memory">🧠 关联记忆</span>}
									</div>
								)}
								<div className="aether-inline-insight-text">{inlineInsight.whisper}</div>
								{inlineInsight.bullets && inlineInsight.bullets.length > 0 && (
									<ul className="aether-proactive-bullets">
										{inlineInsight.bullets.map((item, idx) => (
											<li key={idx}>{item}</li>
										))}
									</ul>
								)}
								<div className="aether-proactive-actions">
									{inlineInsight.copyText && (
										<button
											type="button"
											className={`aether-proactive-cta deliverable${copiedNudgeId === inlineInsight.id ? " is-done" : ""}`}
											onClick={() => void copyProactiveDeliverable(inlineInsight)}
										>
											{copiedNudgeId === inlineInsight.id ? <Check size={11} /> : <Copy size={11} />}
											<span>{copiedNudgeId === inlineInsight.id ? "已复制" : (inlineInsight.copyLabel || "复制方案")}</span>
										</button>
									)}
									{inlineInsight.saveMemoryText && (
										<button
											type="button"
											className={`aether-proactive-cta memory${savedMemoryNudgeId === inlineInsight.id ? " saved" : ""}`}
											disabled={savingMemoryNudgeId === inlineInsight.id}
											onClick={() => void saveProactiveMemory(inlineInsight)}
										>
											{savedMemoryNudgeId === inlineInsight.id ? <Check size={11} /> : <Save size={11} />}
											<span>{savedMemoryNudgeId === inlineInsight.id ? "已存记忆" : "存记忆"}</span>
										</button>
									)}
									<button
										type="button"
										className="aether-proactive-cta primary"
										disabled={sending || capturingScreen}
										onClick={() => void executeProactiveAction(inlineInsight.primaryAction, inlineInsight)}
									>
										<span>{inlineInsight.primaryAction.label}</span>
										<ChevronRight size={11} />
									</button>
									{inlineInsight.secondaryAction && (
										<button
											type="button"
											className="aether-proactive-cta secondary"
											disabled={sending || capturingScreen}
											onClick={() => void executeProactiveAction(inlineInsight.secondaryAction!, inlineInsight)}
										>
											<span>{inlineInsight.secondaryAction.label}</span>
										</button>
									)}
								</div>
							</div>
						)}
						{lastPrompt && <div className="aether-companion-cue">你：{lastPrompt}</div>}
						{isStreaming && liveMurmur && (
							<div className="aether-companion-murmur">
								<Sparkles size={11} />
								<span>{liveMurmur}</span>
							</div>
						)}
						{replyText ? (
							<MessageInteractionContext.Provider value={companionInteraction}>
								<div className="aether-companion-reply">
									<MarkdownText text={replyText} streaming={isStreaming} />
								</div>
							</MessageInteractionContext.Provider>
						) : !isStreaming ? (
							<div className="aether-companion-welcome">
								{ambientSource
									? `看到你正在看 ${ambientSource.label}，想聊这个还是点下面直接让我动手？`
									: "嗨～不用切回主窗口，点「看我屏幕」或直接在这里说话就行。"}
							</div>
						) : null}

						{quickChoices.length > 0 && (
							<div className="aether-companion-choices">
								{quickChoices.map((chip, idx) => (
									<button
										key={`${chip.label}-${idx}`}
										type="button"
										className={`aether-companion-chip ${chip.recommended ? "recommended" : ""}`}
										onClick={() => void sendCompanionPrompt(chip.prompt, { skipAmbient: true })}
									>
										<span>{chip.label}</span>
										<ChevronRight size={11} />
									</button>
								))}
							</div>
						)}

						{errorMsg && <div className="aether-companion-error">{errorMsg}</div>}
					</div>

					{/* Scene-Aware Smart Suggestions */}
					{!isStreaming && ambientSuggestions.length > 0 && (
						<div className="aether-ambient-suggestions">
							{ambientSuggestions.map((s) => (
								<button
									key={s.id}
									type="button"
									className="aether-ambient-action-chip"
									disabled={sending || capturingScreen}
									onClick={() => void runAmbientSuggestion(s)}
								>
									<span>{s.icon}</span>
									<span>{s.label}</span>
								</button>
							))}
						</div>
					)}

					{isStreaming && (
						<div className="aether-companion-steer-bar">
							<button
								type="button"
								className="aether-companion-steer-pill"
								onClick={() => void sendCompanionPrompt("先停一下，直接说核心结论。", { mode: "steer", skipAmbient: true })}
							>
								<Zap size={10} />
								<span>先说结论</span>
							</button>
							<button
								type="button"
								className="aether-companion-stop-btn"
								onClick={() => {
									if (isValidSessionId(sessionIdRef.current)) {
										void desktopApi.abortConversation(sessionIdRef.current, "pet_stop");
									}
								}}
							>
								<Square size={9} fill="currentColor" />
								<span>停止</span>
							</button>
						</div>
					)}

					{droppedHint && (
						<div className="aether-companion-file-chip">
							<span>📎 {droppedHint.name}</span>
							<button type="button" onClick={() => setDroppedHint(null)} aria-label="移除文件">
								<X size={11} />
							</button>
						</div>
					)}

					<form
						className="aether-companion-input-row"
						onSubmit={(e) => {
							e.preventDefault();
							void sendCompanionPrompt(draft);
						}}
					>
						<input
							ref={inputRef}
							type="text"
							value={draft}
							placeholder={
								isStreaming
									? "随时插嘴改方向…"
									: ambientSource && attachAppContext
										? `针对 ${ambientSource.icon} 眼前内容直接提问…`
										: `直接对 ${assistantName} 说… (Enter 发送)`
							}
							disabled={sending}
							onChange={(e) => setDraft(e.target.value)}
						/>
						<button
							type="submit"
							className={`aether-companion-send ${isStreaming ? "steer" : ""}`}
							disabled={sending || (!draft.trim() && !droppedHint && !screenShot)}
							title={isStreaming ? "实时插话" : "发送"}
						>
							{isStreaming ? <Sparkles size={13} /> : <Send size={13} />}
						</button>
					</form>
				</div>
			)}

			{/* Compact Floating Live Murmur Pill */}
			{!expanded && !hasFloatingNudge && (
				<button
					type="button"
					className={`aether-pet-pill${showCompactBubble ? " is-visible" : ""}`}
					onClick={() => toggleExpanded(true)}
					title="点击展开桌面伴侣对话 (⌥Space)"
				>
					<span className={`aether-pet-dot is-${activePose}`} />
					<span className="aether-pet-label">
						{dragOverFile ? "松手丢给我看！" : compactBubbleText}
					</span>
				</button>
			)}

			<div
				className={`aether-pet-figure-wrap${expanded || hasFloatingNudge ? " is-compact-anchor" : ""}`}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerUp}
				onDoubleClick={(e) => {
					// Never hijack focus to the main AetherOS window on double-click;
					// the dedicated ExternalLink button and context menu handle opening the main window.
					e.preventDefault();
					e.stopPropagation();
					triggerPoke();
				}}
			>
				<span className="aether-pet-aura" aria-hidden="true" />

				{activePose === "thinking" && (
					<div className="aether-pet-thought" aria-hidden="true">
						<span />
						<span />
						<span />
					</div>
				)}

				{activePose === "sleepy" && (
					<div className="aether-pet-zzz" aria-hidden="true">
						<span>z</span>
						<span>Z</span>
					</div>
				)}

				{activePose === "surprised" && (
					<div className="aether-pet-alert" aria-hidden="true">!</div>
				)}

				{(activePose === "done" || activePose === "greeting") && (
					<div className="aether-pet-stars" aria-hidden="true">
						<svg className="pet-star pet-star-1" viewBox="0 0 20 20" width="15" height="15">
							<path d="M10 1 L12 8 L19 10 L12 12 L10 19 L8 12 L1 10 L8 8 Z" fill="#a78bfa" />
						</svg>
						<svg className="pet-star pet-star-2" viewBox="0 0 20 20" width="12" height="12">
							<path d="M10 1 L12 8 L19 10 L12 12 L10 19 L8 12 L1 10 L8 8 Z" fill="#38bdf8" />
						</svg>
					</div>
				)}

				{/* Preloaded 8-pose stack for instant flicker-free crossfade */}
				<div className="aether-pet-sprite-stack">
					{POSE_ORDER.map((pose) => (
						<img
							key={pose}
							className={`aether-pet-sprite${activePose === pose ? " is-active" : ""}`}
							src={POSE_SPRITES[pose]}
							alt=""
							aria-hidden={activePose !== pose}
							draggable={false}
						/>
					))}
				</div>
				<span className="aether-pet-ground-shadow" aria-hidden="true" />
			</div>
		</div>
	);
}
