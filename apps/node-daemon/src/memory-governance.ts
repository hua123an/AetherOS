import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type MemoryAttribution = { type?: string; scope?: string; scopeId?: string; evidence?: unknown[] };
const ATTRIBUTION_TYPES = new Set(["legacy", "manual_edit", "preference_change", "requirement_change", "bug_or_error", "rollback"]);
const ATTRIBUTION_SCOPES = new Set(["global", "project", "session"]);

export function normalizeMemoryAttribution(input?: MemoryAttribution): {type:string;scope:string;scopeId:string|null;evidenceJson:string} {
	const type = input?.type && ATTRIBUTION_TYPES.has(input.type) ? input.type : "legacy";
	const scope = input?.scope && ATTRIBUTION_SCOPES.has(input.scope) ? input.scope : "project";
	const scopeId = typeof input?.scopeId === "string" && input.scopeId.trim() ? input.scopeId.trim().slice(0, 500) : null;
	const evidence = Array.isArray(input?.evidence) ? input.evidence.slice(0, 20).map((item) => typeof item === "string" ? item.slice(0, 1000) : JSON.stringify(item).slice(0, 1000)) : [];
	return {type, scope, scopeId, evidenceJson: JSON.stringify(evidence)};
}

export function recordMemoryRevision(db: DatabaseSync, input: { id: string; cwd: string; scope: string; key: string; value: string; body: string | null; updatedAt: string; revisionNumber?: number; attribution?: MemoryAttribution; confidence?:number }): void {
	const attribution = normalizeMemoryAttribution(input.attribution);
	db.prepare(`INSERT INTO memory_revisions(id,memory_id,cwd,scope,key,value,body,recorded_at,revision_number,attribution_type,attribution_scope,attribution_scope_id,evidence_json,confidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
		.run(randomUUID(), input.id, input.cwd, input.scope, input.key, input.value, input.body, input.updatedAt, input.revisionNumber ?? 1, attribution.type, attribution.scope, attribution.scopeId, attribution.evidenceJson,input.confidence??null);
}

export function listMemoryRevisions(db: DatabaseSync, memoryId: string, cwd: string) {
	return db.prepare(`SELECT id,memory_id AS memoryId,key,value,body,confidence,recorded_at AS recordedAt,revision_number AS revisionNumber,attribution_type AS attributionType,attribution_scope AS attributionScope,attribution_scope_id AS attributionScopeId,evidence_json AS evidenceJson FROM memory_revisions
		WHERE memory_id=? AND (cwd=? OR scope IN ('global','user')) ORDER BY recorded_at DESC LIMIT 50`).all(memoryId, cwd);
}

export function canReadMemory(db: DatabaseSync, memoryId: string, agentId?: string): boolean {
	const policy = db.prepare("SELECT owner_agent,visibility FROM memory_access WHERE memory_id=?").get(memoryId) as {owner_agent:string;visibility:string}|undefined;
	if (!policy) return true;
	if (policy.owner_agent === agentId || policy.visibility === "shared") return true;
	if (!agentId || policy.visibility === "private") return false;
	return !!db.prepare("SELECT 1 FROM memory_agent_grants WHERE memory_id=? AND agent_id=?").get(memoryId,agentId);
}

export function setMemoryAccess(db: DatabaseSync, memoryId: string, ownerAgent: string, visibility: string, agents: string[]): void {
	if (!["private","shared","restricted"].includes(visibility) || !memoryId || !ownerAgent) throw new Error("Invalid memory access policy");
	const exists = db.prepare("SELECT id FROM memory_entries WHERE id=? UNION SELECT id FROM personal_memories WHERE id=?").get(memoryId,memoryId);
	if (!exists) throw new Error("Memory does not exist");
	db.exec("BEGIN IMMEDIATE");
	try {
		db.prepare("INSERT INTO memory_access(memory_id,owner_agent,visibility) VALUES(?,?,?) ON CONFLICT(memory_id) DO UPDATE SET owner_agent=excluded.owner_agent,visibility=excluded.visibility").run(memoryId,ownerAgent,visibility);
		db.prepare("DELETE FROM memory_agent_grants WHERE memory_id=?").run(memoryId);
		for (const agent of new Set(agents)) { if (!agent.trim()) throw new Error("Agent identity must not be empty"); db.prepare("INSERT INTO memory_agent_grants(memory_id,agent_id) VALUES(?,?)").run(memoryId,agent); }
		db.exec("COMMIT");
	} catch(error) { db.exec("ROLLBACK"); throw error; }
}
