import type { JevConfirmationRequest } from "../components/jev-confirmation-card";

/**
 * Merge polled approvals into the live list.
 *
 * The daemon pushes `jev_confirmation_requested` events and also exposes the same
 * requests through `list_pending_approvals`; either source can lag, so the union
 * deduped by requestId is the truth. Expired entries are dropped here because a
 * confirmed request that already timed out can no longer be answered.
 */
export function mergePendingApprovals(
	current: JevConfirmationRequest[],
	incoming: JevConfirmationRequest[],
	now = Date.now(),
): JevConfirmationRequest[] {
	let changed = false;
	const next = current.filter((request) => request.expiresAt > now);
	if (next.length !== current.length) changed = true;
	for (const request of incoming) {
		if (request.expiresAt <= now) continue;
		if (next.some((existing) => existing.requestId === request.requestId)) continue;
		next.push(request);
		changed = true;
	}
	return changed ? next : current;
}
