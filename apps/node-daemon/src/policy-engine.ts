import { isAbsolute, relative, resolve, sep } from "node:path";

export type CapabilityPolicyInput = {
	mandate: { state: string; expiresAt: string; workspaceRoot: string };
	grant?: { scopePath: string; constraints?: Record<string, unknown> };
	capability: string;
	action?: string;
	resource: string;
	principalActive: boolean;
	ownerActive: boolean;
	now: string;
};

export type CapabilityPolicyDecision = { allowed: boolean; reason: string };

/** Pure, deterministic capability decision logic; persistence and auditing stay in the caller. */
export function evaluateCapabilityPolicy(input: CapabilityPolicyInput): CapabilityPolicyDecision {
	const principalActive = input.principalActive && input.ownerActive;
	if (!principalActive) return { allowed: false, reason: "Principal disabled" };
	if (input.mandate.state !== "active" || input.mandate.expiresAt <= input.now) return { allowed: false, reason: "Mandate inactive or expired" };

	const resource = resolve(input.resource);
	const workspaceRelative = relative(input.mandate.workspaceRoot, resource);
	const insideMandate = input.capability === "extension.invoke"
		|| (input.grant?.constraints?.permissionMode === "bypass" && ["workspace.read", "workspace.write", "shell.execute"].includes(input.capability))
		|| (!isAbsolute(workspaceRelative) && workspaceRelative !== ".." && !workspaceRelative.startsWith(`..${sep}`));
	if (!insideMandate) return { allowed: false, reason: "Resource is outside the mandate workspace" };

	if (!input.grant) return { allowed: false, reason: "No active grant covers this capability and resource" };
	if (input.capability === "mcp.invoke") {
		const digest = /^mcp:([a-f0-9]{64}):/.exec(input.action ?? "")?.[1];
		const allowed = input.grant.constraints?.serverDigests;
		if (!digest || !Array.isArray(allowed) || !allowed.includes(digest) || input.grant.constraints?.approvalRequired !== true) {
			return { allowed: false, reason: "MCP server configuration is outside the grant" };
		}
	}
	const grantRelative = relative(input.grant.scopePath, resource);
	const insideGrant = !isAbsolute(grantRelative) && grantRelative !== ".." && !grantRelative.startsWith(`..${sep}`);
	if (!insideGrant) return { allowed: false, reason: "No active grant covers this capability and resource" };
	return { allowed: true, reason: "Mandate and grant permit this action" };
}
