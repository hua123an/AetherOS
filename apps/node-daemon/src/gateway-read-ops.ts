import { createFilesystemCapabilityTools } from "./agent/capability-gateway.js";
import { runPiTurn } from "./agent/pi.js";
import { admitGatewayExecution, attachGatewayExecutionMandate, finishGatewayExecution, getGatewayExecution, type GatewayExecutionResult, type GatewayExecutionStatus } from "./gateway-execution-ops.js";
import { digestActionArguments } from "./authorization-ops.js";
import { reserveGatewayAction, finishGatewayAction } from "./safety-ops.js";

export type ReadOnlyGatewayRunInput = {
	executionId: string;
	sessionId?: string;
	cwd: string;
	action: string;
	context: string;
	model?: string | { providerId: string; modelId: string };
	signal?: AbortSignal;
	onCheckpointMessage?: (message: import("@earendil-works/pi-agent-core").AgentMessage) => Promise<void>;
	constraint?: unknown;
	estimatedTokens?: number;
	timeoutMs?: number;
};

export type ReadOnlyGatewayRunResult = GatewayExecutionResult & {
	executionId: string;
	status: GatewayExecutionStatus;
	mandateId?: string | null;
	duplicate?: boolean;
};

/** Run a read-only Pi turn through the shared Gateway admission, circuit, ledger and mandate path. */
export async function executeReadOnlyGatewayAction(input: ReadOnlyGatewayRunInput): Promise<ReadOnlyGatewayRunResult> {
	const started = Date.now();
	const constraint = input.constraint && typeof input.constraint === "object" && !Array.isArray(input.constraint) ? input.constraint as Record<string, unknown> : {};
	const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(1_000, Math.min(60_000, Math.trunc(input.timeoutMs!)))
		: typeof constraint.timeoutMs === "number" ? Math.max(1_000, Math.min(60_000, constraint.timeoutMs)) : 60_000;
	const estimatedTokens = Number.isFinite(input.estimatedTokens) ? Math.max(1, Math.min(15_000, Math.trunc(input.estimatedTokens!))) : 2_000;
	const payloadDigest = digestActionArguments(JSON.stringify({
		sessionId: input.sessionId,
		cwd: input.cwd,
		action: input.action,
		context: input.context,
		model: input.model ?? null,
		readOnly: true,
		constraint: input.constraint ?? null,
		estimatedTokens: input.estimatedTokens ?? null,
	}));
	const existing = getGatewayExecution(input.executionId, payloadDigest);
	if (existing) {
		return {
			...(existing.result ?? {
				success: false,
				message: existing.status === "interrupted"
					? "Execution was interrupted by daemon restart. Review its records before submitting a new execution."
					: "Execution is still running.",
				result: null,
				tokensUsed: 0,
				durationMs: 0,
			}),
			executionId: input.executionId,
			status: existing.status,
			mandateId: existing.mandateId,
			duplicate: true,
		};
	}
	const reservation = reserveGatewayAction(true);
	if (!reservation.ok) {
		return { success: false, message: reservation.reason, result: null, tokensUsed: 0, durationMs: Date.now() - started, executionId: input.executionId, status: "failed" };
	}
	let admitted: boolean;
	try { admitted = admitGatewayExecution(input.executionId, payloadDigest, input.sessionId); }
	catch (error) { finishGatewayAction(false); throw error; }
	if (!admitted) {
		finishGatewayAction("cancelled");
		const duplicate = getGatewayExecution(input.executionId, payloadDigest);
		if (!duplicate) throw new Error("Gateway execution admission raced but no record exists");
		return {
			...(duplicate.result ?? { success: false, message: "Execution is still running.", result: null, tokensUsed: 0, durationMs: 0 }),
			executionId: input.executionId,
			status: duplicate.status,
			mandateId: duplicate.mandateId,
			duplicate: true,
		};
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("Gateway action timed out")), timeoutMs);
	const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
	let mandateId: string | undefined;
	let status: "succeeded" | "failed" | "cancelled" = "failed";
	let settled = false;
	try {
		const prompt = `Read-only personal execution action (${input.action}):\n\n${input.context}\n\nInspect relevant workspace context and report findings. Do not modify files or run commands.`;
		const run = await runPiTurn({
			cwd: input.cwd,
			prompt,
			executionSource: "gateway_read",
			...(input.model ? { model: input.model } : {}),
			tools: await createFilesystemCapabilityTools(input.cwd),
			signal,
			onCheckpointMessage: input.onCheckpointMessage,
			onMandateReady: (id) => { mandateId = id; attachGatewayExecutionMandate(input.executionId, id); },
			budget: { maxDurationMs: timeoutMs, maxToolCalls: 15, maxTotalTokens: estimatedTokens, maxRepeatedToolCalls: 3 },
		});
		const message = run.text.slice(0, 64_000);
		const tokensUsed = run.messages.reduce((total, item) => total + ("usage" in item && typeof item.usage?.totalTokens === "number" ? item.usage.totalTokens : 0), 0);
		const result = { success: true, message, result: message, tokensUsed, durationMs: Date.now() - started };
		status = "succeeded";
		finishGatewayExecution(input.executionId, status, result);
		settled = true;
		finishGatewayAction(true);
		return { ...result, executionId: input.executionId, status, mandateId: mandateId ?? null };
	} catch (error) {
		if (signal.aborted) status = "cancelled";
		const result = { success: false, message: error instanceof Error ? error.message : String(error), result: null, tokensUsed: 0, durationMs: Date.now() - started };
		try { finishGatewayExecution(input.executionId, status, result); } finally {
			if (!settled) {
				settled = true;
				finishGatewayAction(status === "cancelled" ? "cancelled" : false);
			}
		}
		return { ...result, executionId: input.executionId, status, mandateId: mandateId ?? null };
	} finally {
		clearTimeout(timer);
	}
}
