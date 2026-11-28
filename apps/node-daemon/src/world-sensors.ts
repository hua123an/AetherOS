import { createHash, randomUUID } from "node:crypto";
import { platform } from "node:os";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { listSessions } from "./sessions.js";
import { getGitStatusAsync } from "./workspace.js";
import { getWorldEntity, listWorldObservations, recordWorldObservation, worldEntityIdFor } from "./world-model-ops.js";
import { publishRuntimeSignal } from "./runtime-events.js";
import { readSystemMemory, SYSTEM_MEMORY_RETENTION_MS } from "./system-memory.js";
import {
	ACTIVE_CONTEXT_RETENTION_MS,
	HOST_RESOURCE_RETENTION_MS,
	readBatteryStatus,
	readDiskUsage,
	readFrontmostApp,
	readRecentDownloads,
	readTopMemoryProcesses,
	watchDownloadsDirectory,
} from "./macos-sensors.js";
import { runtimeTriggerProvenanceForWorkspace } from "./trigger-ops.js";
import { upsertProactiveActionCard } from "./storage.js";
import { defaultChatWorkspacePath } from "./workspace.js";

const POLL_INTERVAL_MS = 30_000;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_TRACKED_WORKSPACES = 50;
let running = false;
let timer: NodeJS.Timeout | undefined;
let stopDownloadsWatch: (() => void) | undefined;
let hydrated = false;
const knownWorkspaces = new Set<string>();
let isSessionActive: ((sessionId: string) => boolean) | undefined;

function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readEntityFingerprint(namespace: string, key: string): unknown {
	const entityId = worldEntityIdFor(namespace, key);
	const current = getWorldEntity(entityId);
	return (current?.attributes as Array<{ attribute: string; value: unknown }> | undefined)?.find((item) => item.attribute === "stateFingerprint")?.value;
}

async function refreshDownloadsState(): Promise<void> {
	const files = await readRecentDownloads(5);
	const stateFingerprint = fingerprint(files.map((file) => ({ name: file.name, sizeBytes: file.sizeBytes, modifiedAt: file.modifiedAt })));
	if (readEntityFingerprint("local_files", "recent_downloads") === stateFingerprint) return;
	const observedAt = new Date().toISOString();
	const observation = recordWorldObservation({
		source: "downloads-sensor",
		sourceRef: `${stateFingerprint}:${randomUUID()}`,
		sourceNamespace: "local_files",
		sourceKey: "recent_downloads",
		entityType: "local_downloads",
		displayName: "Downloads",
		attributes: { count: files.length, files, stateFingerprint },
		authorizationScope: "local_files:downloads",
		observedAt,
		expiresAt: new Date(Date.now() + HOST_RESOURCE_RETENTION_MS).toISOString(),
	});
	void publishRuntimeSignal("world.observation.changed", "downloads-sensor", { ...observation, count: files.length }).catch((error) => console.error(`[runtime-signals] downloads observer failed: ${error instanceof Error ? error.message : String(error)}`));
}

async function refreshWorkspaceState(): Promise<void> {
	if (running) return;
	running = true;
	try {
		// Read host metrics in parallel (~100ms), then persist to SQLite sequentially to avoid BEGIN IMMEDIATE lock contention.
		const [memRes, procRes, diskRes, battRes, appRes, dlRes] = await Promise.allSettled([
			readSystemMemory(),
			readTopMemoryProcesses(5),
			readDiskUsage(),
			readBatteryStatus(),
			readFrontmostApp(),
			readRecentDownloads(5),
		]);

		if (memRes.status === "fulfilled") {
			try {
				const memory = memRes.value;
				const topProcesses = procRes.status === "fulfilled" ? procRes.value : [];
				const freePercentBucket = Math.floor(memory.freePercent / 5) * 5;
				const topSummary = topProcesses.map((proc) => ({ name: proc.name, rssBucket: Math.round(proc.rssMb / 64) * 64 }));
				const stateFingerprint = fingerprint({ totalBytes: memory.totalBytes, freePercentBucket, source: memory.source, topSummary });
				if (readEntityFingerprint("system_resource", "system_memory") !== stateFingerprint) {
					const observedAt = new Date().toISOString();
					const observation = recordWorldObservation({
						source: "system-memory-sensor",
						sourceRef: `${stateFingerprint}:${randomUUID()}`,
						sourceNamespace: "system_resource",
						sourceKey: "system_memory",
						entityType: "system_memory",
						displayName: platform() === "darwin" ? "macOS Memory" : "System Memory",
						attributes: { totalBytes: memory.totalBytes, freePercent: memory.freePercent, freePercentBucket, sampleSource: memory.source, topProcesses, stateFingerprint },
						authorizationScope: "local_system:memory",
						observedAt,
						expiresAt: new Date(Date.now() + SYSTEM_MEMORY_RETENTION_MS).toISOString(),
					});
					void publishRuntimeSignal("world.observation.changed", "system-memory-sensor", { ...observation, freePercentBucket }).catch((error) => console.error(`[runtime-signals] memory observer failed: ${error instanceof Error ? error.message : String(error)}`));
				}
				if (memory.freePercent < 15) {
					const topHint = topProcesses.slice(0, 3).map((proc) => `${proc.name} (${proc.rssMb >= 1024 ? `${(proc.rssMb / 1024).toFixed(1)} GB` : `${proc.rssMb} MB`})`).join("、");
					upsertProactiveActionCard({
						id: "macos-memory-pressure-diag",
						title: `macOS 内存可用率偏低（${Math.round(memory.freePercent)}%）`,
						summary: topHint ? `当前占用最高：${topHint}。点击由网关执行只读诊断并生成安全释放建议。` : "系统内存压力偏高，点击执行只读诊断并生成安全释放建议。",
						actionType: "memory_pressure_diag",
						payload: {
							cwd: defaultChatWorkspacePath(),
							freePercent: memory.freePercent,
							topProcesses: topProcesses.slice(0, 5),
							prompt: `当前 macOS 系统可用内存仅剩 ${Math.round(memory.freePercent)}%${topHint ? `（占用最高：${topHint}）` : ""}。请调用 macos_system_snapshot 核对最新占用情况，列出最值得安全关闭的应用或可清理缓存，给出简明中文诊断报告。`,
						},
					});
				}
			} catch (error) {
				console.error(`[world-model] system memory sensor failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (diskRes.status === "fulfilled" && diskRes.value) {
			try {
				const disk = diskRes.value;
				const availBucketGb = Math.floor(disk.availableGb);
				const stateFingerprint = fingerprint({ totalGb: disk.totalGb, availBucketGb, usedPercent: disk.usedPercent, mountPoint: disk.mountPoint });
				if (readEntityFingerprint("system_resource", "system_disk") !== stateFingerprint) {
					const observation = recordWorldObservation({
						source: "system-disk-sensor",
						sourceRef: `${stateFingerprint}:${randomUUID()}`,
						sourceNamespace: "system_resource",
						sourceKey: "system_disk",
						entityType: "system_disk",
						displayName: platform() === "darwin" ? "macOS Storage" : "System Storage",
						attributes: { totalGb: disk.totalGb, availableGb: disk.availableGb, usedPercent: disk.usedPercent, mountPoint: disk.mountPoint, stateFingerprint },
						authorizationScope: "local_system:disk",
						observedAt: disk.observedAt,
						expiresAt: new Date(Date.now() + HOST_RESOURCE_RETENTION_MS).toISOString(),
					});
					void publishRuntimeSignal("world.observation.changed", "system-disk-sensor", { ...observation, usedPercent: disk.usedPercent }).catch((error) => console.error(`[runtime-signals] disk observer failed: ${error instanceof Error ? error.message : String(error)}`));
				}
			} catch (error) {
				console.error(`[world-model] system disk sensor failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (battRes.status === "fulfilled" && battRes.value) {
			try {
				const battery = battRes.value;
				const percentBucket = battery.percent === null ? null : Math.floor(battery.percent / 5) * 5;
				const stateFingerprint = fingerprint({ hasBattery: battery.hasBattery, percentBucket, charging: battery.charging, powerSource: battery.powerSource });
				if (readEntityFingerprint("system_resource", "system_battery") !== stateFingerprint) {
					const observation = recordWorldObservation({
						source: "system-battery-sensor",
						sourceRef: `${stateFingerprint}:${randomUUID()}`,
						sourceNamespace: "system_resource",
						sourceKey: "system_battery",
						entityType: "system_battery",
						displayName: "macOS Power",
						attributes: { hasBattery: battery.hasBattery, percent: battery.percent, charging: battery.charging, powerSource: battery.powerSource, stateFingerprint },
						authorizationScope: "local_system:power",
						observedAt: battery.observedAt,
						expiresAt: new Date(Date.now() + ACTIVE_CONTEXT_RETENTION_MS).toISOString(),
					});
					void publishRuntimeSignal("world.observation.changed", "system-battery-sensor", { ...observation, powerSource: battery.powerSource }).catch((error) => console.error(`[runtime-signals] battery observer failed: ${error instanceof Error ? error.message : String(error)}`));
				}
			} catch (error) {
				console.error(`[world-model] battery sensor failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (appRes.status === "fulfilled" && appRes.value) {
			try {
				const frontmost = appRes.value;
				const stateFingerprint = fingerprint({ appName: frontmost.appName });
				if (readEntityFingerprint("macos_context", "frontmost_app") !== stateFingerprint) {
					const observation = recordWorldObservation({
						source: "macos-app-sensor",
						sourceRef: `${stateFingerprint}:${randomUUID()}`,
						sourceNamespace: "macos_context",
						sourceKey: "frontmost_app",
						entityType: "macos_app",
						displayName: frontmost.appName,
						attributes: { appName: frontmost.appName, stateFingerprint },
						authorizationScope: "local_system:app_context",
						observedAt: frontmost.observedAt,
						expiresAt: new Date(Date.now() + ACTIVE_CONTEXT_RETENTION_MS).toISOString(),
					});
					void publishRuntimeSignal("world.observation.changed", "macos-app-sensor", { ...observation, appName: frontmost.appName }).catch((error) => console.error(`[runtime-signals] app observer failed: ${error instanceof Error ? error.message : String(error)}`));
				}
			} catch (error) {
				console.error(`[world-model] frontmost app sensor failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (dlRes.status === "fulfilled") {
			try {
				const files = dlRes.value;
				const stateFingerprint = fingerprint(files.map((file) => ({ name: file.name, sizeBytes: file.sizeBytes, modifiedAt: file.modifiedAt })));
				if (readEntityFingerprint("local_files", "recent_downloads") !== stateFingerprint) {
					const observedAt = new Date().toISOString();
					const observation = recordWorldObservation({
						source: "downloads-sensor",
						sourceRef: `${stateFingerprint}:${randomUUID()}`,
						sourceNamespace: "local_files",
						sourceKey: "recent_downloads",
						entityType: "local_downloads",
						displayName: "Downloads",
						attributes: { count: files.length, files, stateFingerprint },
						authorizationScope: "local_files:downloads",
						observedAt,
						expiresAt: new Date(Date.now() + HOST_RESOURCE_RETENTION_MS).toISOString(),
					});
					void publishRuntimeSignal("world.observation.changed", "downloads-sensor", { ...observation, count: files.length }).catch((error) => console.error(`[runtime-signals] downloads observer failed: ${error instanceof Error ? error.message : String(error)}`));
				}
			} catch (error) {
				console.error(`[world-model] downloads sensor failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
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
			const status = await getGitStatusAsync(cwd);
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
	stopDownloadsWatch?.();
	stopDownloadsWatch = watchDownloadsDirectory(() => {
		void refreshDownloadsState().catch((error) => console.error(`[world-model] downloads watch sensor failed: ${error instanceof Error ? error.message : String(error)}`));
	});
}

export async function refreshWorldSensorsNow(sessionIsActive?: (sessionId: string) => boolean): Promise<void> {
	if (sessionIsActive) isSessionActive = sessionIsActive;
	await refreshWorkspaceState();
}
