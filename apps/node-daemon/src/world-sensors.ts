import { createHash, randomUUID } from "node:crypto";
import { platform } from "node:os";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { listSessions } from "./sessions.js";
import { getGitStatus } from "./workspace.js";
import { getWorldEntity, listWorldObservations, recordWorldObservation, worldEntityIdFor } from "./world-model-ops.js";
import { publishRuntimeSignal } from "./runtime-events.js";
import { readSystemMemory, SYSTEM_MEMORY_RETENTION_MS } from "./system-memory.js";
import { runtimeTriggerProvenanceForWorkspace } from "./trigger-ops.js";

const POLL_INTERVAL_MS = 30_000;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_TRACKED_WORKSPACES = 50;
let running = false;
let timer: NodeJS.Timeout | undefined;
let hydrated = false;
const knownWorkspaces = new Set<string>();
let isSessionActive: ((sessionId: string) => boolean) | undefined;

function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function refreshSystemMemoryState(): Promise<void> {
	const memory = await readSystemMemory();
	const freePercentBucket = Math.floor(memory.freePercent / 5) * 5;
	const stateFingerprint = fingerprint({ totalBytes: memory.totalBytes, freePercentBucket, source: memory.source });
	const entityId = worldEntityIdFor("system_resource", "system_memory");
	const current = getWorldEntity(entityId);
	const currentHash = (current?.attributes as Array<{ attribute: string; value: unknown }> | undefined)?.find((item) => item.attribute === "stateFingerprint")?.value;
	if (currentHash === stateFingerprint) return;
	const observedAt = new Date().toISOString();
	const observation = recordWorldObservation({
		source: "system-memory-sensor",
		sourceRef: `${stateFingerprint}:${randomUUID()}`,
		sourceNamespace: "system_resource",
		sourceKey: "system_memory",
		entityType: "system_memory",
		displayName: platform() === "darwin" ? "macOS Memory" : "System Memory",
		attributes: { totalBytes: memory.totalBytes, freePercent: memory.freePercent, freePercentBucket, sampleSource: memory.source, stateFingerprint },
		authorizationScope: "local_system:memory",
		observedAt,
		expiresAt: new Date(Date.now() + SYSTEM_MEMORY_RETENTION_MS).toISOString(),
	});
	void publishRuntimeSignal("world.observation.changed", "system-memory-sensor", { ...observation, freePercentBucket }).catch((error) => console.error(`[runtime-signals] memory observer failed: ${error instanceof Error ? error.message : String(error)}`));
}

async function refreshWorkspaceState(): Promise<void> {
	if (running) return;
	running = true;
	try {
		try { await refreshSystemMemoryState(); }
		catch (error) { console.error(`[world-model] system memory sensor failed: ${error instanceof Error ? error.message : String(error)}`); }
		const sessions = await listSessions();
		for (const session of sessions) {
			if (knownWorkspaces.size >= MAX_TRACKED_WORKSPACES) break;
			knownWorkspaces.add(resolve(session.cwd));
		}
		if (!hydrated) {
			for (const row of listWorldObservations({ limit: 500 })) {
				const payload = row.payload as Record<string, unknown>;
				if (knownWorkspaces.size >= MAX_TRACKED_WORKSPACES) break;
				if (row.source === "workspace-sensor" && typeof payload.sourceKey === "string") knownWorkspaces.add(payload.sourceKey);
			}
			hydrated = true;
		}
		for (const cwd of knownWorkspaces) {
			const activeSessions = sessions.filter((session) => resolve(session.cwd) === cwd
				&& (isSessionActive?.(session.sessionId) ?? (session.running || session.dispatching)));
			const status = getGitStatus(cwd);
			const attributes = {
				available: existsSync(cwd),
				activeSessionCount: activeSessions.length,
				isRepository: status.isRepo === true,
				branch: typeof status.branch === "string" ? status.branch : "",
				ahead: typeof status.ahead === "number" ? status.ahead : 0,
				behind: typeof status.behind === "number" ? status.behind : 0,
				changedFileCount: Array.isArray(status.files) ? status.files.length : 0,
				stagedFileCount: Array.isArray(status.files) ? status.files.filter((file) => (file as { staged?: unknown }).staged === true).length : 0,
			};
			const entityId = worldEntityIdFor("workspace_path", cwd);
			const current = getWorldEntity(entityId);
			const activeSessionEntityIds = new Set(activeSessions.map((session) => worldEntityIdFor("agent_session", session.sessionId)));
			const latestObservation = listWorldObservations({ entityId, limit: 1 })[0];
			const triggerProvenance = runtimeTriggerProvenanceForWorkspace(cwd, typeof latestObservation?.observedAt === "string" ? latestObservation.observedAt : undefined);
			const latestPayload = latestObservation?.payload && typeof latestObservation.payload === "object" && !Array.isArray(latestObservation.payload)
				? latestObservation.payload as Record<string, unknown> : {};
			const latestAttributes = latestPayload.attributes && typeof latestPayload.attributes === "object" && !Array.isArray(latestPayload.attributes)
				? latestPayload.attributes as Record<string, unknown> : {};
			const observationAttributes = triggerProvenance.depth === 1
				? { ...attributes, triggerDepth: 1, ...(triggerProvenance.watermark ? { triggerDepthWatermark: triggerProvenance.watermark } : {}) }
				: latestAttributes.triggerDepth === 1 ? { ...attributes, triggerDepth: 0, triggerDepthWatermark: "" } : attributes;
			const previousRelations = (latestObservation?.payload as { relations?: unknown } | undefined)?.relations;
			const priorSessionRelations = Array.isArray(previousRelations)
				? previousRelations.filter((relation): relation is { predicate: string; objectNamespace: string; objectKey: string; assertion?: string } =>
					relation !== null && typeof relation === "object" && !Array.isArray(relation)
					&& (relation as { predicate?: unknown }).predicate === "has_active_session"
					&& typeof (relation as { objectNamespace?: unknown }).objectNamespace === "string"
					&& typeof (relation as { objectKey?: unknown }).objectKey === "string")
				: [];
			const relations = [
				...activeSessions.map((session) => ({ predicate: "has_active_session", objectNamespace: "agent_session", objectKey: session.sessionId, objectType: "agent_session" })),
				...priorSessionRelations.filter((relation) => relation.assertion !== "retracted"
					&& !activeSessionEntityIds.has(worldEntityIdFor(relation.objectNamespace, relation.objectKey)))
					.map((relation) => ({ predicate: "has_active_session", objectNamespace: relation.objectNamespace, objectKey: relation.objectKey, assertion: "retracted" as const })),
			];
			const stateHash = fingerprint({ attributes: observationAttributes, activeSessionEntityIds: [...activeSessionEntityIds].sort() });
			const currentHash = (current?.attributes as Array<{ attribute: string; value: unknown }> | undefined)?.find((item) => item.attribute === "stateFingerprint")?.value;
			if (currentHash === stateHash) continue;
			const observedAt = new Date().toISOString();
			const observation = recordWorldObservation({
				source: "workspace-sensor",
				sourceRef: `${stateHash}:${randomUUID()}`,
				sourceNamespace: "workspace_path",
				sourceKey: cwd,
				entityType: "workspace",
				displayName: basename(cwd) || cwd,
				attributes: { ...observationAttributes, stateFingerprint: stateHash },
				relations,
				authorizationScope: `local_workspace:${cwd}`,
				observedAt,
				expiresAt: new Date(Date.now() + RETENTION_MS).toISOString(),
			});
			void publishRuntimeSignal("world.observation.changed", "workspace-sensor", { ...observation, workspace: cwd }).catch((error) => console.error(`[runtime-signals] observer failed: ${error instanceof Error ? error.message : String(error)}`));
		}
	} finally { running = false; }
}

export function startWorldSensors(sessionIsActive?: (sessionId: string) => boolean): void {
	if (timer) return;
	isSessionActive = sessionIsActive;
	void refreshWorkspaceState().catch((error) => console.error(`[world-model] workspace sensor failed: ${error instanceof Error ? error.message : String(error)}`));
	timer = setInterval(() => {
		void refreshWorkspaceState().catch((error) => console.error(`[world-model] workspace sensor failed: ${error instanceof Error ? error.message : String(error)}`));
	}, POLL_INTERVAL_MS);
	timer.unref();
}

export async function refreshWorldSensorsNow(sessionIsActive?: (sessionId: string) => boolean): Promise<void> {
	if (sessionIsActive) isSessionActive = sessionIsActive;
	await refreshWorkspaceState();
}
