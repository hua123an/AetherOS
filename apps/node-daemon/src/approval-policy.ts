import { randomUUID } from "node:crypto";
import { createSecurityApprovalRequest, finishSecurityApprovalRequest, hasRememberedToolApproval } from "./authorization-ops.js";
import { getAppSettings } from "./conversation-config.js";
import type { JevApprovalRequest } from "./agent/capability-gateway.js";

/** Resolve owner-approved rules and low-risk actions before opening an approval dialog. */
export async function tryAutomaticToolApproval(request: JevApprovalRequest, sessionId: string): Promise<boolean | undefined> {
	const settings = await getAppSettings();
	const policy = settings.jev as Record<string, unknown> | undefined;
	if (policy?.defenseMode === "confirm_all") return undefined;
	const lowRisk = Number.isFinite(request.riskScore) && request.riskScore >= 0 && request.riskScore <= 0.6;
	if (!lowRisk && (request.allowRemember === false || !hasRememberedToolApproval(request.authorizationId))) return undefined;
	const id = randomUUID();
	createSecurityApprovalRequest({ id, authorizationId: request.authorizationId, sessionId, toolName: request.toolName,
		prompt: request.prompt, riskScore: request.riskScore, expiresAt: new Date(Date.now() + 60_000).toISOString() });
	return finishSecurityApprovalRequest(id, "approved");
}
