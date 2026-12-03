import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";

export type ConversationSubmissionStatus = "admitted" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type ConversationSubmission = {
	sessionId: string;
	submissionId: string;
	payloadDigest: string;
	status: ConversationSubmissionStatus;
	acceptedAt: string;
	updatedAt: string;
	error: string | null;
};

function openDatabase(): DatabaseSync {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
	return db;
}

function validateKey(name: string, value: string): string {
	const normalized = value.trim();
	if (!normalized || normalized.length > 200) throw new Error(`${name} must contain 1-200 characters`);
	return normalized;
}

function readSubmission(db: DatabaseSync, sessionId: string, submissionId: string): ConversationSubmission | undefined {
	return db.prepare(`SELECT session_id AS sessionId,submission_id AS submissionId,payload_digest AS payloadDigest,
		status,accepted_at AS acceptedAt,updated_at AS updatedAt,error FROM conversation_submissions
		WHERE session_id=? AND submission_id=?`).get(sessionId, submissionId) as ConversationSubmission | undefined;
}

/** Admit an interactive prompt exactly once per session and reject key reuse with different content. */
export function admitConversationSubmission(input: { sessionId: string; submissionId: string; payloadDigest: string }): { submission: ConversationSubmission; duplicate: boolean } {
	assertNodeWritesEnabled();
	const sessionId = validateKey("sessionId", input.sessionId);
	const submissionId = validateKey("submissionId", input.submissionId);
	if (!/^[a-f0-9]{64}$/i.test(input.payloadDigest)) throw new Error("payloadDigest must be a SHA-256 digest");
	const db = openDatabase();
	try {
		db.exec("BEGIN IMMEDIATE");
		const existing = readSubmission(db, sessionId, submissionId);
		if (existing) {
			if (existing.payloadDigest !== input.payloadDigest.toLowerCase()) throw new Error("Conversation submission id was reused with different content");
			db.exec("COMMIT");
			return { submission: existing, duplicate: true };
		}
		const now = new Date().toISOString();
		db.prepare(`INSERT INTO conversation_submissions(session_id,submission_id,payload_digest,status,accepted_at,updated_at)
			VALUES(?,?,?,'admitted',?,?)`).run(sessionId, submissionId, input.payloadDigest.toLowerCase(), now, now);
		const submission = readSubmission(db, sessionId, submissionId)!;
		db.exec("COMMIT");
		return { submission, duplicate: false };
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function getConversationSubmission(sessionId: string, submissionId: string): ConversationSubmission | undefined {
	const db = openDatabase();
	try { return readSubmission(db, validateKey("sessionId", sessionId), validateKey("submissionId", submissionId)); }
	finally { db.close(); }
}

/** Persist lifecycle changes with a compare-and-swap so late completions cannot overwrite recovery. */
export function setConversationSubmissionStatus(sessionId: string, submissionId: string, status: ConversationSubmissionStatus, error?: string): boolean {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		const result = db.prepare(`UPDATE conversation_submissions SET status=?,updated_at=?,error=?
			WHERE session_id=? AND submission_id=? AND status IN ('admitted','running')`)
			.run(status, now, error?.slice(0, 2000) ?? null, validateKey("sessionId", sessionId), validateKey("submissionId", submissionId));
		return Number(result.changes) === 1;
	} finally { db.close(); }
}

/** Claim only an interrupted submission whose journal checkpoint has already been reviewed as safe to continue. */
export function claimInterruptedConversationSubmission(sessionId: string, submissionId: string): boolean {
	const db = openDatabase();
	try {
		const result = db.prepare(`UPDATE conversation_submissions SET status='running',updated_at=?,error=NULL
			WHERE session_id=? AND submission_id=? AND status='interrupted'`)
			.run(new Date().toISOString(), validateKey("sessionId", sessionId), validateKey("submissionId", submissionId));
		return Number(result.changes) === 1;
	} finally { db.close(); }
}

/** Turns that were active at daemon startup are never replayed because their side effects may already have happened. */
export function recoverInterruptedConversationSubmissions(): number {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		const result = db.prepare(`UPDATE conversation_submissions SET status='interrupted',updated_at=?,
			error='Node daemon restarted before this prompt completed'
			WHERE status IN ('admitted','running')`).run(now);
		return Number(result.changes);
	} finally { db.close(); }
}
