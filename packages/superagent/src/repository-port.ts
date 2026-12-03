export type SuperagentAdmissionContext = {
	ticketId: string;
	assignmentId: string;
	threadId: string;
	text: string;
	cwd: string;
	title: string;
	profileId: string;
	route?: { requested: "auto" | "coding" | "review"; reason: string };
	triggerContext?: {
		firingId: string; ruleId: string; sourceEventId: string; ruleRevision?: number;
		action: Record<string, unknown>; sourceTopic: string; sourcePayload: Record<string, unknown>;
	};
	createdAt: string;
};

export type SuperagentQueuedTicket = {
	ticketId: string;
	assignmentId: string;
	cwd: string;
	threadId: string;
	mandate: string;
	profileId?: string;
};

export type SuperagentInputRecord = {
	id: string;
	ticket_id: string;
	body: string;
	state: string;
	result?: string | null;
	created_at: string;
};

/** Persistence boundary for SuperAgent application services. No SQLite types cross this port. */
export interface SuperagentRepositoryPort {
	listNotifications(after?: number, threadId?: string): Record<string, unknown>[];
	listTickets(state?: string): Record<string, unknown>[];
	getTicket(ticketId: string): { id: string; title: string; profileId: string } | undefined;
	listEvaluations(): Record<string, unknown>[];
	admitTicket(input: SuperagentAdmissionContext): { duplicate: boolean; ticket: { id: string; title: string } };
	listInterruptedTickets(): Array<{ ticketId: string; assignmentId: string }>;
	listQueuedTickets(): SuperagentQueuedTicket[];
	reviewEvaluation(id: string, dismiss?: boolean): boolean;
	acknowledgeNotification(sequence: number, threadId: string): boolean;
	finishTicket(input: { ticketId: string; assignmentId: string; status: "ended" | "failed"; message: string; updatedAt: string; recoverPriorEpoch?: boolean }): void;
	isTicketStopped(ticketId: string): boolean;
	completeInputs(results: Array<{ inputId: string; result: string }>): void;
	updateWorkerProgress(input: { ticketId: string; assignmentId: string; phase: string; message: string; status: "queued" | "running"; updatedAt: string }): void;
	countPendingInputs(ticketId: string): number;
	markQueuedTicketRecovered(ticketId: string, updatedAt: string): void;
	manageInput(input: { ticketId: string; inputId: string; body: string; createdAt: string }): { accepted: true; duplicate: boolean };
	admitFollowUp(input: { ticketId: string; conversationId: string; inputId: string; body: string; createdAt: string }): { duplicate: boolean; input: SuperagentInputRecord };
	markFollowUpDispatched(input: { ticketId: string; inputId: string; queued: boolean; updatedAt: string }): string | null;
	failFollowUp(inputId: string, message: string): void;
	getInput(inputId: string): SuperagentInputRecord | undefined;
	closeTicket(ticketId: string, updatedAt: string): boolean;
	stopTicket(ticketId: string, updatedAt: string): boolean;
}
