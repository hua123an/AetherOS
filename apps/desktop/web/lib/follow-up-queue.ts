/**
 * The daemon's reply to a 追问 (`follow_up_conversation`).
 *
 * `follow_up` is not fire-and-forget on the daemon side (D4): it answers
 * `{"status":"started","images":N}` when the turn starts now,
 * `{"status":"queued","position":N,...}` when a turn is already running, and an
 * explicit error when the per-session queue (8) is full. The desktop wrapper used
 * to throw that reply away and answer `true`, so a parked message looked
 * exactly like a sent one — the daemon stopped lying, the desktop kept lying
 * (D4b).
 *
 * This module is the single place that reads the reply, so the composer never
 * has to guess, and a wrapper regression (a bare `true` again) degrades to
 * `unconfirmed` instead of an invented "queued".
 */
/**
 * Raw shape of the daemon's `follow_up` reply, passed through the Electron bridge
 * untouched. Kept loose on purpose: an older wrapper answered `true`, and the
 * parser below is what decides whether a status is usable.
 */
export interface FollowUpReply {
	type?: string;
	status?: "started" | "queued";
	position?: number;
	sessionId?: string;
	images?: number;
	durable?: boolean;
}

export interface QueuedFollowUpState {
	position?: number;
	durable?: boolean;
	uncertain?: boolean;
}

/** Merge the daemon's pending count without discarding durability knowledge. */
export function reconcileQueuedFollowUp(
	previous: QueuedFollowUpState | undefined,
	pending: number | undefined,
): QueuedFollowUpState | undefined {
	if (pending === undefined) return previous;
	if (pending <= 0) return undefined;
	return { ...previous, position: undefined, uncertain: false };
}

export type FollowUpOutcome =
	/** The turn started immediately; the normal streaming indicator covers it. */
	| { status: "started"; images: number }
	/** Parked behind the running turn. `position` is the slot the queue assigned. */
	| { status: "queued"; position?: number; images: number; durable?: boolean }
	/**
	 * No status in the reply — an older wrapper or daemon. Nothing may be
	 * claimed here: the message may or may not be running.
	 */
	| { status: "unconfirmed" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseFollowUpReply(reply: unknown): FollowUpOutcome {
	const record = isRecord(reply) ? reply : undefined;
	const status = typeof record?.status === "string" ? record.status : undefined;
	const images = typeof record?.images === "number" ? record.images : 0;
	if (status === "queued") {
		const position = typeof record?.position === "number" ? record.position : undefined;
		const durable = typeof record?.durable === "boolean" ? record.durable : undefined;
		return {
			status: "queued",
			position: position !== undefined && position > 0 ? position : undefined,
			images,
			...(durable === undefined ? {} : { durable }),
		};
	}
	if (status === "started") return { status: "started", images };
	return { status: "unconfirmed" };
}

/** The human-facing line for a queued follow-up, e.g. `排队中 #2`. */
export function queuedFollowUpLabel(position?: number): string {
	return position === undefined ? "排队中" : `排队中 #${position}`;
}

/** Explain queue events according to whether the daemon dropped, retried, or deduplicated the ticket. */
export function followUpQueueEventMessage(
	type: "follow_up_dropped" | "follow_up_failed",
	options: { count?: number; reason?: string; error?: string } = {},
): string {
	const count = typeof options.count === "number" && options.count > 0 ? options.count : 1;
	const reason = options.reason?.toLowerCase() ?? "";
	if (type === "follow_up_failed") {
		return `排队中的追问暂时没能启动，已保留在队列中并会继续重试。原因：${options.error || "daemon 没有给出原因"}`;
	}
	if (reason === "restart_limit") {
		return `连续启动失败，${count} 条排队追问已停止；可以手动重新发送。`;
	}
	if (reason.includes("already accepted") || reason.includes("already delivered")) {
		return `daemon 已接受 ${count} 条追问，为避免重复执行，重复队列项已移除。`;
	}
	return `已停止：${count} 条排队中的追问已丢弃，不会再执行。`;
}

/** Reject a daemon queue snapshot if a newer sync or local queue update exists. */
export function shouldApplyFollowUpSnapshot(
	requestedRevision: number,
	currentRevision: number,
	requestId: number,
	latestRequestId: number,
): boolean {
	return requestedRevision === currentRevision && requestId === latestRequestId;
}
