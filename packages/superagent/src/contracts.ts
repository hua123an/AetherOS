import { z } from "zod";

const UuidSchema = z.uuid();
const TimestampSchema = z.iso.datetime({ offset: true });
const RevisionSchema = z.number().int().positive();
const EpochSchema = z.number().int().positive();

export const WorkTicketStateSchema = z.enum(["open", "waiting_for_person", "in_review", "ended", "stopped"]);
export type WorkTicketState = z.infer<typeof WorkTicketStateSchema>;
const WORK_TICKET_TRANSITIONS: Record<WorkTicketState, readonly WorkTicketState[]> = {
	open: ["waiting_for_person", "in_review", "ended", "stopped"],
	waiting_for_person: ["open", "in_review", "ended", "stopped"],
	in_review: ["open", "ended", "stopped"], ended: [], stopped: [],
};
export function assertWorkTicketTransition(from: WorkTicketState, to: WorkTicketState): void {
	if (!WORK_TICKET_TRANSITIONS[from].includes(to)) throw new Error(`Invalid work ticket state transition: ${from} -> ${to}`);
}
export const WorkAssignmentStateSchema = z.enum(["pending", "dispatching", "queued", "running", "ended", "failed", "completed", "stopped"]);
export const WorkTicketSchema = z.object({
	id: UuidSchema, triggerId: UuidSchema, source: z.string().min(1), threadId: UuidSchema,
	title: z.string().min(1).max(180), state: WorkTicketStateSchema,
	assignmentState: WorkAssignmentStateSchema, cwd: z.string().min(1).nullable(), sessionId: z.string().nullable(),
	revision: RevisionSchema, epoch: EpochSchema, createdAt: TimestampSchema, updatedAt: TimestampSchema,
}).strict();
export type WorkTicketContract = z.infer<typeof WorkTicketSchema>;

export const WorkTicketAdmissionSchema = z.object({
	conversationId: UuidSchema,
	text: z.string().trim().min(1).max(32_000).refine((value) => new TextEncoder().encode(value).byteLength <= 32_000, "text exceeds 32000 UTF-8 bytes"),
	cwd: z.string().trim().min(1),
	profileId: z.enum(["coding", "review"]).default("coding"),
}).strict();

export const WorkerProfileIdSchema = z.enum(["coding", "review"]);
export type WorkerProfileId = z.infer<typeof WorkerProfileIdSchema>;
export const WorkerRouteDecisionSchema = z.object({
	profileId: WorkerProfileIdSchema,
	reason: z.string().trim().min(1).max(300),
}).strict();
export type WorkerRouteDecision = z.infer<typeof WorkerRouteDecisionSchema>;

export const WorkerRunStateSchema = z.enum([
	"queued", "creating_worktree", "planning", "executing", "diagnosing", "testing", "finalizing",
	"ready_for_review", "failed", "cancelled", "merged", "discarded",
]);
export const WorkerRunSnapshotSchema = z.object({
	taskId: z.uuid(), status: WorkerRunStateSchema, createdAt: TimestampSchema, updatedAt: TimestampSchema,
	profileId: WorkerProfileIdSchema.default("coding"),
}).passthrough();
export type WorkerRunSnapshot = z.infer<typeof WorkerRunSnapshotSchema>;
