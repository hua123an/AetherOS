import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";
import type { RuntimeEvent } from "./runtime-events.js";
import { getScopedWorldAttributes, getWorldObservation } from "./world-model-ops.js";

const MAX_DEBOUNCE_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RULES = 500;
const CONSUMER = "os-runtime-trigger-evaluator";
const unsafePathSegments = new Set(["__proto__", "prototype", "constructor"]);

export type RuntimeTriggerRuleInput = {
	id?: string;
	name: string;
	topic: string;
	match?: Record<string, unknown>;
	action?: Record<string, unknown>;
	debounceMs?: number;
	cooldownMs?: number;
	enabled?: boolean;
};

type RuntimeTriggerRule = {
	id: string; name: string; topic: string; match_json: string; action_json: string;
	debounce_ms: number; cooldown_ms: number; enabled: number; revision: number;
};

function openDatabase(readOnly = false): DatabaseSync {
	if (!readOnly) assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath, { readOnly });
	db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	if (readOnly) db.exec("PRAGMA query_only = ON;");
	return db;
}

function boundedMs(value: unknown, fallback: number, maximum: number, name: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maximum) throw new Error(`${name} must be between 0 and ${maximum} milliseconds`);
	return Math.trunc(value);
}

function parseObject(value: unknown, name: string, maxBytes = 8_000): Record<string, unknown> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
	if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new Error(`${name} is too large`);
	return value as Record<string, unknown>;
}

function mapRule(row: RuntimeTriggerRule): Record<string, unknown> {
	return {
		id: row.id, name: row.name, topic: row.topic,
		match: JSON.parse(row.match_json), action: JSON.parse(row.action_json),
		debounceMs: row.debounce_ms, cooldownMs: row.cooldown_ms,
		enabled: row.enabled === 1, revision: row.revision,
	};
}

export function upsertRuntimeTriggerRule(input: RuntimeTriggerRuleInput): Record<string, unknown> {
	assertNodeWritesEnabled();
	const name = input.name.trim();
	const topic = input.topic.trim();
	if (!name || name.length > 120) throw new Error("Trigger rule name must contain 1-120 characters");
	if (!/^(\*|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)$/.test(topic) || topic.startsWith("runtime.trigger.")) throw new Error("Invalid trigger topic (runtime.trigger.* topics are reserved)");
	const match = parseObject(input.match, "match", 4_000);
	if (Object.keys(match).length > 20 || Object.keys(match).some((key) => !/^[a-zA-Z0-9_.-]{1,120}$/.test(key))) throw new Error("match may contain at most 20 simple payload fields");
	if (Object.keys(match).some((key) => key.split(".").some((segment) => !segment || unsafePathSegments.has(segment)))) throw new Error("Trigger match paths must contain ordinary own-property names");
	const action = parseObject(input.action, "action");
	if (action.kind !== undefined && action.kind !== "notify" && action.kind !== "superagent") throw new Error("Trigger action kind must be notify or superagent");
	if (action.kind === "superagent") {
		if (typeof action.prompt !== "string" || !action.prompt.trim() || Buffer.byteLength(action.prompt) > 24_000) throw new Error("SuperAgent trigger actions require a prompt of at most 24000 bytes");
		if (typeof action.cwd !== "string" || !isAbsolute(action.cwd.trim())) throw new Error("SuperAgent trigger actions require an absolute workspace path");
		if (action.threadId !== undefined && (typeof action.threadId !== "string" || !/^[0-9a-f-]{36}$/i.test(action.threadId))) throw new Error("Trigger threadId must be a UUID");
		action.prompt = action.prompt.trim();
		action.cwd = resolve(action.cwd.trim());
	}
	const debounceMs = boundedMs(input.debounceMs, 1_000, MAX_DEBOUNCE_MS, "debounceMs");
	const cooldownMs = boundedMs(input.cooldownMs, 0, MAX_COOLDOWN_MS, "cooldownMs");
	const enabled = input.enabled === false ? 0 : 1;
	const db = openDatabase();
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const id = input.id?.trim() || randomUUID();
			const existing = db.prepare("SELECT revision FROM runtime_trigger_rules WHERE id = ?").get(id) as { revision: number } | undefined;
			if (!existing) {
				const count = Number((db.prepare("SELECT COUNT(*) AS count FROM runtime_trigger_rules").get() as { count: number }).count);
				if (count >= MAX_RULES) throw new Error(`At most ${MAX_RULES} trigger rules are allowed`);
			}
			const now = new Date().toISOString();
			db.prepare(`INSERT INTO runtime_trigger_rules(id,name,topic,match_json,action_json,debounce_ms,cooldown_ms,enabled,revision,created_at,updated_at)
				VALUES(?,?,?,?,?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,topic=excluded.topic,
					match_json=excluded.match_json,action_json=excluded.action_json,debounce_ms=excluded.debounce_ms,
					cooldown_ms=excluded.cooldown_ms,enabled=excluded.enabled,revision=runtime_trigger_rules.revision+1,updated_at=excluded.updated_at`)
				.run(id, name, topic, JSON.stringify(match), JSON.stringify(action), debounceMs, cooldownMs, enabled, now, now);
			const row = db.prepare("SELECT * FROM runtime_trigger_rules WHERE id = ?").get(id) as RuntimeTriggerRule;
			if (existing || !enabled) db.prepare(`UPDATE runtime_trigger_state SET pending_event_id=NULL,pending_topic=NULL,pending_payload_json=NULL,
				pending_count=0,due_at=NULL,updated_at=? WHERE rule_id=?`).run(now, id);
			db.exec("COMMIT");
			return mapRule(row);
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

export function listRuntimeTriggerRules(): Record<string, unknown>[] {
	const db = openDatabase(true);
	try { return (db.prepare("SELECT * FROM runtime_trigger_rules ORDER BY created_at,id").all() as RuntimeTriggerRule[]).map(mapRule); }
	finally { db.close(); }
}

/** Return depth 1 for workspace observations caused by an active or just-finished
 * runtime-trigger worker. The next observation advances the watermark, so later
 * independent user work in the same workspace can trigger normally. */
export function runtimeTriggerProvenanceForWorkspace(workspace: string, observedSince?: string): { depth: 0 | 1; watermark?: string } {
	const db = openDatabase(true);
	try {
		const row = db.prepare(`SELECT a.updated_at AS updatedAt FROM work_assignments a
			JOIN work_tickets t ON t.id=a.ticket_id
			JOIN work_triggers tr ON tr.id=t.trigger_id
			WHERE tr.source='runtime_trigger' AND a.cwd=?
				AND (a.state IN ('pending','dispatching','queued','running') OR (? IS NOT NULL AND a.updated_at>=?) )
			ORDER BY a.updated_at DESC LIMIT 1`).get(resolve(workspace), observedSince ?? null, observedSince ?? null) as { updatedAt: string } | undefined;
		return row ? { depth: 1, watermark: row.updatedAt } : { depth: 0 };
	} finally { db.close(); }
}

export function deleteRuntimeTriggerRule(id: string): boolean {
	assertNodeWritesEnabled();
	const db = openDatabase();
	try { return Number(db.prepare("DELETE FROM runtime_trigger_rules WHERE id = ?").run(id).changes) > 0; }
	finally { db.close(); }
}

function getPath(object: Record<string, unknown>, path: string): unknown {
	let value: unknown = object;
	for (const part of path.split(".")) {
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		if (unsafePathSegments.has(part) || !Object.hasOwn(value, part)) return undefined;
		value = (value as Record<string, unknown>)[part];
	}
	return value;
}

function matches(rule: Pick<RuntimeTriggerRule, "match_json">, payload: Record<string, unknown>): boolean {
	const conditions = JSON.parse(rule.match_json) as Record<string, unknown>;
	return Object.entries(conditions).every(([path, expected]) => JSON.stringify(getPath(payload, path)) === JSON.stringify(expected));
}

/** Called inside the ticket admission transaction, after duplicate detection and asynchronous routing. */
export function assertRuntimeTriggerAdmission(db: DatabaseSync, input: {
	ruleId: string; ruleRevision?: number; action: Record<string, unknown>; sourceTopic: string; sourcePayload: Record<string, unknown>;
}): number {
	if (input.sourceTopic.startsWith("runtime.trigger.")) throw new Error("Internal trigger events cannot authorize another trigger action");
	const rule = db.prepare("SELECT * FROM runtime_trigger_rules WHERE id=?").get(input.ruleId) as RuntimeTriggerRule | undefined;
	if (!rule || rule.enabled !== 1) throw new Error("Runtime trigger rule was disabled or deleted before task admission");
	if (input.ruleRevision !== undefined && input.ruleRevision !== rule.revision) throw new Error("Runtime trigger rule changed before task admission");
	if (!isDeepStrictEqual(JSON.parse(rule.action_json), input.action)) throw new Error("Runtime trigger action changed before task admission");
	if (Number(input.sourcePayload.triggerDepth) > 0) throw new Error("Runtime trigger recursion depth limit reached");
	const current = currentTriggerConditionPayload(input.sourceTopic, input.sourcePayload, new Date(), db);
	if ((rule.topic !== "*" && rule.topic !== input.sourceTopic) || !current || !matches(rule, current)) throw new Error("Runtime trigger conditions changed before task admission");
	return rule.revision;
}

function worldEventPayload(event: RuntimeEvent, payload: Record<string, unknown>, now: Date): Record<string, unknown> | null {
	if (event.topic !== "world.observation.recorded") return payload;
	// Older external producers may include their complete fact directly in the event.
	if (typeof payload.observationId !== "string") return payload;
	const observation = getWorldObservation(payload.observationId, now);
	if (!observation || observation.entityId !== event.aggregateId) return null;
	const attributes = observation.payload.attributes && typeof observation.payload.attributes === "object" && !Array.isArray(observation.payload.attributes)
		? observation.payload.attributes as Record<string, unknown> : {};
	return { ...payload, observationId: observation.id, entityId: observation.entityId, source: observation.source,
		authorizationScope: observation.authorizationScope, observedAt: observation.observedAt,
		entityType: observation.payload.entityType, displayName: observation.payload.displayName, attributes,
		...(attributes.triggerDepth === 1 ? { triggerDepth: 1 } : {}) };
}

/** Qualify state-triggered actions against live evidence in the originating authorization scope. */
function currentTriggerConditionPayload(topic: string, payload: Record<string, unknown>, now: Date, db: DatabaseSync): Record<string, unknown> | null {
	if (topic !== "world.observation.recorded" || typeof payload.observationId !== "string") return payload;
	const observation = getWorldObservation(payload.observationId, now, db);
	if (!observation || (payload.entityId !== undefined && payload.entityId !== observation.entityId)) return null;
	const attributes = getScopedWorldAttributes(observation.entityId, [observation.authorizationScope], now, db);
	return { ...payload, source: observation.source, observedAt: observation.observedAt, authorizationScope: observation.authorizationScope, entityId: observation.entityId,
		entityType: observation.payload.entityType, attributes: Object.fromEntries(attributes.map((attribute) => [attribute.attribute, attribute.value])) };
}

function setPath(object: Record<string, unknown>, path: string[], value: unknown): void {
	if (path.some((segment) => unsafePathSegments.has(segment))) throw new Error("Unsafe trigger payload path");
	let current = object;
	for (const part of path.slice(0, -1)) {
		const next = current[part];
		if (!next || typeof next !== "object" || Array.isArray(next)) current[part] = {};
		current = current[part] as Record<string, unknown>;
	}
	if (path.length) current[path[path.length - 1]!] = value;
}

/** Persist only selected observation fields so a trigger does not fan out unrelated data. */
function triggerSourcePayload(rule: RuntimeTriggerRule, topic: string, original: Record<string, unknown>, enriched: Record<string, unknown>): Record<string, unknown> {
	if (topic !== "world.observation.recorded") return original;
	const selected: Record<string, unknown> = { ...original };
	for (const [path, expected] of Object.entries(JSON.parse(rule.match_json) as Record<string, unknown>)) {
		const value = getPath(enriched, path);
		if (value === undefined || JSON.stringify(value) !== JSON.stringify(expected)) continue;
		if (path.startsWith("attributes.")) setPath((selected.attributes ??= {}) as Record<string, unknown>, path.slice("attributes.".length).split("."), value);
		else if (!(path in selected)) selected[path] = value;
	}
	for (const key of ["observationId", "entityId", "source", "observedAt", "authorizationScope"]) {
		if (typeof enriched[key] === "string") selected[key] = enriched[key];
	}
	if (enriched.triggerDepth === 1) selected.triggerDepth = 1;
	return selected;
}

/** Persist a debounce candidate for each matching durable event. Delivery is idempotent by (event, rule). */
export function evaluateRuntimeTriggerEvent(event: RuntimeEvent, now = new Date()): number {
	if (event.topic?.startsWith("runtime.trigger.")) return 0;
	if (!event.id || !event.topic || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return 0;
	const originalPayload = event.payload as Record<string, unknown>;
	const payload = worldEventPayload(event, originalPayload, now);
	if (!payload) return 0;
	if (payload.triggerDepth === 1) return 0;
	const db = openDatabase();
	let matched = 0;
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const rules = db.prepare("SELECT * FROM runtime_trigger_rules WHERE enabled = 1 AND (topic = ? OR topic = '*') LIMIT ?").all(event.topic, MAX_RULES) as RuntimeTriggerRule[];
			for (const rule of rules) {
				if (!matches(rule, payload)) continue;
				const delivery = db.prepare("INSERT OR IGNORE INTO runtime_trigger_deliveries(event_id,rule_id,received_at) VALUES(?,?,?)").run(event.id, rule.id, now.toISOString());
				if (Number(delivery.changes) === 0) continue;
				db.prepare(`INSERT INTO runtime_trigger_state(rule_id,pending_event_id,pending_topic,pending_payload_json,pending_count,due_at,last_fired_at,updated_at)
					VALUES(?,?,?,?,1,?,NULL,?) ON CONFLICT(rule_id) DO UPDATE SET pending_event_id=excluded.pending_event_id,
					pending_topic=excluded.pending_topic,pending_payload_json=excluded.pending_payload_json,
					pending_count=runtime_trigger_state.pending_count+1,due_at=excluded.due_at,updated_at=excluded.updated_at`)
					.run(rule.id, event.id, event.topic, JSON.stringify(triggerSourcePayload(rule, event.topic, originalPayload, payload)), new Date(now.getTime() + rule.debounce_ms).toISOString(), now.toISOString());
				matched += 1;
			}
			db.exec("COMMIT");
			return matched;
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

/** Turn expired debounce candidates into durable trigger.fired events; cooldown remains restart-safe. */
export function processDueRuntimeTriggers(now = new Date(), limit = 100): number {
	assertNodeWritesEnabled();
	const db = openDatabase();
	let fired = 0;
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const candidates = db.prepare(`SELECT s.rule_id AS ruleId,s.pending_event_id AS eventId,s.pending_topic AS topic,
				s.pending_payload_json AS payload,s.pending_count AS pendingCount,s.due_at AS dueAt,s.last_fired_at AS lastFiredAt,
				r.name,r.action_json AS action,r.match_json AS matchJson,r.cooldown_ms AS cooldownMs,r.enabled,r.revision AS ruleRevision
				FROM runtime_trigger_state s JOIN runtime_trigger_rules r ON r.id=s.rule_id
				WHERE s.due_at IS NOT NULL AND s.due_at <= ? AND r.enabled=1 ORDER BY s.due_at,s.rule_id LIMIT ?`)
				.all(now.toISOString(), Math.max(1, Math.min(500, Math.trunc(limit)))) as Array<Record<string, unknown>>;
			for (const candidate of candidates) {
				if (String(candidate.topic).startsWith("runtime.trigger.")) {
					db.prepare(`UPDATE runtime_trigger_state SET pending_event_id=NULL,pending_topic=NULL,pending_payload_json=NULL,
						pending_count=0,due_at=NULL,updated_at=? WHERE rule_id=?`).run(now.toISOString(), String(candidate.ruleId));
					continue;
				}
				const sourcePayload = JSON.parse(String(candidate.payload)) as Record<string, unknown>;
				const current = currentTriggerConditionPayload(String(candidate.topic), sourcePayload, now, db);
				if (!current || !matches({ match_json: String(candidate.matchJson) }, current)) {
					db.prepare(`UPDATE runtime_trigger_state SET pending_event_id=NULL,pending_topic=NULL,pending_payload_json=NULL,
						pending_count=0,due_at=NULL,updated_at=? WHERE rule_id=?`).run(now.toISOString(), String(candidate.ruleId));
					continue;
				}
				const lastFiredAt = typeof candidate.lastFiredAt === "string" ? Date.parse(candidate.lastFiredAt) : NaN;
				const cooldownMs = Number(candidate.cooldownMs) || 0;
				if (Number.isFinite(lastFiredAt) && now.getTime() < lastFiredAt + cooldownMs) {
					db.prepare("UPDATE runtime_trigger_state SET due_at=?,updated_at=? WHERE rule_id=?")
					.run(new Date(lastFiredAt + cooldownMs).toISOString(), now.toISOString(), String(candidate.ruleId));
					continue;
				}
				const firingId = randomUUID();
				const payload = {
					firingId, ruleId: candidate.ruleId, ruleName: candidate.name, ruleRevision: Number(candidate.ruleRevision),
					sourceEventId: candidate.eventId, sourceTopic: candidate.topic,
					sourcePayload: JSON.parse(String(candidate.payload)),
					triggerDepth: 1,
					coalescedEventCount: Number(candidate.pendingCount) || 1,
					action: JSON.parse(String(candidate.action)),
				};
			const dedupeKey = `runtime-trigger:${String(candidate.ruleId)}:${firingId}`;
			db.prepare(`INSERT INTO runtime_outbox(id,topic,aggregate_id,dedupe_key,payload_json,created_at)
				VALUES(?, 'runtime.trigger.fired', ?, ?, ?, ?)`)
				.run(firingId, String(candidate.ruleId), dedupeKey, JSON.stringify(payload), now.toISOString());
			db.prepare(`UPDATE runtime_trigger_state SET pending_event_id=NULL,pending_topic=NULL,pending_payload_json=NULL,
				pending_count=0,due_at=NULL,last_fired_at=?,updated_at=? WHERE rule_id=?`)
				.run(now.toISOString(), now.toISOString(), String(candidate.ruleId));
			fired += 1;
			}
			db.exec("COMMIT");
			return fired;
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

export function recordRuntimeTriggerActionFailure(input: { firingId: string; ruleId: string; error: string }): void {
	assertNodeWritesEnabled();
	if (!/^[0-9a-f-]{36}$/i.test(input.firingId)) throw new Error("invalid runtime trigger firing id");
	const db = openDatabase();
	try {
		const now = new Date().toISOString();
		const payload = { firingId: input.firingId, ruleId: input.ruleId, error: input.error.slice(0, 2_000), failedAt: now };
		db.prepare(`INSERT OR IGNORE INTO runtime_outbox(id,topic,aggregate_id,dedupe_key,payload_json,created_at)
			VALUES(?, 'runtime.trigger.action_failed', ?, ?, ?, ?)`)
			.run(randomUUID(), input.ruleId, `runtime-trigger-action-failed:${input.firingId}`, JSON.stringify(payload), now);
	} finally { db.close(); }
}

export function startRuntimeTriggerEvaluator(pollMs = 250): void {
	const timer = setInterval(() => {
		try { processDueRuntimeTriggers(); }
		catch (error) { console.error(`[runtime-triggers] evaluation failed: ${error instanceof Error ? error.message : String(error)}`); }
	}, Math.max(100, pollMs));
	timer.unref();
}
