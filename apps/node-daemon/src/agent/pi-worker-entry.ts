import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { runPiTurnInProcess, respondToPiUi, type PiTurnOptions } from "./pi.js";
import { signPiWorkerMessage, verifyPiWorkerMessage, type PiWorkerMessage } from "./pi-worker-protocol.js";
import { installProviderStreamTrace } from "../provider-stream-trace.js";

// Model fetches happen in the isolated worker process, not in the daemon host.
// Install the opt-in recorder here so real Pi provider calls produce the same
// diagnostics as daemon-side provider probes when tracing is enabled.
installProviderStreamTrace();

const lines = createInterface({ input: process.stdin });
let secret = "";
let sessionId = "";
let nextId = 0;
let currentSession: import("@earendil-works/pi-coding-agent").AgentSession | undefined;
let controller: AbortController | undefined;
const pending = new Map<string, { resolve: (message: PiWorkerMessage) => void; reject: (error: Error) => void; onUpdate?: (update: unknown) => void }>();
const uiRequests = new Map<string, string>();
lines.on("close", () => controller?.abort(new Error("Pi worker parent process exited")));

function send(message: PiWorkerMessage): void {
	if (!secret || !process.stdout.writable) return;
	try { process.stdout.write(`${JSON.stringify(signPiWorkerMessage(secret, message))}\n`); }
	catch (error) { process.stderr.write(`[pi-worker] IPC send failed: ${error instanceof Error ? error.message : String(error)}\n`); }
}

function request(make: (id: string) => PiWorkerMessage, onUpdate?: (update: unknown) => void): Promise<PiWorkerMessage> {
	const id = `worker-${++nextId}-${randomUUID()}`;
	return new Promise((resolve, reject) => { pending.set(id, { resolve, reject, onUpdate }); send(make(id)); });
}

function settleRequest(requestId: string, message: PiWorkerMessage): void {
	const request = pending.get(requestId);
	if (!request) return;
	if (message.type === "tool_update") { request.onUpdate?.(message.update); return; }
	pending.delete(requestId);
	if ((message.type === "tool_result" || message.type === "checkpoint_result" || message.type === "session_control_result") && message.error) request.reject(new Error(message.error));
	else if (message.type === "tool_result" && message.error) request.reject(new Error(message.error));
	else request.resolve(message);
}

async function start(message: Extract<PiWorkerMessage, { type: "start" }>): Promise<void> {
	secret = message.secret;
	const options = message.options as unknown as PiTurnOptions;
	sessionId = options.uiSessionId ?? randomUUID();
	controller = new AbortController();
	const tools: ToolDefinition[] = message.tools.map((descriptor) => ({
		...descriptor,
		parameters: Type.Unsafe(descriptor.parameters as TSchema),
		execute: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: (update: unknown) => void) => {
			const response = await request((requestId) => ({ id: requestId, type: "tool_call", requestId, toolName: descriptor.name, toolCallId, params }), onUpdate);
			if (response.type !== "tool_result") throw new Error("Invalid Pi worker tool result");
			return response.result as Awaited<ReturnType<ToolDefinition["execute"]>>;
		},
	} as ToolDefinition));
	try {
		const result = await runPiTurnInProcess({ ...options, tools, workerChild: true, signal: controller.signal,
			onMandateReady: (mandateId) => send({ id: String(++nextId), type: "mandate", mandateId }),
			requestToolApproval: async (approval) => {
				const response = await request((requestId) => ({ id: requestId, type: "approval_request", requestId, request: approval as unknown as Record<string, unknown> }));
				return response.type === "approval_result" && response.approved;
			},
			onSession: (session) => {
				currentSession = session;
				send({ id: String(++nextId), type: "ready", pid: process.pid });
			},
			onEvent: (event) => send({ id: String(++nextId), type: "event", event }),
			onUsage: (usage) => send({ id: String(++nextId), type: "usage", usage }),
			onMcpServerState: (state) => send({ id: String(++nextId), type: "mcp_state", ...state }),
			onUiRequest: (event) => {
				const eventId = event && typeof event === "object" && typeof (event as Record<string, unknown>).id === "string" ? String((event as Record<string, unknown>).id) : randomUUID();
				const requestId = `ui-${eventId}`; uiRequests.set(requestId, eventId);
				send({ id: requestId, type: "ui_request", requestId, event });
			},
			onCheckpointMessage: async (message) => {
				const response = await request((id) => ({ id, type: "checkpoint", message }));
				if (response.type !== "checkpoint_result") throw new Error("Invalid Pi worker checkpoint acknowledgement");
			},
		});
		send({ id: String(++nextId), type: "completed", result });
	} catch (error) {
		send({ id: String(++nextId), type: "failed", error: error instanceof Error ? error.message : String(error) });
	} finally {
		for (const [id, request] of pending) request.reject(new Error("Pi worker turn ended"));
		pending.clear();
	}
}

lines.on("line", async (line) => {
	let raw: unknown;
	try { raw = JSON.parse(line); } catch { return; }
	if (!secret) {
		const value = raw as { secret?: unknown };
		if (typeof value?.secret !== "string") return;
		secret = value.secret;
	}
	const message = verifyPiWorkerMessage(secret, raw);
	if (!message) return;
	if (message.type === "start") { void start(message); return; }
	if (message.type === "cancel") { controller?.abort(new Error("Pi worker cancelled by host")); return; }
	if (message.type === "tool_result" || message.type === "tool_update" || message.type === "approval_result" || message.type === "checkpoint_result") { settleRequest(message.requestId, message); return; }
	if (message.type === "ui_result") {
		const uiId = uiRequests.get(message.requestId);
		if (uiId) { uiRequests.delete(message.requestId); respondToPiUi(sessionId, { id: uiId, value: message.value, cancelled: message.value === undefined }); }
		return;
	}
	if (message.type === "session_control") {
		try {
			if (!currentSession) throw new Error("Pi session is not ready");
			if (message.action === "set_model") {
				const [providerId, ...modelParts] = message.value.split("/"); const modelId = modelParts.join("/");
				const model = providerId && modelId ? currentSession.modelRuntime.getModel(providerId, modelId) : undefined;
				if (!model) throw new Error(`Pi model not found: ${message.value}`);
				await currentSession.setModel(model);
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id });
			} else if (message.action === "set_thinking_level") {
				currentSession.setThinkingLevel(message.value as Parameters<typeof currentSession.setThinkingLevel>[0]);
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id });
			} else if ("prompt" in message) {
				const images = message.images as import("@earendil-works/pi-ai").ImageContent[] | undefined;
				const disposition = message.action === "steer"
					? await currentSession.steer(message.prompt, images)
					: await currentSession.followUp(message.prompt, images);
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id, disposition });
			}
		} catch (error) { send({ id: String(++nextId), type: "session_control_result", requestId: message.id, error: error instanceof Error ? error.message : String(error) }); }
	}
});
