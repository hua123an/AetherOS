import { Clock3 } from "../../icons";
import { queuedFollowUpLabel } from "../../../lib/follow-up-queue";
import "../../../styles/workspace.css";

/**
 * The composer's "your message is parked" row (D4b).
 *
 * `follow_up` can be answered with `status: "queued"` while a turn is already
 * running. Showing nothing there made a parked message look sent — the user saw
 * the same "执行中" as ever and could not tell whether the 追问 had landed. This
 * row only renders for a queued reply; `started` is covered by the normal
 * streaming indicator.
 */
export function QueuedFollowUpNotice({ position }: { position?: number }) {
	if (position !== undefined && (!Number.isFinite(position) || position < 1)) return null;
	return (
		<div
			className="reference-queued-follow-up"
			role="status"
			aria-live="polite"
			aria-label={`${queuedFollowUpLabel(position)}：当前这一轮结束后自动发送`}
		>
			<Clock3 size={13} aria-hidden="true" />
			<span className="reference-queued-follow-up-label">{queuedFollowUpLabel(position)}</span>
			<span className="reference-queued-follow-up-hint">当前这一轮结束后自动发送</span>
		</div>
	);
}
