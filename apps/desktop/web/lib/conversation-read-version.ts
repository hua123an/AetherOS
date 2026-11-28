export interface ConversationReadVersions {
	current: Record<string, number>;
}

export function claimConversationResync(
	cooldowns: Map<string, number>,
	instanceId: string,
	now: number,
	cooldownMs = 1_000,
): boolean {
	const last = cooldowns.get(instanceId);
	if (last !== undefined && now - last < cooldownMs) return false;
	cooldowns.set(instanceId, now);
	if (cooldowns.size > 64) {
		for (const [id, timestamp] of cooldowns) {
			if (now - timestamp >= 60_000) cooldowns.delete(id);
		}
	}
	return true;
}

export function beginConversationRead(
	versions: ConversationReadVersions,
	instanceId: string,
): number {
	const version = (versions.current[instanceId] ?? 0) + 1;
	versions.current[instanceId] = version;
	return version;
}

export function isLatestConversationRead(
	versions: ConversationReadVersions,
	instanceId: string,
	version: number,
): boolean {
	return versions.current[instanceId] === version;
}
