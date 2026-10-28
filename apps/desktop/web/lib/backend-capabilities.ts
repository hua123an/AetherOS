import type { AgentBackendCapabilities, AgentBackendId, AgentBackendStatus } from "../api";

/**
 * Backend capabilities, and the one place that turns them into UI decisions.
 *
 * The daemon reports them from the engine's single capability table
 * (`BackendCapabilities::for_kind`). Keeping the *decisions* here — rather than
 * inline in the settings card and in the composer — is what stops the two
 * surfaces from disagreeing about what the effective backend can do.
 */

export const BACKEND_IDS: readonly AgentBackendId[] = ["native", "pi", "codex"];

/**
 * Assumed capabilities when the daemon did not tell us (older daemon, offline).
 *
 * Optimistic on purpose: an unknown capability must never *block* work. The
 * cost of guessing "supported" is a turn that fails loudly at the backend; the
 * cost of guessing "unsupported" is a user unable to attach a file to a
 * perfectly capable backend, with no explanation.
 */
export const ASSUMED_CAPABILITIES: AgentBackendCapabilities = {
	imageAttachments: true,
	injectChannel: true,
	nativeResume: true,
	budgetEnforced: true,
};

/** Capabilities of one backend, falling back to the optimistic assumption. */
export function capabilitiesFor(
	status: AgentBackendStatus | null | undefined,
	id: AgentBackendId,
): AgentBackendCapabilities {
	const reported = status?.capabilities?.[id];
	if (!reported) return ASSUMED_CAPABILITIES;
	return { ...ASSUMED_CAPABILITIES, ...reported };
}

/** The backend that runs the next turn (`effective` is a plain string on the wire). */
export function effectiveBackendId(
	status: AgentBackendStatus | null | undefined,
): AgentBackendId {
	const raw = status?.effective;
	return raw === "pi" || raw === "codex" || raw === "native" ? raw : "native";
}

/** Capabilities of the backend that will actually run the next turn. */
export function effectiveCapabilities(
	status: AgentBackendStatus | null | undefined,
): AgentBackendCapabilities {
	return capabilitiesFor(status, effectiveBackendId(status));
}

export interface AttachmentGate {
	allowed: boolean;
	/** The backend that will execute the turn. */
	backend: AgentBackendId;
	/** User-facing explanation when `allowed` is false. */
	reason?: string;
}

/** What the composer knows about this turn that the backend table cannot. */
export interface ImageGateContext {
	/**
	 * Whether `models.json` declares inline image input for the chosen model
	 * (`input` contains `"image"`, surfaced as `supportsImages`).
	 *
	 * `undefined` means "unknown" and fails open, like every other gate here.
	 * `false` is trustworthy in this codebase: the model list always carries an
	 * explicit `input` (53 of the 105 configured models declare `image`), so the
	 * composer would otherwise hand the provider `image_url` parts it rejects —
	 * which is how a screenshot turns into a failed turn instead of an answer.
	 */
	modelSupportsImages?: boolean;
}

/**
 * Whether the effective backend can take an **image**.
 *
 * Two independent "no"s, checked most-specific first:
 *
 * 1. the backend has no image path (pi / codex) — nothing can be done in the
 *    composer, the user has to switch backend;
 * 2. the *model* is text-only — the user has to switch model. The engine cannot
 *    tell you (its `ModelConfig` carries no modality), so the composer asks the
 *    model list instead of discovering it as a provider error.
 *
 * Documents are never gated: they are inlined into the prompt as text, which
 * every backend and every model takes.
 */
export function imageAttachmentGate(
	status: AgentBackendStatus | null | undefined,
	context: ImageGateContext = {},
): AttachmentGate {
	const backend = effectiveBackendId(status);
	const allowed = capabilitiesFor(status, backend).imageAttachments;
	if (!allowed) {
		return {
			allowed,
			backend,
			reason: `当前底座（${backend}）不支持图片：它只接受文本回合。图片已忽略，请在「设置 → 执行底座」切到支持图片的底座后重试；文档附件不受影响。`,
		};
	}
	if (context.modelSupportsImages === false) {
		return {
			allowed: false,
			backend,
			reason:
				"当前模型不支持图片输入（models.json 里没有声明 input: image）。请在上方模型选择器里换成带图片标记的模型；文档附件不受影响。",
		};
	}
	return { allowed, backend };
}

export interface CapabilityChip {
	label: string;
	supported: boolean;
	/** Short explanation, shown as the chip's title. */
	hint: string;
}

/**
 * The capability chips shown under each backend in the settings card.
 *
 * Declarative: an unsupported capability is displayed as *unavailable* rather
 * than hidden, so a user comparing pi and codex can see why a feature they want
 * is missing instead of discovering it by failing a turn.
 */
export function capabilityChips(caps: AgentBackendCapabilities): CapabilityChip[] {
	return [
		{
			label: "图片",
			supported: caps.imageAttachments,
			hint: caps.imageAttachments
				? "可附加图片（多模态回合）"
				: "只接受文本回合；文档附件仍可用（会内联成文本）",
		},
		{
			label: "独立通道",
			supported: caps.injectChannel,
			hint: caps.injectChannel
				? "接力摘要与运行时信息走 developer 通道，不进用户消息"
				: "没有 per-turn 通道：摘要要拼进消息（pi 走 --append-system-prompt + prompt）",
		},
		{
			label: "自带历史",
			supported: caps.nativeResume,
			hint: caps.nativeResume
				? "会话存在底座自己那里，续接不必回放 journal"
				: "历史就是 journal 本身，续接靠回放",
		},
		{
			label: "预算",
			supported: caps.budgetEnforced,
			hint: caps.budgetEnforced ? "执行中遵守工具/时间预算" : "预算只能在回合边界生效",
		},
	];
}

/** Capabilities that are *missing* on a backend, for the "what will be lost" line. */
export function unsupportedLabels(caps: AgentBackendCapabilities): string[] {
	return capabilityChips(caps)
		.filter((chip) => !chip.supported)
		.map((chip) => chip.label);
}

// ---------------------------------------------------------------------------
// Cached status read (the composer gates every paste/drop on this)
// ---------------------------------------------------------------------------

let cachedStatus: Promise<AgentBackendStatus | null> | null = null;

/** Drops the cache — call after a backend switch or when the daemon reconnects. */
export function resetBackendCapabilityCache(): void {
	cachedStatus = null;
}

/**
 * Reads the backend status once and reuses it.
 *
 * The composer asks on every paste/drop; a fresh IPC round-trip per file would
 * add latency to an interaction that must feel instant. `loader` is injected so
 * this stays testable without Tauri.
 */
export function loadBackendStatusOnce(
	loader: () => Promise<AgentBackendStatus>,
): Promise<AgentBackendStatus | null> {
	if (!cachedStatus) {
		cachedStatus = loader().catch(() => {
			// Daemon offline (or mid-restart): drop the cache so the next call
			// retries, instead of answering "unknown" for the rest of the session.
			cachedStatus = null;
			return null;
		});
	}
	return cachedStatus;
}

/**
 * Composer-side gate: may the effective backend take images right now?
 *
 * Fails **open** (`allowed: true`) when the status cannot be read at all: the
 * daemon being unreachable is already reported by the send path, and blocking
 * the attachment UI on it would just hide the real problem.
 */
export async function backendAcceptsImages(
	loader: () => Promise<AgentBackendStatus>,
	context: ImageGateContext = {},
): Promise<AttachmentGate> {
	const status = await loadBackendStatusOnce(loader);
	return imageAttachmentGate(status, context);
}
