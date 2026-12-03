import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";
import { createSqliteUnitOfWork } from "./persistence.js";
import { WorldIdentityLinkInputSchema, WorldObservationInputSchema, WorldRetentionPolicyInputSchema, type WorldObservationInputContract, type WorldRelationInputContract } from "./contracts.js";

export type WorldRelationInput = WorldRelationInputContract;
export type WorldObservationInput = WorldObservationInputContract;

export type WorldRetentionPolicy = {
	entityType: string;
	authorizationScope: string;
	/** Zero disables policy-based expiry; an observation's explicit expiry still applies. */
	retentionMs: number;
	updatedAt: string;
};

export type WorkspaceWorldSummary = {
	workspace: string;
	displayName: string;
	observedAt: string;
	comparedWith?: string;
	attributes: Record<string, unknown>;
	changes: Array<{ attribute: string; from: unknown; to: unknown }>;
	relations: Array<{ predicate: "has_active_session"; objectType: "agent_session"; count: number }>;
};

const WORKSPACE_STATE_ATTRIBUTES = ["available", "activeSessionCount", "isRepository", "branch", "ahead", "behind", "changedFileCount", "stagedFileCount"] as const;

/** Return the latest observed workspace state and concrete changes from the prior observation. */
export function listWorkspaceWorldSummaries(limit = 50): WorkspaceWorldSummary[] {
	const db = openDatabase();
	const count = Math.max(1, Math.min(50, Math.trunc(limit)));
	const now = new Date().toISOString();
	try {
		const rows = db.prepare(`WITH ranked AS (
			SELECT o.authorization_scope AS authorizationScope,o.observed_at AS observedAt,o.payload_json AS payload,
				ROW_NUMBER() OVER(PARTITION BY o.authorization_scope ORDER BY o.observed_at DESC,o.recorded_at DESC,o.rowid DESC) AS rank
			FROM world_observations o JOIN world_entities e ON e.id=o.entity_id
			WHERE o.source='workspace-sensor' AND e.entity_type='workspace' AND o.authorization_scope LIKE 'local_workspace:%'
				AND (o.expires_at IS NULL OR o.expires_at>?)
		)
		SELECT authorizationScope,observedAt,payload,rank FROM ranked WHERE rank<=2
		ORDER BY authorizationScope,rank`).all(now) as Array<{ authorizationScope: string; observedAt: string; payload: string; rank: number }>;
		const grouped = new Map<string, Array<{ observedAt: string; attributes: Record<string, unknown> }>>();
		for (const row of rows) {
			const workspace = row.authorizationScope.slice("local_workspace:".length);
			if (!workspace) continue;
			let payload: Record<string, unknown>;
			try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { continue; }
			const rawAttributes = payload.attributes && typeof payload.attributes === "object" && !Array.isArray(payload.attributes) ? payload.attributes as Record<string, unknown> : {};
			const attributes = Object.fromEntries(WORKSPACE_STATE_ATTRIBUTES.flatMap((key) => Object.hasOwn(rawAttributes, key) ? [[key, rawAttributes[key]]] : []));
			const items = grouped.get(workspace) ?? [];
			items.push({ observedAt: row.observedAt, attributes });
			grouped.set(workspace, items);
		}
		return [...grouped.entries()].map(([workspace, observations]) => {
			observations.sort((left, right) => right.observedAt.localeCompare(left.observedAt));
			const latest = observations[0]!;
			const previous = observations[1];
			const changes = previous ? WORKSPACE_STATE_ATTRIBUTES.flatMap((attribute) => {
				const from = previous.attributes[attribute]; const to = latest.attributes[attribute];
				return Object.hasOwn(previous.attributes, attribute) && Object.hasOwn(latest.attributes, attribute) && !isDeepStrictEqual(from, to) ? [{ attribute, from, to }] : [];
			}) : [];
			const name = workspace.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || workspace;
			const entityId = worldEntityIdFor("workspace_path", workspace);
			const relationRows = db.prepare(`SELECT p.predicate, e.entity_type AS objectType, COUNT(*) AS count
				FROM world_relation_projection p JOIN world_entities e ON e.id=p.object_id
				JOIN world_observations evidence ON evidence.id=p.observation_id
				WHERE p.subject_id=? AND p.predicate='has_active_session' AND p.assertion='asserted'
					AND e.entity_type='agent_session' AND evidence.authorization_scope=?
					AND (evidence.expires_at IS NULL OR evidence.expires_at>?)
				GROUP BY p.predicate,e.entity_type`).all(entityId, `local_workspace:${workspace}`, now) as Array<{ predicate: "has_active_session"; objectType: "agent_session"; count: number }>;
			const relations = relationRows.map((relation) => ({ predicate: relation.predicate, objectType: relation.objectType, count: Number(relation.count) }));
			return { workspace, displayName: name, observedAt: latest.observedAt, ...(previous ? { comparedWith: previous.observedAt } : {}), attributes: latest.attributes, changes, relations };
		}).sort((left, right) => right.observedAt.localeCompare(left.observedAt)).slice(0, count);
	} finally { db.close(); }
}

const DEFAULT_WORLD_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_WORLD_RETENTION_MS = 10 * 365 * 24 * 60 * 60 * 1000;

function openDatabase(): DatabaseSync {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	return db;
}

function validateText(name: string, value: string, max = 300): string {
	const text = value.trim();
	if (!text || text.length > max) throw new Error(`${name} must contain 1-${max} characters`);
	return text;
}

function validateConfidence(value: number | undefined): number {
	const confidence = value ?? 1;
	if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error("confidence must be between 0 and 1");
	return confidence;
}

export function worldEntityIdFor(namespace: string, key: string): string {
	return `entity_${createHash("sha256").update(`${namespace}\0${key}`).digest("hex").slice(0, 32)}`;
}

function retentionPolicyMatches(policy: WorldRetentionPolicy, entityType: string, scope: string): { scopeRank: number; typeRank: number } | null {
	const typeRank = policy.entityType === entityType ? 1 : policy.entityType === "*" ? 0 : -1;
	if (typeRank < 0) return null;
	let scopeRank = -1;
	if (policy.authorizationScope === scope) scopeRank = 2;
	else if (policy.authorizationScope === "*") scopeRank = 0;
	else if (policy.authorizationScope.endsWith(":*") && scope.startsWith(policy.authorizationScope.slice(0, -1))) scopeRank = 1;
	return scopeRank < 0 ? null : { scopeRank, typeRank };
}

function selectWorldRetentionPolicy(policies: WorldRetentionPolicy[], entityType: string, scope: string): WorldRetentionPolicy | undefined {
	let selected: WorldRetentionPolicy | undefined;
	let selectedRank = { scopeRank: -1, typeRank: -1 };
	for (const policy of policies) {
		const rank = retentionPolicyMatches(policy, entityType, scope);
		if (rank && (rank.scopeRank > selectedRank.scopeRank || (rank.scopeRank === selectedRank.scopeRank && rank.typeRank > selectedRank.typeRank))) {
			selected = policy;
			selectedRank = rank;
		}
	}
	return selected;
}

function resolveWorldRetentionPolicy(db: DatabaseSync, entityType: string, scope: string): WorldRetentionPolicy | undefined {
	const policies = db.prepare("SELECT entity_type AS entityType,authorization_scope AS authorizationScope,retention_ms AS retentionMs,updated_at AS updatedAt FROM world_retention_policies")
		.all() as WorldRetentionPolicy[];
	return selectWorldRetentionPolicy(policies, entityType, scope);
}

/** Exact selectors and `scope-family:*` selectors allow specific data/scope retention rules. */
export function upsertWorldRetentionPolicy(input: { entityType: string; authorizationScope: string; retentionMs: number }): WorldRetentionPolicy {
	input = WorldRetentionPolicyInputSchema.parse(input);
	const entityType = input.entityType === "*" ? "*" : validateText("entityType", input.entityType, 100);
	const authorizationScope = input.authorizationScope === "*" ? "*" : validateText("authorizationScope", input.authorizationScope, 1000);
	if (!Number.isSafeInteger(input.retentionMs) || input.retentionMs < 0 || input.retentionMs > MAX_WORLD_RETENTION_MS) throw new Error(`retentionMs must be an integer between 0 and ${MAX_WORLD_RETENTION_MS} (0 means retain indefinitely)`);
	const db = openDatabase();
	try {
		const updatedAt = new Date().toISOString();
		db.exec("BEGIN IMMEDIATE");
		try {
		db.prepare(`INSERT INTO world_retention_policies(entity_type,authorization_scope,retention_ms,updated_at) VALUES(?,?,?,?)
			ON CONFLICT(entity_type,authorization_scope) DO UPDATE SET retention_ms=excluded.retention_ms,updated_at=excluded.updated_at`)
			.run(entityType, authorizationScope, input.retentionMs, updatedAt);
		// A shorter policy also caps already-recorded evidence. Existing earlier
		// expirations are retained, so changing a policy never extends old data.
		if (input.retentionMs > 0) {
			const policies = db.prepare("SELECT entity_type AS entityType,authorization_scope AS authorizationScope,retention_ms AS retentionMs,updated_at AS updatedAt FROM world_retention_policies")
				.all() as WorldRetentionPolicy[];
			const rows = db.prepare(`SELECT o.id,o.observed_at AS observedAt,o.expires_at AS expiresAt,
				e.entity_type AS entityType,o.authorization_scope AS authorizationScope
				FROM world_observations o JOIN world_entities e ON e.id=o.entity_id`).all() as Array<{ id: string; observedAt: string; expiresAt: string | null; entityType: string; authorizationScope: string }>;
			const updateExpiry = db.prepare("UPDATE world_observations SET expires_at=? WHERE id=?");
			for (const row of rows) {
				const selected = selectWorldRetentionPolicy(policies, row.entityType, row.authorizationScope);
				if (selected?.entityType !== entityType || selected.authorizationScope !== authorizationScope) continue;
				const observedAt = Date.parse(row.observedAt);
				if (!Number.isFinite(observedAt)) continue;
				const policyExpiry = new Date(observedAt + input.retentionMs).toISOString();
				if (!row.expiresAt || row.expiresAt > policyExpiry) updateExpiry.run(policyExpiry, row.id);
			}
		}
		db.exec("COMMIT");
		return { entityType, authorizationScope, retentionMs: input.retentionMs, updatedAt };
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

export function listWorldRetentionPolicies(): WorldRetentionPolicy[] {
	const db = openDatabase();
	try { return db.prepare("SELECT entity_type AS entityType,authorization_scope AS authorizationScope,retention_ms AS retentionMs,updated_at AS updatedAt FROM world_retention_policies ORDER BY entity_type,authorization_scope").all() as WorldRetentionPolicy[]; }
	finally { db.close(); }
}

export function deleteWorldRetentionPolicy(entityType: string, authorizationScope: string): boolean {
	if (entityType === "*" && authorizationScope === "*") throw new Error("The default world retention policy cannot be deleted");
	const db = openDatabase();
	try { return Number(db.prepare("DELETE FROM world_retention_policies WHERE entity_type=? AND authorization_scope=?").run(entityType, authorizationScope).changes) > 0; }
	finally { db.close(); }
}

function resolveEntityId(db: DatabaseSync, namespace: string, key: string): string {
	const link = db.prepare(`SELECT entity_id FROM world_identity_links WHERE source_namespace = ? AND source_key = ? AND state = 'active'
		ORDER BY created_at DESC LIMIT 1`).get(namespace, key) as undefined | { entity_id: string };
	return link?.entity_id ?? worldEntityIdFor(namespace, key);
}

function ensureEntity(db: DatabaseSync, id: string, entityType: string, displayName: string | null, observedAt: string): void {
	db.prepare(`INSERT INTO world_entities(id, entity_type, display_name, first_observed_at, last_observed_at)
		VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
		entity_type = CASE WHEN world_entities.entity_type = 'unknown' THEN excluded.entity_type ELSE world_entities.entity_type END,
		display_name = CASE WHEN excluded.last_observed_at >= world_entities.last_observed_at THEN COALESCE(excluded.display_name, world_entities.display_name) ELSE world_entities.display_name END,
		last_observed_at = MAX(world_entities.last_observed_at, excluded.last_observed_at),
		revision = world_entities.revision + CASE WHEN excluded.last_observed_at >= world_entities.last_observed_at THEN 1 ELSE 0 END`)
		.run(id, entityType, displayName, observedAt, observedAt);
}

export function recordWorldObservation(input: WorldObservationInput): { observationId: string; entityId: string; duplicate: boolean; revision: number } {
	input = WorldObservationInputSchema.parse(input);
	const source = validateText("source", input.source, 100);
	const sourceRef = validateText("sourceRef", input.sourceRef, 300);
	const namespace = validateText("sourceNamespace", input.sourceNamespace, 100);
	const sourceKey = validateText("sourceKey", input.sourceKey, 500);
	const entityType = validateText("entityType", input.entityType, 100);
	const scope = validateText("authorizationScope", input.authorizationScope, 1000);
	const observedAt = input.observedAt ? new Date(input.observedAt).toISOString() : new Date().toISOString();
	const requestedExpiresAt = input.expiresAt ? new Date(input.expiresAt).toISOString() : null;
	if (requestedExpiresAt && requestedExpiresAt <= observedAt) throw new Error("expiresAt must be later than observedAt");
	const confidence = validateConfidence(input.confidence);
	const attributes = input.attributes ?? {};
	if (!attributes || Array.isArray(attributes) || typeof attributes !== "object") throw new Error("attributes must be an object");
	if (Buffer.byteLength(JSON.stringify(attributes)) > 64 * 1024) throw new Error("observation attributes exceed 64 KiB");
	for (const key of Object.keys(attributes)) validateText("attribute name", key, 100);
	const displayName = input.displayName === undefined ? null : validateText("displayName", input.displayName, 500);
	const relations = input.relations ?? [];
	if (relations.length > 100) throw new Error("an observation may contain at most 100 relations");
	for (const relation of relations) {
		validateText("relation predicate", relation.predicate, 120);
		validateText("relation namespace", relation.objectNamespace, 100);
		validateText("relation key", relation.objectKey, 500);
		validateConfidence(relation.confidence);
	}
	const db = openDatabase();
	const observationId = randomUUID();
	const recordedAt = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const payload = { source, sourceRef, sourceNamespace: namespace, sourceKey, entityType, displayName, attributes, relations };
		const prior = db.prepare(`SELECT id, entity_id AS entityId, payload_json AS payloadJson, confidence, authorization_scope AS authorizationScope, observed_at AS observedAt
			FROM world_observations WHERE source = ? AND source_ref = ?`).get(source, sourceRef) as undefined | { id: string; entityId: string; payloadJson: string; confidence: number; authorizationScope: string; observedAt: string };
		if (prior) {
			const storedPayload = JSON.parse(prior.payloadJson) as Record<string, unknown>;
			const requestedPayload = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
			if (!isDeepStrictEqual(storedPayload, requestedPayload)
				|| prior.confidence !== confidence
				|| prior.authorizationScope !== scope
				|| (input.observedAt !== undefined && prior.observedAt !== observedAt)) {
				throw new Error("World observation source identity was reused with different content");
			}
			const revision = db.prepare("SELECT revision FROM world_entities WHERE id = ?").get(prior.entityId) as { revision: number };
			db.exec("COMMIT");
			return { observationId: prior.id, entityId: prior.entityId, duplicate: true, revision: revision.revision };
		}
		const retentionMs = resolveWorldRetentionPolicy(db, entityType, scope)?.retentionMs ?? DEFAULT_WORLD_RETENTION_MS;
		const policyExpiresAt = retentionMs === 0 ? null : new Date(Date.parse(observedAt) + retentionMs).toISOString();
		const expiresAt = requestedExpiresAt && policyExpiresAt
			? (requestedExpiresAt < policyExpiresAt ? requestedExpiresAt : policyExpiresAt)
			: requestedExpiresAt ?? policyExpiresAt;
		const subjectId = resolveEntityId(db, namespace, sourceKey);
		ensureEntity(db, subjectId, entityType, displayName, observedAt);
		db.prepare(`INSERT INTO world_observations
			(id, source, source_ref, entity_id, observation_type, payload_json, confidence, authorization_scope, observed_at, recorded_at, expires_at)
			VALUES (?, ?, ?, ?, 'entity.snapshot', ?, ?, ?, ?, ?, ?)`)
			.run(observationId, source, sourceRef, subjectId, JSON.stringify(payload), confidence, scope, observedAt, recordedAt, expiresAt);
		const setAttribute = db.prepare(`INSERT INTO world_attribute_projection(entity_id, attribute, value_json, observation_id, observed_at, revision)
			VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(entity_id, attribute) DO UPDATE SET
			value_json = excluded.value_json, observation_id = excluded.observation_id,
			observed_at = excluded.observed_at, revision = world_attribute_projection.revision + 1
			WHERE excluded.observed_at >= world_attribute_projection.observed_at`);
		for (const [attribute, value] of Object.entries(attributes)) setAttribute.run(subjectId, attribute, JSON.stringify(value), observationId, observedAt);
		const insertRelation = db.prepare(`INSERT OR IGNORE INTO world_relations
			(id, subject_id, predicate, object_id, observation_id, confidence, observed_at, assertion)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
		const projectRelation = db.prepare(`INSERT INTO world_relation_projection(subject_id, predicate, object_id, observation_id, confidence, observed_at, assertion)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(subject_id, predicate, object_id) DO UPDATE SET
			observation_id = excluded.observation_id, confidence = excluded.confidence,
			observed_at = excluded.observed_at, assertion = excluded.assertion
			WHERE excluded.observed_at >= world_relation_projection.observed_at`);
		for (const relation of relations) {
			const objectId = resolveEntityId(db, relation.objectNamespace, relation.objectKey);
			ensureEntity(db, objectId, relation.objectType ?? "unknown", null, observedAt);
			const relationId = randomUUID();
			const assertion = relation.assertion ?? "asserted";
			const relationConfidence = validateConfidence(relation.confidence);
			insertRelation.run(relationId, subjectId, relation.predicate, objectId, observationId, relationConfidence, observedAt, assertion);
			projectRelation.run(subjectId, relation.predicate, objectId, observationId, relationConfidence, observedAt, assertion);
		}
		const current = db.prepare("SELECT revision FROM world_entities WHERE id = ?").get(subjectId) as { revision: number };
		createSqliteUnitOfWork(db).runtimeOutbox.append({
			id: randomUUID(), topic: "world.observation.recorded", aggregateId: subjectId,
			dedupeKey: `world-observation:${observationId}`,
			payloadJson: JSON.stringify({ observationId, entityId: subjectId, source, observedAt, revision: current.revision }), createdAt: recordedAt,
		});
		db.exec("COMMIT");
		return { observationId, entityId: subjectId, duplicate: false, revision: current.revision };
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function createWorldIdentityLink(input: { sourceNamespace: string; sourceKey: string; entityId: string; confidence?: number; evidenceObservationId?: string }): string {
	input = WorldIdentityLinkInputSchema.parse(input);
	const namespace = validateText("sourceNamespace", input.sourceNamespace, 100);
	const sourceKey = validateText("sourceKey", input.sourceKey, 500);
	const confidence = validateConfidence(input.confidence);
	const db = openDatabase();
	const id = randomUUID();
	const createdAt = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const target = db.prepare("SELECT id FROM world_entities WHERE id = ?").get(input.entityId);
		if (!target) throw new Error("Identity link target entity does not exist");
		db.prepare(`UPDATE world_identity_links SET state = 'revoked', revoked_at = ?, revoke_reason = 'Superseded by a newer identity link'
			WHERE source_namespace = ? AND source_key = ? AND state = 'active'`).run(createdAt, namespace, sourceKey);
		db.prepare(`INSERT INTO world_identity_links(id, source_namespace, source_key, entity_id, confidence, evidence_observation_id, state, created_at)
			VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`)
			.run(id, namespace, sourceKey, input.entityId, confidence, input.evidenceObservationId ?? null, createdAt);
		createSqliteUnitOfWork(db).runtimeOutbox.append({
			id: randomUUID(), topic: "world.identity_link.created", aggregateId: input.entityId,
			dedupeKey: `world-identity-link:${id}`,
			payloadJson: JSON.stringify({ linkId: id, namespace, sourceKey, entityId: input.entityId }), createdAt,
		});
		db.exec("COMMIT");
		return id;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function revokeWorldIdentityLink(linkId: string, reason = "Revoked by user"): boolean {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const result = db.prepare("UPDATE world_identity_links SET state = 'revoked', revoked_at = ?, revoke_reason = ? WHERE id = ? AND state = 'active'")
			.run(now, reason.slice(0, 500), linkId);
		if (Number(result.changes) > 0) {
			const link = db.prepare("SELECT entity_id FROM world_identity_links WHERE id = ?").get(linkId) as { entity_id: string };
			createSqliteUnitOfWork(db).runtimeOutbox.append({
				id: randomUUID(), topic: "world.identity_link.revoked", aggregateId: link.entity_id,
				dedupeKey: `world-identity-link-revoked:${linkId}`,
				payloadJson: JSON.stringify({ linkId, reason: reason.slice(0, 500) }), createdAt: now,
			});
		}
		db.exec("COMMIT");
		return Number(result.changes) > 0;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function getWorldEntity(entityId: string, at = new Date()): Record<string, unknown> | null {
	const now = at.toISOString();
	const expiryProbe = openDatabase();
	let hasExpiredEvidence = false;
	try {
		hasExpiredEvidence = Boolean(expiryProbe.prepare("SELECT 1 FROM world_observations WHERE entity_id=? AND expires_at IS NOT NULL AND expires_at<=? LIMIT 1").get(entityId, now));
	} finally { expiryProbe.close(); }
	if (hasExpiredEvidence) pruneExpiredWorldObservations(at, entityId);
	const db = openDatabase();
	try {
		const entity = db.prepare(`SELECT e.id, e.entity_type AS entityType,
			(SELECT json_extract(o.payload_json, '$.displayName') FROM world_observations o WHERE o.entity_id=e.id
				AND (o.expires_at IS NULL OR o.expires_at>?) AND json_type(o.payload_json, '$.displayName')='text'
				ORDER BY o.observed_at DESC,o.recorded_at DESC,o.id DESC LIMIT 1) AS displayName,
			e.first_observed_at AS firstObservedAt,e.last_observed_at AS lastObservedAt,e.revision
			FROM world_entities e WHERE e.id = ?`).get(now, entityId) as Record<string, unknown> | undefined;
		if (!entity) return null;
		const attributes = db.prepare(`SELECT p.attribute,p.value_json AS value,p.observation_id AS observationId,p.observed_at AS observedAt,p.revision
			FROM world_attribute_projection p JOIN world_observations evidence ON evidence.id=p.observation_id
			WHERE p.entity_id=? AND (evidence.expires_at IS NULL OR evidence.expires_at>?) ORDER BY p.attribute`).all(entityId, now) as Array<Record<string, unknown>>;
		const relations = db.prepare(`SELECT p.predicate, p.object_id AS objectId, o.entity_type AS objectType,
			p.observation_id AS observationId, p.confidence, p.observed_at AS observedAt, p.assertion
			FROM world_relation_projection p JOIN world_entities o ON o.id = p.object_id
			JOIN world_observations evidence ON evidence.id=p.observation_id
			WHERE p.subject_id = ? AND (evidence.expires_at IS NULL OR evidence.expires_at>?) ORDER BY p.predicate, p.object_id`).all(entityId, now) as Array<Record<string, unknown>>;
		const links = db.prepare(`SELECT id, source_namespace AS sourceNamespace, source_key AS sourceKey, confidence, state, created_at AS createdAt
			FROM world_identity_links WHERE entity_id = ? ORDER BY created_at DESC`).all(entityId) as Array<Record<string, unknown>>;
		return { ...entity, attributes: attributes.map((item) => ({ ...item, value: JSON.parse(String(item.value)) })), relations, identityLinks: links };
	} finally { db.close(); }
}

export type ScopedWorldAttribute = {
	attribute: string; value: unknown; observationId: string; observedAt: string; source: string; authorizationScope: string;
};

/**
 * Select the latest live evidence within the caller's scopes, including older eligible evidence
 * hidden by a global projection.
 *
 * The scoped scan below re-expands `json_each` over every observation of the entity and ranks them
 * with a window function. That is correct but it scales with history: the per-minute system-memory
 * sensor left ~11k rows on one entity and every turn paid ~600ms for a 6-attribute answer.
 *
 * `world_attribute_projection` already holds the newest observation per attribute and is maintained
 * by every write, so it answers the common case in one indexed join. It is only consulted for
 * attributes whose projected row is inside the caller's scopes *and* still live; anything else
 * (another scope observed it later, or the newest evidence expired) falls back to the full scan,
 * which keeps the "expiry reveals earlier authorized evidence" semantics intact.
 */
export function getScopedWorldAttributes(entityId: string, authorizationScopes: string[], at = new Date(), connection?: DatabaseSync): ScopedWorldAttribute[] {
	if (authorizationScopes.length === 0) return [];
	if (authorizationScopes.length > 50) throw new Error("At most 50 observation scopes may be selected");
	const scopes = authorizationScopes.map((scope) => validateText("authorizationScope", scope, 1000));
	const nowText = at.toISOString();
	const db = connection ?? openDatabase();
	const scanScopedEvidence = (onlyAttributes?: string[]): Array<Omit<ScopedWorldAttribute, "value"> & { valueJson: string }> => db.prepare(`WITH eligible AS (
			SELECT a.key AS attribute,
				CASE a.type WHEN 'object' THEN a.value WHEN 'array' THEN a.value
				WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'null' THEN 'null' ELSE json_quote(a.value) END AS valueJson,
				o.id AS observationId,o.observed_at AS observedAt,o.source,o.authorization_scope AS authorizationScope,
				ROW_NUMBER() OVER(PARTITION BY a.key ORDER BY o.observed_at DESC,o.recorded_at DESC,o.rowid DESC) AS rank
			FROM world_observations o, json_each(o.payload_json, '$.attributes') a
			WHERE o.entity_id=? AND o.authorization_scope IN (${scopes.map(() => "?").join(",")})
				AND (o.expires_at IS NULL OR o.expires_at>?)
				${onlyAttributes?.length ? `AND a.key IN (${onlyAttributes.map(() => "?").join(",")})` : ""}
		) SELECT attribute,valueJson,observationId,observedAt,source,authorizationScope FROM eligible WHERE rank=1 ORDER BY attribute`)
		.all(entityId, ...scopes, nowText, ...(onlyAttributes?.length ? onlyAttributes : [])) as Array<Omit<ScopedWorldAttribute, "value"> & { valueJson: string }>;
	try {
		const projectedAttributes = (db.prepare("SELECT DISTINCT attribute FROM world_attribute_projection WHERE entity_id=?").all(entityId) as Array<{ attribute: string }>)
			.map((row) => row.attribute);
		// No projection means legacy or never-projected evidence: fall back to the full scoped scan.
		if (projectedAttributes.length === 0) return scanScopedEvidence().map(({ valueJson, ...row }) => ({ ...row, value: JSON.parse(valueJson) }));
		const projected = db.prepare(`SELECT p.attribute AS attribute,p.value_json AS valueJson,p.observation_id AS observationId,
				p.observed_at AS observedAt,o.source AS source,o.authorization_scope AS authorizationScope
			FROM world_attribute_projection p JOIN world_observations o ON o.id=p.observation_id
			WHERE p.entity_id=? AND o.authorization_scope IN (${scopes.map(() => "?").join(",")})
				AND (o.expires_at IS NULL OR o.expires_at>?)`)
			.all(entityId, ...scopes, nowText) as Array<Omit<ScopedWorldAttribute, "value"> & { valueJson: string }>;
		const covered = new Set(projected.map((row) => row.attribute));
		const uncovered = projectedAttributes.filter((attribute) => !covered.has(attribute));
		const rows = uncovered.length > 0 ? [...projected, ...scanScopedEvidence(uncovered)] : projected;
		return rows
			.map(({ valueJson, ...row }) => ({ ...row, value: JSON.parse(valueJson) }))
			.sort((left, right) => left.attribute.localeCompare(right.attribute));
	} finally { if (!connection) db.close(); }
}

export function getWorldObservation(observationId: string, at = new Date(), connection?: DatabaseSync): {
	id: string; entityId: string; source: string; authorizationScope: string; observedAt: string; payload: Record<string, unknown>;
} | null {
	const db = connection ?? openDatabase();
	try {
		const row = db.prepare(`SELECT id,entity_id AS entityId,source,authorization_scope AS authorizationScope,
			observed_at AS observedAt,payload_json AS payload FROM world_observations
			WHERE id=? AND (expires_at IS NULL OR expires_at>?)`).get(observationId, at.toISOString()) as
			{ id: string; entityId: string; source: string; authorizationScope: string; observedAt: string; payload: string } | undefined;
		return row ? { ...row, payload: JSON.parse(row.payload) } : null;
	} finally { if (!connection) db.close(); }
}

export function listWorldObservations(options: { entityId?: string; limit?: number } = {}): Record<string, unknown>[] {
	const db = openDatabase();
	const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
	const now = new Date().toISOString();
	try {
		const rows = options.entityId
			? db.prepare(`SELECT id, source, source_ref AS sourceRef, entity_id AS entityId, observation_type AS type,
				payload_json AS payload, confidence, authorization_scope AS authorizationScope, observed_at AS observedAt,
				recorded_at AS recordedAt, expires_at AS expiresAt FROM world_observations WHERE entity_id = ? AND (expires_at IS NULL OR expires_at>?) ORDER BY observed_at DESC LIMIT ?`).all(options.entityId, now, limit)
			: db.prepare(`SELECT id, source, source_ref AS sourceRef, entity_id AS entityId, observation_type AS type,
				payload_json AS payload, confidence, authorization_scope AS authorizationScope, observed_at AS observedAt,
				recorded_at AS recordedAt, expires_at AS expiresAt FROM world_observations WHERE expires_at IS NULL OR expires_at>? ORDER BY observed_at DESC LIMIT ?`).all(now, limit);
		return rows.map((row) => {
			const observation = row as Record<string, unknown>;
			return { ...observation, payload: JSON.parse(String(observation.payload)) };
		});
	} finally { db.close(); }
}

export function claimRuntimeOutbox(consumer: string, limit = 100, leaseMs = 30_000): Record<string, unknown>[] {
	const now = new Date();
	const nowText = now.toISOString();
	const leaseUntil = new Date(now.getTime() + Math.max(1000, Math.min(300_000, leaseMs))).toISOString();
	const count = Math.max(1, Math.min(500, Math.trunc(limit)));
	const db = openDatabase();
	try {
		db.exec("BEGIN IMMEDIATE");
		const rows = db.prepare(`SELECT id FROM runtime_outbox WHERE delivered_at IS NULL AND (claimed_by IS NULL OR claim_until <= ?)
			ORDER BY created_at, id LIMIT ?`).all(nowText, count) as Array<{ id: string }>;
		const claim = db.prepare("UPDATE runtime_outbox SET claimed_by = ?, claim_until = ?, attempts = attempts + 1 WHERE id = ? AND delivered_at IS NULL AND (claimed_by IS NULL OR claim_until <= ?)");
		const selected: string[] = [];
		for (const row of rows) if (Number(claim.run(consumer, leaseUntil, row.id, nowText).changes) === 1) selected.push(row.id);
		const events = selected.length ? db.prepare(`SELECT id, topic, aggregate_id AS aggregateId, payload_json AS payload, created_at AS createdAt, attempts
			FROM runtime_outbox WHERE claimed_by = ? AND id IN (${selected.map(() => "?").join(",")}) ORDER BY created_at, id`).all(consumer, ...selected) as Array<Record<string, unknown>> : [];
		db.exec("COMMIT");
		return events.map((event) => ({ kind: "event", ...event, payload: JSON.parse(String(event.payload)) }));
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function listRuntimeEvents(limit = 100): Record<string, unknown>[] {
	const db = openDatabase();
	const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
	try {
		const events = db.prepare(`SELECT id, topic, aggregate_id AS aggregateId, payload_json AS payload,
			created_at AS createdAt, attempts, delivered_at AS deliveredAt FROM runtime_outbox ORDER BY created_at DESC LIMIT ?`).all(boundedLimit) as Array<Record<string, unknown>>;
		const traces = db.prepare(`SELECT id,run_id AS runId,step_run_id AS stepRunId,sequence,
			event_type AS eventType,summary,details_json AS detailsJson,created_at AS createdAt
			FROM task_run_events ORDER BY created_at DESC,sequence DESC LIMIT ?`).all(boundedLimit) as Array<Record<string, unknown>>;
		const conversations = db.prepare(`SELECT id,session_id AS sessionId,sequence,event_type AS eventType,
			summary,details_json AS detailsJson,created_at AS createdAt
			FROM conversation_trace_events ORDER BY created_at DESC,sequence DESC LIMIT ?`).all(boundedLimit) as Array<Record<string, unknown>>;
		const actions = db.prepare(`SELECT a.id AS auditId,a.resource_id AS authorizationId,a.event_type AS eventType,
			a.created_at AS createdAt,auth.capability,auth.action,m.session_id AS sessionId,m.id AS mandateId
			FROM security_audit a LEFT JOIN action_authorizations auth ON auth.id=a.resource_id
			LEFT JOIN execution_mandates m ON m.id=auth.mandate_id
			WHERE a.event_type LIKE 'action.%' ORDER BY a.created_at DESC LIMIT ?`).all(boundedLimit) as Array<Record<string, unknown>>;
		const merged: Array<Record<string, unknown>> = [
			...events.map((event) => ({ kind: "event", ...event, payload: JSON.parse(String(event.payload)) })),
			...traces.map((trace) => ({
				kind: "trace",
				id: String(trace.id),
				topic: "task.run.trace",
				aggregateId: String(trace.runId),
				createdAt: String(trace.createdAt),
				payload: {
					eventType: String(trace.eventType),
					summary: String(trace.summary),
					details: JSON.parse(String(trace.detailsJson)),
					stepRunId: trace.stepRunId == null ? null : String(trace.stepRunId),
					sequence: Number(trace.sequence),
				},
			})),
			...conversations.map((trace) => ({
				kind: "trace",
				id: String(trace.id),
				topic: "conversation.trace",
				aggregateId: String(trace.sessionId),
				createdAt: String(trace.createdAt),
				payload: {
					eventType: String(trace.eventType),
					summary: String(trace.summary),
					details: JSON.parse(String(trace.detailsJson)),
					sequence: Number(trace.sequence),
				},
			})),
			...actions.map((action) => ({
				kind: "trace",
				id: String(action.auditId),
				topic: "security.action",
				aggregateId: String(action.sessionId ?? action.mandateId ?? action.authorizationId ?? action.auditId),
				createdAt: String(action.createdAt),
				payload: {
					eventType: String(action.eventType),
					summary: `${action.capability ? `${String(action.capability)} · ` : ""}${action.action ? String(action.action) : "授权状态变更"} · ${String(action.eventType).slice("action.".length)}`,
					details: {
						...(action.authorizationId ? { authorizationId: String(action.authorizationId) } : {}),
						...(action.capability ? { capability: String(action.capability) } : {}),
						...(action.action ? { action: String(action.action) } : {}),
					},
				},
			})),
		];
		return merged.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)) || String(right.id).localeCompare(String(left.id))).slice(0, boundedLimit);
	} finally { db.close(); }
}

export function acknowledgeRuntimeOutbox(id: string, consumer: string): boolean {
	const db = openDatabase();
	try {
		const result = db.prepare("UPDATE runtime_outbox SET delivered_at = ?, claimed_by = NULL, claim_until = NULL WHERE id = ? AND claimed_by = ? AND delivered_at IS NULL")
			.run(new Date().toISOString(), id, consumer);
		return Number(result.changes) === 1;
	} finally { db.close(); }
}

/** Keep a failed outbox claim leased through its retry backoff. */
export function deferRuntimeOutbox(id: string, consumer: string, delayMs: number): boolean {
	const db = openDatabase();
	const boundedDelay = Math.max(100, Math.min(300_000, Math.trunc(delayMs)));
	try {
		const result = db.prepare(`UPDATE runtime_outbox SET claim_until=? WHERE id=? AND claimed_by=? AND delivered_at IS NULL`)
			.run(new Date(Date.now() + boundedDelay).toISOString(), id, consumer);
		return Number(result.changes) === 1;
	} finally { db.close(); }
}

function rebuildEntityProjections(db: DatabaseSync, entityId: string): void {
	const revisions = new Map((db.prepare("SELECT attribute,revision FROM world_attribute_projection WHERE entity_id=?").all(entityId) as Array<{ attribute: string; revision: number }>).map((row) => [row.attribute, row.revision]));
	db.prepare("DELETE FROM world_attribute_projection WHERE entity_id=?").run(entityId);
	const observations = db.prepare(`SELECT id,payload_json AS payload,observed_at AS observedAt FROM world_observations
		WHERE entity_id=? ORDER BY observed_at,recorded_at,id`).all(entityId) as Array<{ id: string; payload: string; observedAt: string }>;
	const attributes = new Map<string, { value: unknown; observationId: string; observedAt: string }>();
	for (const observation of observations) {
		const payload = JSON.parse(observation.payload) as { attributes?: Record<string, unknown> };
		for (const [attribute, value] of Object.entries(payload.attributes ?? {})) {
			const current = attributes.get(attribute);
			if (!current || observation.observedAt >= current.observedAt) attributes.set(attribute, { value, observationId: observation.id, observedAt: observation.observedAt });
		}
	}
	const insertAttribute = db.prepare(`INSERT INTO world_attribute_projection(entity_id,attribute,value_json,observation_id,observed_at,revision)
		VALUES(?,?,?,?,?,?)`);
	for (const [attribute, projection] of attributes) insertAttribute.run(entityId, attribute, JSON.stringify(projection.value), projection.observationId, projection.observedAt, (revisions.get(attribute) ?? 0) + 1);

	db.prepare("DELETE FROM world_relation_projection WHERE subject_id=?").run(entityId);
	const relationFacts = db.prepare(`SELECT r.subject_id AS subjectId,r.predicate,r.object_id AS objectId,r.observation_id AS observationId,r.confidence,r.observed_at AS observedAt,r.assertion
		FROM world_relations r JOIN world_observations o ON o.id=r.observation_id
		WHERE r.subject_id=? ORDER BY r.observed_at,o.recorded_at,r.id`).all(entityId) as Array<{ subjectId: string; predicate: string; objectId: string; observationId: string; confidence: number; observedAt: string; assertion: string }>;
	const relations = new Map<string, typeof relationFacts[number]>();
	for (const relation of relationFacts) relations.set(JSON.stringify([relation.subjectId, relation.predicate, relation.objectId]), relation);
	const insertRelation = db.prepare(`INSERT INTO world_relation_projection(subject_id,predicate,object_id,observation_id,confidence,observed_at,assertion)
		VALUES(?,?,?,?,?,?,?)`);
	for (const relation of relations.values()) insertRelation.run(relation.subjectId, relation.predicate, relation.objectId, relation.observationId, relation.confidence, relation.observedAt, relation.assertion);
}

/** Expire observations and reproject surviving evidence so TTLs reveal the next valid fact. */
export function pruneExpiredWorldObservations(now = new Date(), onlyEntityId?: string): number {
	const db = openDatabase();
	const nowText = now.toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const rows = (onlyEntityId
			? db.prepare("SELECT id, entity_id FROM world_observations WHERE entity_id=? AND expires_at IS NOT NULL AND expires_at<=?").all(onlyEntityId, nowText)
			: db.prepare("SELECT id, entity_id FROM world_observations WHERE expires_at IS NOT NULL AND expires_at<=?").all(nowText)) as Array<{ id: string; entity_id: string }>;
		const affectedEntities = new Set<string>();
		for (const row of rows) {
			affectedEntities.add(row.entity_id);
			db.prepare("DELETE FROM world_attribute_projection WHERE observation_id = ?").run(row.id);
			db.prepare("DELETE FROM world_relation_projection WHERE observation_id = ?").run(row.id);
			db.prepare("DELETE FROM world_relations WHERE observation_id = ?").run(row.id);
			db.prepare("UPDATE world_identity_links SET evidence_observation_id = NULL WHERE evidence_observation_id = ?").run(row.id);
			db.prepare("DELETE FROM world_observations WHERE id = ?").run(row.id);
			createSqliteUnitOfWork(db).runtimeOutbox.append({
				id: randomUUID(), topic: "world.observation.expired", aggregateId: row.entity_id,
				dedupeKey: `world-observation-expired:${row.id}`,
				payloadJson: JSON.stringify({ observationId: row.id, entityId: row.entity_id, expiredAt: nowText }), createdAt: nowText,
			});
		}
		for (const entityId of affectedEntities) {
			rebuildEntityProjections(db, entityId);
			db.prepare(`UPDATE world_entities SET display_name = (SELECT json_extract(payload_json, '$.displayName') FROM world_observations
				WHERE entity_id = ? AND (expires_at IS NULL OR expires_at>?) AND json_type(payload_json, '$.displayName')='text'
				ORDER BY observed_at DESC,recorded_at DESC,id DESC LIMIT 1), revision = revision + 1 WHERE id = ?`).run(entityId, nowText, entityId);
		}
		db.exec("COMMIT");
		return rows.length;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

function entityAttributesMap(entity: Record<string, unknown> | null): Record<string, unknown> {
	if (!entity || !Array.isArray(entity.attributes)) return {};
	const result: Record<string, unknown> = {};
	for (const item of entity.attributes as Array<{ attribute?: unknown; value?: unknown }>) {
		if (typeof item?.attribute === "string") result[item.attribute] = item.value;
	}
	return result;
}

export type WorldLiveSnapshot = {
	memory: {
		totalBytes: number;
		freePercent: number;
		sampleSource: string;
		topProcesses: Array<{ name: string; pid: number; rssMb: number; processCount: number }>;
		observedAt: string;
	} | null;
	disk: {
		totalGb: number;
		availableGb: number;
		usedPercent: number;
		mountPoint: string;
		observedAt: string;
	} | null;
	battery: {
		hasBattery: boolean;
		percent: number | null;
		charging: boolean;
		powerSource: "ac" | "battery" | "unknown";
		observedAt: string;
	} | null;
	frontmostApp: {
		appName: string;
		observedAt: string;
	} | null;
	recentDownloads: {
		count: number;
		files: Array<{ name: string; path: string; sizeBytes: number; modifiedAt: string }>;
		observedAt: string;
	} | null;
	workspaces: WorkspaceWorldSummary[];
	recentObservations: Array<{
		id: string;
		source: string;
		entityId: string;
		entityType: string;
		displayName: string;
		authorizationScope: string;
		observedAt: string;
	}>;
	entityCount: number;
	updatedAt: string;
};

export function getWorldLiveSnapshot(observationLimit = 8): WorldLiveSnapshot {
	const now = new Date();
	const memoryEntity = getWorldEntity(worldEntityIdFor("system_resource", "system_memory"), now);
	const memoryAttrs = entityAttributesMap(memoryEntity);
	const diskEntity = getWorldEntity(worldEntityIdFor("system_resource", "system_disk"), now);
	const diskAttrs = entityAttributesMap(diskEntity);
	const batteryEntity = getWorldEntity(worldEntityIdFor("system_resource", "system_battery"), now);
	const batteryAttrs = entityAttributesMap(batteryEntity);
	const appEntity = getWorldEntity(worldEntityIdFor("macos_context", "frontmost_app"), now);
	const appAttrs = entityAttributesMap(appEntity);
	const downloadsEntity = getWorldEntity(worldEntityIdFor("local_files", "recent_downloads"), now);
	const downloadsAttrs = entityAttributesMap(downloadsEntity);

	const db = openDatabase();
	let entityCount = 0;
	let recentObservations: WorldLiveSnapshot["recentObservations"] = [];
	try {
		const countRow = db.prepare("SELECT COUNT(*) as count FROM world_entities").get() as { count?: number } | undefined;
		entityCount = Number(countRow?.count ?? 0);
		const safeLimit = Math.max(1, Math.min(30, Math.trunc(observationLimit)));
		const obsRows = db.prepare(`SELECT o.id, o.source, o.entity_id, o.authorization_scope, o.observed_at,
			COALESCE(e.entity_type, 'unknown') AS entity_type, COALESCE(e.display_name, o.entity_id) AS display_name
			FROM world_observations o LEFT JOIN world_entities e ON e.id = o.entity_id
			WHERE o.expires_at IS NULL OR o.expires_at > ?
			ORDER BY o.observed_at DESC, o.recorded_at DESC LIMIT ?`).all(now.toISOString(), safeLimit) as Array<Record<string, unknown>>;
		recentObservations = obsRows.map((row) => ({
			id: String(row.id ?? ""),
			source: String(row.source ?? ""),
			entityId: String(row.entity_id ?? ""),
			entityType: String(row.entity_type ?? "unknown"),
			displayName: String(row.display_name ?? row.entity_id ?? ""),
			authorizationScope: String(row.authorization_scope ?? ""),
			observedAt: String(row.observed_at ?? ""),
		}));
	} finally {
		db.close();
	}

	return {
		memory: typeof memoryAttrs.totalBytes === "number" && typeof memoryAttrs.freePercent === "number"
			? {
				totalBytes: memoryAttrs.totalBytes,
				freePercent: memoryAttrs.freePercent,
				sampleSource: typeof memoryAttrs.sampleSource === "string" ? memoryAttrs.sampleSource : "os_memory",
				topProcesses: Array.isArray(memoryAttrs.topProcesses) ? memoryAttrs.topProcesses as Array<{ name: string; pid: number; rssMb: number; processCount: number }> : [],
				observedAt: String(memoryEntity?.lastObservedAt ?? now.toISOString()),
			}
			: null,
		disk: typeof diskAttrs.totalGb === "number" && typeof diskAttrs.availableGb === "number"
			? {
				totalGb: diskAttrs.totalGb,
				availableGb: diskAttrs.availableGb,
				usedPercent: typeof diskAttrs.usedPercent === "number" ? diskAttrs.usedPercent : 0,
				mountPoint: typeof diskAttrs.mountPoint === "string" ? diskAttrs.mountPoint : "/",
				observedAt: String(diskEntity?.lastObservedAt ?? now.toISOString()),
			}
			: null,
		battery: typeof batteryAttrs.hasBattery === "boolean"
			? {
				hasBattery: batteryAttrs.hasBattery,
				percent: typeof batteryAttrs.percent === "number" ? batteryAttrs.percent : null,
				charging: batteryAttrs.charging === true,
				powerSource: batteryAttrs.powerSource === "ac" || batteryAttrs.powerSource === "battery" ? batteryAttrs.powerSource : "unknown",
				observedAt: String(batteryEntity?.lastObservedAt ?? now.toISOString()),
			}
			: null,
		frontmostApp: typeof appAttrs.appName === "string" && appAttrs.appName.trim()
			? {
				appName: appAttrs.appName,
				observedAt: String(appEntity?.lastObservedAt ?? now.toISOString()),
			}
			: null,
		recentDownloads: Array.isArray(downloadsAttrs.files)
			? {
				count: typeof downloadsAttrs.count === "number" ? downloadsAttrs.count : downloadsAttrs.files.length,
				files: downloadsAttrs.files as Array<{ name: string; path: string; sizeBytes: number; modifiedAt: string }>,
				observedAt: String(downloadsEntity?.lastObservedAt ?? now.toISOString()),
			}
			: null,
		workspaces: listWorkspaceWorldSummaries(8),
		recentObservations,
		entityCount,
		updatedAt: now.toISOString(),
	};
}
