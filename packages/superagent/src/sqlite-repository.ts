import type { DatabaseSync } from "node:sqlite";
import { assertWorkTicketTransition, WorkTicketSchema, WorkTicketStateSchema, WorkAssignmentStateSchema, WorkerRunSnapshotSchema, WorkerRunStateSchema, type WorkerRunSnapshot } from "./contracts.js";

function decodeJson(value: unknown): unknown {
	if (typeof value !== "string") return value ?? null;
	try { return JSON.parse(value) as unknown; } catch { return null; }
}

/** SQL repository reads for the SuperAgent domain, using the OS Runtime's SQLite connection. */
export function listSuperagentNotifications(db: DatabaseSync, after = 0, threadId?: string): Record<string, unknown>[] {
	const rows = db.prepare(`SELECT sequence, thread_id AS threadId, ticket_id AS ticketId, payload, acknowledged
		FROM work_outbox WHERE sequence > ? AND (? IS NULL OR thread_id = ?) ORDER BY sequence LIMIT 100`)
		.all(Math.max(0, Math.trunc(after)), threadId ?? null, threadId ?? null) as Record<string, unknown>[];
	return rows.map((row) => ({ ...row, acknowledged: row.acknowledged === 1 }));
}

export function listSuperagentTickets(db: DatabaseSync, state?: string): Record<string, unknown>[] {
	const tickets = db.prepare(`SELECT id, trigger_id AS triggerId, source, thread_id AS threadId,
		title, mandate_json AS mandate, state, assignment_state AS assignmentState, cwd,
		session_id AS sessionId, revision, epoch, created_at AS createdAt, updated_at AS updatedAt
		FROM work_tickets WHERE (? IS NULL OR state = ?) ORDER BY updated_at DESC`)
		.all(state ?? null, state ?? null) as Record<string, unknown>[];
	const assignment = db.prepare(`SELECT id, executor, profile_id AS profileId, session_id AS sessionId, cwd, state, report,
		task_id AS taskId,task_run_id AS taskRunId,created_at AS createdAt, updated_at AS updatedAt
		FROM work_assignments WHERE ticket_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`);
	const inputs = db.prepare(`SELECT id, body, state, result, created_at AS createdAt FROM work_inputs WHERE ticket_id = ? ORDER BY rowid`);
	const revision = db.prepare("SELECT COALESCE(MAX(sequence), 0) AS revision FROM work_outbox WHERE ticket_id = ?");
	const report = db.prepare("SELECT payload FROM work_reports WHERE ticket_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1");
	const progress = db.prepare("SELECT value FROM key_values WHERE key = ?");
	return tickets.map((ticket) => {
		const id = String(ticket.id);
		const { mandate, ...contractFields } = ticket;
		const reportPayload = report.get(id) as { payload?: unknown } | undefined;
		const progressPayload = progress.get(`superagent:progress:${id}`) as { value?: unknown } | undefined;
		const errorPayload = progress.get(`superagent:error:${id}`) as { value?: unknown } | undefined;
		return {
			ticket: { ...WorkTicketSchema.parse({ ...contractFields, revision: Number(ticket.revision), epoch: Number(ticket.epoch) }), mandate: decodeJson(mandate) },
			assignment: assignment.get(id) ?? null,
			error: errorPayload?.value ?? null,
			inputs: inputs.all(id).map((row) => row as Record<string, unknown>),
			revision: Number((revision.get(id) as { revision?: number } | undefined)?.revision ?? 0),
			report: decodeJson(reportPayload?.payload),
			progress: decodeJson(progressPayload?.value),
		};
	});
}

export function listSuperagentEvaluations(db: DatabaseSync): Record<string, unknown>[] {
	return db.prepare(`SELECT id, source, thread_id AS threadId, policy_revision AS policyRevision,
		state, result FROM work_evaluations ORDER BY rowid DESC LIMIT 200`).all() as Record<string, unknown>[];
}

export function acknowledgeSuperagentNotification(db: DatabaseSync, sequence: number, threadId: string): boolean {
	const changed = db.prepare("UPDATE work_outbox SET acknowledged = 1 WHERE sequence = ? AND thread_id = ?").run(sequence, threadId).changes > 0;
	if (changed) db.prepare("UPDATE work_effects SET state = 'done' WHERE kind = 'notification' AND target = ?").run(String(sequence));
	return changed;
}

export function reviewSuperagentEvaluation(db: DatabaseSync, id: string, dismiss = false): boolean {
	const state = dismiss ? "dismissed" : "pending";
	const changed = db.prepare(`UPDATE work_evaluations SET state = ?, generation = generation + 1
		WHERE id = ? AND state IN ('failed','needs_clarification','policy_changed','ignored','observed')`).run(state, id).changes > 0;
	if (changed) db.prepare("UPDATE work_effects SET generation = generation + 1, state = ?, due_at = 0 WHERE kind = 'eval' AND target = ?").run(dismiss ? "done" : "pending", id);
	return changed;
}

/** Update one ticket with revision and daemon-epoch CAS inside the caller's transaction. */
export function updateWorkTicket(db: DatabaseSync, input: {
	id: string; state?: string; assignmentState: string; updatedAt: string;
	allowReopen?: boolean; recoverPriorEpoch?: boolean;
}): boolean {
	const current = db.prepare("SELECT state,revision,epoch FROM work_tickets WHERE id=?").get(input.id) as { state: string; revision: number; epoch: number } | undefined;
	if (!current) return false;
	const activeEpoch = Number((db.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get() as { value?: string } | undefined)?.value);
	if (!Number.isSafeInteger(activeEpoch) || activeEpoch < 1) throw new Error("Daemon epoch is missing or invalid");
	if (Number(current.epoch) !== activeEpoch && !input.recoverPriorEpoch) return false;
	const from = WorkTicketStateSchema.parse(current.state);
	const assignmentState = WorkAssignmentStateSchema.parse(input.assignmentState);
	const to = WorkTicketStateSchema.parse(input.state ?? current.state);
	if (from !== to && !(input.allowReopen && from === "ended" && to === "open")) assertWorkTicketTransition(from, to);
	const result = db.prepare(`UPDATE work_tickets SET state=?,assignment_state=?,revision=revision+1,epoch=?,updated_at=?
		WHERE id=? AND state=? AND revision=? AND epoch=?`).run(
		to, assignmentState, activeEpoch, input.updatedAt, input.id, current.state, current.revision, current.epoch,
	);
	return Number(result.changes) === 1;
}

function activeDaemonEpoch(db: DatabaseSync): number {
	const value = (db.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get() as { value?: string } | undefined)?.value;
	const epoch = Number(value);
	if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("Daemon epoch is missing or invalid");
	return epoch;
}

/** Persist the complete Worker profile snapshot with a revision CAS in the active daemon epoch. */
/** Persist a Worker snapshot inside the host's existing admission transaction. */
export function writeSuperagentWorkerRun(db: DatabaseSync, snapshot: unknown): { revision: number; epoch: number } {
	const value = WorkerRunSnapshotSchema.parse(snapshot);
	const status = WorkerRunStateSchema.parse(value.status);
	const epoch = activeDaemonEpoch(db);
	const current = db.prepare("SELECT revision FROM superagent_worker_runs WHERE task_id=?").get(value.taskId) as { revision: number } | undefined;
	let revision: number;
	if (!current) {
		revision = 1;
		db.prepare(`INSERT INTO superagent_worker_runs(task_id,status,snapshot_json,revision,epoch,created_at,updated_at)
			VALUES(?,?,?,1,?,?,?)`).run(value.taskId, status, JSON.stringify(value), epoch, value.createdAt, value.updatedAt);
	} else {
		revision = Number(current.revision) + 1;
		const changed = db.prepare(`UPDATE superagent_worker_runs SET status=?,snapshot_json=?,revision=?,epoch=?,updated_at=?
			WHERE task_id=? AND revision=?`).run(status, JSON.stringify(value), revision, epoch, value.updatedAt, value.taskId, current.revision);
		if (Number(changed.changes) !== 1) throw new Error(`Worker run compare-and-swap failed: ${value.taskId}`);
	}
	return { revision, epoch };
}

export function saveSuperagentWorkerRun(db: DatabaseSync, snapshot: unknown): { revision: number; epoch: number } {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = writeSuperagentWorkerRun(db, snapshot);
		db.exec("COMMIT");
		return result;
	} catch (error) { try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ } throw error; }
}

export function loadSuperagentWorkerRun(db: DatabaseSync, taskId: string): WorkerRunSnapshot | null {
	const row = db.prepare("SELECT snapshot_json AS snapshot FROM superagent_worker_runs WHERE task_id=?").get(taskId) as { snapshot?: string } | undefined;
	if (!row?.snapshot) return null;
	return WorkerRunSnapshotSchema.parse(JSON.parse(row.snapshot));
}

export function listSuperagentWorkerRuns(db: DatabaseSync, statuses?: string[]): WorkerRunSnapshot[] {
	if (statuses && statuses.length === 0) return [];
	const parsedStatuses = statuses?.map((status) => WorkerRunStateSchema.parse(status));
	const where = parsedStatuses ? ` WHERE status IN (${parsedStatuses.map(() => "?").join(",")})` : "";
	const rows = db.prepare(`SELECT snapshot_json AS snapshot FROM superagent_worker_runs${where} ORDER BY updated_at,task_id`)
		.all(...(parsedStatuses ?? [])) as Array<{ snapshot: string }>;
	return rows.map((row) => WorkerRunSnapshotSchema.parse(JSON.parse(row.snapshot)));
}
