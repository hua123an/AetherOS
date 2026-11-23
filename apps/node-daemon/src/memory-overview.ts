import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { databasePath } from "./paths.js";
import { canReadMemory } from "./memory-governance.js";

/** Extractive layers retain exact source wording and source versions for verification. */
export function memoryOverview(cwd: string, agentId?: string) {
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000");
	try {
		const records = db.prepare(`SELECT id,key AS label,key||char(10)||value||CASE WHEN body IS NOT NULL AND body<>'' THEN char(10)||body ELSE '' END AS content,'scenario' AS layer,updated_at AS updatedAt FROM memory_entries WHERE (cwd=? AND scope='project') OR scope='global'
			UNION ALL SELECT id,category AS label,content,'persona' AS layer,updated_at AS updatedAt FROM personal_memories WHERE expires_at IS NULL OR expires_at>? ORDER BY updatedAt DESC`).all(cwd,new Date().toISOString()) as Array<{id:string;label:string;content:string;layer:string;updatedAt:string}>;
		const visible = records.filter(record => canReadMemory(db,record.id,agentId));
		return ["scenario","persona"].map(layer => ({layer,method:"extractive",items:visible.filter(record=>record.layer===layer).slice(0,12).map(record=>({referenceId:record.id,label:record.label,updatedAt:record.updatedAt,version:createHash("sha256").update(record.content).digest("hex"),summary:record.content.split(/(?<=[。！？.!?])\s*|\n/u).filter(Boolean).slice(0,3).join(" ").slice(0,600)}))}));
	} finally { db.close(); }
}
