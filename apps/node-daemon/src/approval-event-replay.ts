import type { Socket } from "node:net";

export type PendingApprovalEvent = {
	sessionId: string;
	event: unknown;
	deliveredTo: Set<Socket>;
};

export function replayPendingApprovalEvents(sessionId: string, socket: Socket, pending: Iterable<PendingApprovalEvent>): number {
	let replayed = 0;
	for (const approval of pending) {
		if ((sessionId !== "*" && approval.sessionId !== sessionId) || approval.deliveredTo.has(socket) || socket.destroyed) continue;
		socket.write(`${JSON.stringify({ type: "event", sessionId: approval.sessionId, event: approval.event })}\n`);
		approval.deliveredTo.add(socket);
		replayed += 1;
	}
	return replayed;
}

export function forgetApprovalSocket(socket: Socket, pending: Iterable<PendingApprovalEvent>): void {
	for (const approval of pending) approval.deliveredTo.delete(socket);
}
