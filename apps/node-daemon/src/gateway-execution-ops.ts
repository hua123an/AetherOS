import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";

export type GatewayExecutionStatus = "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type GatewayExecutionResult = { success: boolean; message: string; result: string | null; tokensUsed: number; durationMs: number };
export type GatewayExecution = {
	id: string;
	payloadDigest: string;
	status: GatewayExecutionStatus;
	mandateId: string | null;
	result: GatewayExecutionResult | null;
	epoch: number;
};

export type GatewayExecutionHistory = GatewayExecution & { sessionId: string | null; createdAt: string; updatedAt: string; workspaceRoot: string | null };

export function listGatewayExecutions(limit = 20): GatewayExecutionHistory[] {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Gateway execution limit must be between 1 and 50");
	const db = openDatabase();
	try {
		const rows = db.prepare(`SELECT e.id,e.payload_digest AS payloadDigest,e.status,e.mandate_id AS mandateId,
			e.result_json AS resultJson,e.epoch,e.session_id AS sessionId,e.created_at AS createdAt,e.updated_at AS updatedAt,
			m.workspace_root AS workspaceRoot FROM gateway_executions e LEFT JOIN execution_mandates m ON m.id=e.mandate_id
			ORDER BY e.created_at DESC,e.id LIMIT ?`).all(limit) as Array<Omit<GatewayExecutionHistory, "result"> & { resultJson: string | null }>;
		return rows.map(({ resultJson, ...row }) => ({ ...row, result: resultJson ? JSON.parse(resultJson) : null }));
	} finally { db.close(); }
}

function openDatabase(): DatabaseSync {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
	return db;
}

export function getGatewayExecution(id: string, payloadDigest: string): GatewayExecution | undefined {
	if (!id.trim() || id.length > 200) throw new Error("Gateway execution ID must contain 1-200 characters");
	const db = openDatabase();
	try {
		const row = db.prepare("SELECT id,payload_digest AS payloadDigest,status,mandate_id AS mandateId,result_json AS resultJson,epoch FROM gateway_executions WHERE id=?")
			.get(id) as { id: string; payloadDigest: string; status: GatewayExecutionStatus; mandateId: string | null; resultJson: string | null; epoch: number } | undefined;
		if (!row) return undefined;
		if (row.payloadDigest !== payloadDigest) throw new Error("Gateway execution ID was reused with different input");
		return { id: row.id, payloadDigest: row.payloadDigest, status: row.status, mandateId: row.mandateId, result: row.resultJson ? JSON.parse(row.resultJson) : null, epoch: row.epoch };
	} finally { db.close(); }
}

/** The unique ID admits one execution across concurrent connections and daemon processes. */
export function admitGatewayExecution(id: string, payloadDigest: string, sessionId?: string): boolean {
	if (!id.trim() || id.length > 200) throw new Error("Gateway execution ID must contain 1-200 characters");
	if (!/^[a-f0-9]{64}$/.test(payloadDigest)) throw new Error("Invalid gateway execution digest");
	const db = openDatabase();
	try {
		const now = new Date().toISOString();
		return Number(db.prepare(`INSERT OR IGNORE INTO gateway_executions(id,payload_digest,session_id,status,epoch,created_at,updated_at)
			VALUES(?,?,?,'running',CAST((SELECT value FROM runtime_metadata WHERE key='daemon_epoch') AS INTEGER),?,?)`).run(id, payloadDigest, sessionId ?? null, now, now).changes) === 1;
	} finally { db.close(); }
}

export function attachGatewayExecutionMandate(id: string, mandateId: string): void {
	const db = openDatabase();
	try {
		const updated = db.prepare(`UPDATE gateway_executions SET mandate_id=?,revision=revision+1,updated_at=?
			WHERE id=? AND status='running' AND epoch=CAST((SELECT value FROM runtime_metadata WHERE key='daemon_epoch') AS INTEGER)`).run(mandateId, new Date().toISOString(), id);
		if (Number(updated.changes) !== 1) throw new Error("Gateway execution is no longer active");
	} finally { db.close(); }
}

export function finishGatewayExecution(id: string, status: "succeeded" | "failed" | "cancelled", result: GatewayExecutionResult): void {
	const db = openDatabase();
	try {
		const updated = db.prepare(`UPDATE gateway_executions SET status=?,result_json=?,revision=revision+1,updated_at=?
			WHERE id=? AND status='running' AND epoch=CAST((SELECT value FROM runtime_metadata WHERE key='daemon_epoch') AS INTEGER)`).run(status, JSON.stringify(result), new Date().toISOString(), id);
		if (Number(updated.changes) !== 1) throw new Error("Gateway execution changed before completion");
	} finally { db.close(); }
}

/** Interrupted actions require side-effect review before a new execution ID is admitted. */
export function recoverInterruptedGatewayExecutions(): number {
	const db = openDatabase();
	try {
		return Number(db.prepare(`UPDATE gateway_executions SET status='interrupted',revision=revision+1,updated_at=?
			WHERE status='running' AND epoch<>CAST((SELECT value FROM runtime_metadata WHERE key='daemon_epoch') AS INTEGER)`).run(new Date().toISOString()).changes);
	} finally { db.close(); }
}
