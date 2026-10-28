/**
 * The daemon's reply to a 追问 (`follow_up_conversation`).
 *
 * `follow_up` is not fire-and-forget on the daemon side (D4): it answers
 * `{"status":"started","images":N}` when the turn starts now,
 * `{"status":"queued","position":N,...}` when a turn is already running, and an
 * explicit error when the per-session queue (8) is full. The Tauri wrapper used
 * to throw that reply away and answer `true`, so a parked message looked
 * exactly like a sent one — the daemon stopped lying, the desktop kept lying
 * (D4b).
 *
 * This module is the single place that reads the reply, so the composer never
 * has to guess, and a wrapper regression (a bare `true` again) degrades to
 * `unconfirmed` instead of an invented "queued".
 */
/**
 * Raw shape of the daemon's `follow_up` reply, passed through the Tauri wrapper
 * untouched. Kept loose on purpose: an older wrapper answered `true`, and the
 * parser below is what decides whether a status is usable.
 */
export interface FollowUpReply {
	type?: string;
	status?: "started" | "queued";
	position?: number;
	sessionId?: string;
	images?: number;
}

export type FollowUpOutcome =
	/** The turn started immediately; the normal streaming indicator covers it. */
	| { status: "started"; images: number }
	/** Parked behind the running turn. `position` is the slot the queue assigned. */
	| { status: "queued"; position?: number; images: number }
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
		return {
			status: "queued",
			position: position !== undefined && position > 0 ? position : undefined,
			images,
		};
	}
	if (status === "started") return { status: "started", images };
	return { status: "unconfirmed" };
}

/** The human-facing line for a queued follow-up, e.g. `排队中 #2`. */
export function queuedFollowUpLabel(position?: number): string {
	return position === undefined ? "排队中" : `排队中 #${position}`;
}
