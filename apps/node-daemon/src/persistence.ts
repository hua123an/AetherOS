import { DatabaseSync } from "node:sqlite";
import { assertWorkTicketTransition, WorkAssignmentStateSchema, WorkTicketStateSchema } from "@aether/superagent";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";
import { assertRunTransition, type RunStatus, RunStatusSchema } from "./contracts.js";

export type RuntimeEventRecord = {
	id: string; topic: string; aggregateId: string; dedupeKey: string; payloadJson: string; createdAt: string;
};

export type TaskRunFinish = {
	id: string; status: Exclude<RunStatus, "queued" | "running" | "waiting_for_approval">;
	result?: string | null; error?: string | null; exitCode?: number | null; limitReason?: string | null;
};

export type WorkTicketTransition = {
	id: string; expectedRevision: number; expectedEpoch: number;
	expectedState: string; state: string; assignmentState: string; updatedAt: string;
};

export interface RuntimeOutboxRepositoryPort {
	append(event: RuntimeEventRecord): boolean;
}
export interface RuntimeInboxRepositoryPort {
	accept(input: { eventId: string; source: string; idempotencyKey: string; payloadJson: string; receivedAt: string }): boolean;
	markProcessed(eventId: string, processedAt: string): boolean;
}
export interface TaskRunRepositoryPort {
	get(id: string): Record<string, unknown> | null;
	finish(input: TaskRunFinish): Record<string, unknown> | null;
}
export interface WorkTicketRepositoryPort {
	get(id: string): Record<string, unknown> | null;
	compareAndSwap(input: WorkTicketTransition): boolean;
}
export interface NodeUnitOfWork {
	readonly db: DatabaseSync;
	readonly runtimeOutbox: RuntimeOutboxRepositoryPort;
	readonly runtimeInbox: RuntimeInboxRepositoryPort;
	readonly taskRuns: TaskRunRepositoryPort;
	readonly workTickets: WorkTicketRepositoryPort;
}

function taskRunRecord(db: DatabaseSync, id: string): Record<string, unknown> | null {
	const row = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,started_at AS startedAt,
		finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
		resume_from_run_id AS resumeFromRunId,total_tokens_used AS totalTokensUsed,total_tool_calls_used AS totalToolCallsUsed,
		max_total_tokens AS maxTotalTokens,max_tool_calls AS maxToolCalls,max_duration_ms AS maxDurationMs,limit_reason AS limitReason,
		usage_recorded AS usageRecorded
		FROM task_runs WHERE id=?`).get(id) as Record<string, unknown> | undefined;
	if (!row) return null;
	row.usageRecorded = Boolean(row.usageRecorded);
	return row;
}

export function createSqliteUnitOfWork(db: DatabaseSync): NodeUnitOfWork {
	const runtimeOutbox: RuntimeOutboxRepositoryPort = {
		append(event) {
			const result = db.prepare(`INSERT OR IGNORE INTO runtime_outbox(id,topic,aggregate_id,dedupe_key,payload_json,created_at)
				VALUES(?,?,?,?,?,?)`).run(event.id, event.topic, event.aggregateId, event.dedupeKey, event.payloadJson, event.createdAt);
			return Number(result.changes) === 1;
		},
	};
	const runtimeInbox: RuntimeInboxRepositoryPort = {
		accept(input) {
			const result = db.prepare(`INSERT OR IGNORE INTO runtime_inbox(event_id,source,idempotency_key,payload_json,received_at)
				VALUES(?,?,?,?,?)`).run(input.eventId, input.source, input.idempotencyKey, input.payloadJson, input.receivedAt);
			return Number(result.changes) === 1;
		},
		markProcessed(eventId, processedAt) {
			const result = db.prepare(`UPDATE runtime_inbox SET processed_at=? WHERE event_id=? AND processed_at IS NULL`).run(processedAt, eventId);
			return Number(result.changes) === 1;
		},
	};
	const taskRuns: TaskRunRepositoryPort = {
		get(id) { return taskRunRecord(db, id); },
		finish(input) {
			const current = db.prepare("SELECT status,revision,epoch FROM task_runs WHERE id=?").get(input.id) as { status: string; revision: number; epoch: number } | undefined;
			if (!current) return null;
			if (current.status !== "queued" && current.status !== "running") return taskRunRecord(db, input.id);
			const from = RunStatusSchema.parse(current.status);
			const epoch = Number((db.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get() as { value?: string } | undefined)?.value);
			if (!Number.isSafeInteger(epoch) || epoch < 1 || Number(current.epoch) !== epoch) throw new Error("Refusing to finish a run from an earlier daemon epoch");
			assertRunTransition(from, input.status);
			const changed = db.prepare(`UPDATE task_runs SET status=?,revision=revision+1,result=?,error=?,exit_code=?,finished_at=?,limit_reason=?
				WHERE id=? AND status=? AND revision=? AND epoch=?`).run(
				input.status, input.result ?? null, input.error ?? null,
				input.exitCode ?? (input.status === "succeeded" ? 0 : 1), new Date().toISOString(),
				input.limitReason ?? null,
				input.id, current.status, current.revision, current.epoch,
			);
			if (Number(changed.changes) !== 1) throw new Error(`Task run compare-and-swap failed: ${input.id}`);
			return taskRunRecord(db, input.id);
		},
	};
	const workTickets: WorkTicketRepositoryPort = {
		get(id) {
			return db.prepare("SELECT id,state,assignment_state AS assignmentState,revision,epoch,updated_at AS updatedAt FROM work_tickets WHERE id=?").get(id) as Record<string, unknown> | undefined ?? null;
		},
		compareAndSwap(input) {
			const from = WorkTicketStateSchema.parse(input.expectedState);
			const to = WorkTicketStateSchema.parse(input.state);
			const assignmentState = WorkAssignmentStateSchema.parse(input.assignmentState);
			if (from !== to) assertWorkTicketTransition(from, to);
			const activeEpoch = Number((db.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get() as { value?: string } | undefined)?.value);
			if (Number(input.expectedEpoch) !== activeEpoch) return false;
			const changed = db.prepare(`UPDATE work_tickets SET state=?,assignment_state=?,revision=revision+1,updated_at=?
				WHERE id=? AND state=? AND revision=? AND epoch=?`).run(
				to, assignmentState, input.updatedAt, input.id,
				input.expectedState, input.expectedRevision, input.expectedEpoch,
			);
			return Number(changed.changes) === 1;
		},
	};
	return { db, runtimeOutbox, runtimeInbox, taskRuns, workTickets };
}

export { updateWorkTicket } from "@aether/superagent";

/** Execute repository changes in one SQLite transaction with a single commit boundary. */
export function withSqliteUnitOfWork<T>(db: DatabaseSync, work: (unit: NodeUnitOfWork) => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = work(createSqliteUnitOfWork(db));
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	}
}

export function withNodeUnitOfWork<T>(work: (unit: NodeUnitOfWork) => T): T {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
	try { return withSqliteUnitOfWork(db, work); }
	finally { db.close(); }
}
