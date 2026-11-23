import { setTimeout as delay } from "node:timers/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { getAppSettings } from "../conversation-config.js";
import { registerMandateRevocationHandler } from "../authorization-ops.js";
import { finishMcpServerState, setMcpServerState } from "../mcp-config.js";
import { finishAutonomousAction, finishPiRunBudget, piWorkerCapacityError, recordPiRunBudgetUsage, registerKillSwitchHandler, reserveAutonomousAction, reservePiRunBudget, reservePiWorkerTree, type PiUsageCategory } from "../safety-ops.js";
import { DEFAULT_PI_RUN_BUDGET, enforceHardRunLimits, INTERACTIVE_RUN_MS, INTERACTIVE_RUN_TOKENS, MAX_INTERACTIVE_TOOL_CALLS, interactiveRunBudget, type PiRunBudget } from "./run-governance.js";
import { enforceProcessTreeCpuLimit, enforceProcessTreeRssLimit, signalProcessTree } from "./process-memory.js";
import { signPiWorkerMessage, verifyPiWorkerMessage, type PiWorkerMessage, type PiWorkerToolDescriptor } from "./pi-worker-protocol.js";
import type { PiSessionControl, PiTurnOptions } from "./pi.js";
import type { PiRunUsage } from "./run-governance.js";

type WorkerOptions = Omit<PiTurnOptions, "signal" | "tools" | "onSession" | "onSessionControl" | "onMandateReady" | "onEvent" | "onUsage" | "onMemorySample" | "maxMemoryMb" | "onCpuSample" | "maxCpuSeconds" | "onUiRequest" | "onCheckpointMessage" | "requestToolApproval"> & { tools: []; workerChild: true };
type WorkerCallbacks = Pick<PiTurnOptions, "signal" | "tools" | "onEvent" | "onUsage" | "onUiRequest" | "onCheckpointMessage" | "requestToolApproval" | "onMemorySample" | "onCpuSample">;

function toJsonValue<T>(value: T): T {
	const serialized = JSON.stringify(value);
	return (serialized === undefined ? null : JSON.parse(serialized)) as T;
}

function signalWorkerGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
	signalProcessTree(child, signal);
}

/** Opt-in RSS limit (0 = disabled by default; runaway turns are governed by JEV/timeouts). */
export const PI_WORKER_RSS_LIMIT_MIB = 0;

export function workerRssLimitBytes(_requestedLimitMb?: number): number {
	const configured = Number(process.env.AETHER_PI_WORKER_RSS_MIB);
	return Number.isFinite(configured) && configured > 0 ? configured * 1024 * 1024 : 0;
}

function workerHeapLimitMb(requestedRssLimitMb?: number): number | undefined {
	const bytes = workerRssLimitBytes(requestedRssLimitMb);
	if (bytes <= 0) return undefined;
	return Math.max(128, Math.min(4096, Math.floor(bytes / (1024 * 1024) * 0.65)));
}

class PiWorkerHost {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly secret = randomUUID() + randomUUID();
	private readonly callbacks: WorkerCallbacks;
	private readonly tools: Map<string, NonNullable<PiTurnOptions["tools"]>[number]>;
	private readonly sessionId?: string;
	private readonly terminal: Promise<unknown>;
	private resolveTerminal!: (value: unknown) => void;
	private rejectTerminal!: (error: Error) => void;
	private readonly pending = new Map<string, { resolve: (message: PiWorkerMessage) => void; reject: (error: Error) => void; onUpdate?: (value: unknown) => void }>();
	private readonly stopMemoryMonitor: () => void;
	private readonly stopCpuMonitor: () => void;
	private readonly workerAbort = new AbortController();
	private readonly workerSignal: AbortSignal;
	private unregisterKillSwitch: () => void = () => {};
	private unregisterMandateRevocation: (() => void) | undefined;
	private closed = false;
	private nextId = 0;
	private readonly ready: Promise<void>;
	private readonly uiIds = new Set<string>();
	private resolveReady!: () => void;
	private rejectReady!: (error: Error) => void;

	constructor(child: ChildProcessWithoutNullStreams, callbacks: WorkerCallbacks, tools: Map<string, NonNullable<PiTurnOptions["tools"]>[number]>, sessionId?: string, maxMemoryMb?: number, maxCpuSeconds?: number) {
		this.child = child; this.callbacks = callbacks; this.tools = tools; this.sessionId = sessionId;
		this.workerSignal = callbacks.signal ? AbortSignal.any([callbacks.signal, this.workerAbort.signal]) : this.workerAbort.signal;
		this.terminal = new Promise((resolve, reject) => { this.resolveTerminal = resolve; this.rejectTerminal = reject; });
		this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
		const rssLimitBytes = workerRssLimitBytes(maxMemoryMb);
		this.stopMemoryMonitor = child.pid && rssLimitBytes > 0 ? enforceProcessTreeRssLimit({
			pid: child.pid,
			limitBytes: rssLimitBytes,
			onSample: (rss) => callbacks.onMemorySample?.(rss),
			onLimit: (rss) => this.terminate(new Error(`Pi worker process tree exceeded the ${Math.round(rssLimitBytes / 1048576)} MiB RSS limit (${Math.ceil(rss / 1048576)} MiB)`)),
			onMonitorError: (error) => this.terminate(new Error(`Pi worker RSS monitoring failed closed: ${error.message}`)),
		}) : () => {};
		this.stopCpuMonitor = child.pid && Number.isFinite(maxCpuSeconds) && maxCpuSeconds! > 0 ? enforceProcessTreeCpuLimit({
			pid: child.pid,
			maxCpuSeconds: maxCpuSeconds!,
			onSample: (cpu) => callbacks.onCpuSample?.(cpu),
			onLimit: (cpu) => this.terminate(new Error(`Pi worker process tree exceeded its ${Math.floor(maxCpuSeconds!)} CPU-second budget (${Math.ceil(cpu)} seconds used)`)),
			onMonitorError: (error) => this.terminate(new Error(`Pi worker CPU monitoring failed closed: ${error.message}`)),
		}) : () => {};
		const lines = createInterface({ input: child.stdout });
		lines.on("line", (line) => {
			if (line.length > 64 * 1024 * 1024) { this.terminate(new Error("Pi worker IPC frame exceeded 64 MiB")); return; }
			let raw: unknown;
			try { raw = JSON.parse(line); } catch { this.terminate(new Error("Pi worker wrote a non-JSON frame to stdout")); return; }
			const message = verifyPiWorkerMessage(this.secret, raw);
			if (!message) { this.terminate(new Error("Pi worker sent an invalid or unauthenticated IPC message")); return; }
			void this.handle(message);
		});
		child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[pi-worker:${child.pid ?? "unknown"}] ${chunk.toString("utf8").slice(0, 2000)}`));
		child.stdin.on("error", (error) => this.terminate(new Error(`Pi worker IPC write failed: ${error.message}`)));
		child.on("error", (error) => this.terminate(error));
		child.on("exit", (code, signal) => {
			this.stopMemoryMonitor();
			this.stopCpuMonitor();
			this.unregisterKillSwitch(); this.unregisterMandateRevocation?.();
			const error = new Error(`Pi worker exited before completing (${signal ?? code ?? "unknown"})`);
			this.rejectReady(error);
			this.failPending(error);
			this.rejectTerminal(error);
		});
	}

	private async handle(message: PiWorkerMessage): Promise<void> {
		switch (message.type) {
			case "ready": this.resolveReady(); return;
			case "mandate":
				this.unregisterMandateRevocation?.();
				this.unregisterMandateRevocation = registerMandateRevocationHandler(message.mandateId, () => this.terminate(new Error("Execution mandate was revoked")));
				return;
			case "tool_call": {
				const tool = this.tools.get(message.toolName);
				if (!tool) { this.send({ id: this.id(), type: "tool_result", requestId: message.requestId, error: `Tool is not available in the parent capability set: ${message.toolName}` }); return; }
				try {
					const result = await tool.execute(message.toolCallId, message.params, this.workerSignal, (update) => this.send({ id: this.id(), type: "tool_update", requestId: message.requestId, update }), undefined as never);
					this.send({ id: this.id(), type: "tool_result", requestId: message.requestId, result: toJsonValue(result) });
				} catch (error) { this.send({ id: this.id(), type: "tool_result", requestId: message.requestId, error: error instanceof Error ? error.message : String(error) }); }
				return;
			}
			case "approval_request": {
				try {
					const approved = await this.callbacks.requestToolApproval?.(message.request as Parameters<NonNullable<PiTurnOptions["requestToolApproval"]>>[0]) ?? false;
					this.send({ id: this.id(), type: "approval_result", requestId: message.requestId, approved });
				} catch { this.send({ id: this.id(), type: "approval_result", requestId: message.requestId, approved: false }); }
				return;
			}
			case "ui_request": {
				const event = message.event as Record<string, unknown>;
				const uiId = typeof event?.id === "string" ? event.id : message.requestId;
				this.uiIds.add(uiId);
				this.registerUiResponse(uiId, message.requestId);
				this.callbacks.onUiRequest?.(event);
				return;
			}
			case "tool_result":
			case "checkpoint_result":
			case "session_control_result": {
				const pending = this.pending.get(message.requestId);
				if (pending) { this.pending.delete(message.requestId); if ("error" in message && message.error) pending.reject(new Error(message.error)); else pending.resolve(message); }
				return;
			}
			case "tool_update": this.pending.get(message.requestId)?.onUpdate?.(message.update); return;
			case "event": this.callbacks.onEvent?.(message.event as Parameters<NonNullable<PiTurnOptions["onEvent"]>>[0]); return;
			case "checkpoint": {
				try { await this.callbacks.onCheckpointMessage?.(message.message as Parameters<NonNullable<PiTurnOptions["onCheckpointMessage"]>>[0]); this.send({ id: this.id(), type: "checkpoint_result", requestId: message.id }); }
				catch (error) { this.send({ id: this.id(), type: "checkpoint_result", requestId: message.id, error: error instanceof Error ? error.message : String(error) }); }
				return;
			}
			case "usage": this.callbacks.onUsage?.(message.usage as Parameters<NonNullable<PiTurnOptions["onUsage"]>>[0]); return;
			case "mcp_state": {
				const state = message.state as import("../mcp-config.js").McpServerState;
				setMcpServerState(message.scope, message.digest, message.connectionId, state);
				if (state.status === "disconnected") finishMcpServerState(message.scope, message.digest, message.connectionId);
				return;
			}
			case "completed": this.resolveTerminal(message.result); this.close(); signalWorkerGroup(this.child, "SIGTERM"); return;
			case "failed": { const error = new Error(message.error); this.rejectReady(error); this.rejectTerminal(error); this.close(); signalWorkerGroup(this.child, "SIGTERM"); return; }
			default: return;
		}
	}

	private registerUiResponse(uiId: string, requestId: string): void {
		if (!this.sessionId) return;
		registerPiWorkerUiResponder(this.sessionId, uiId, (response) => {
			this.send({ id: this.id(), type: "ui_result", requestId, value: response.cancelled === true ? undefined : response.value ?? response.confirmed });
		});
	}

	start(options: WorkerOptions, tools: PiWorkerToolDescriptor[]): void {
		const workerPath = fileURLToPath(new URL("./pi-worker-entry.js", import.meta.url));
		this.unregisterKillSwitch = registerKillSwitchHandler(() => this.terminate(new Error("Global kill switch stopped the Pi worker")));
		const onAbort = () => this.terminate(this.callbacks.signal?.reason instanceof Error ? this.callbacks.signal.reason : new Error("Pi worker cancelled"));
		this.callbacks.signal?.addEventListener("abort", onAbort, { once: true });
		this.terminal.finally(() => this.callbacks.signal?.removeEventListener("abort", onAbort)).catch(() => {});
		this.send({ id: this.id(), type: "start", secret: this.secret, options: toJsonValue(options) as Record<string, unknown>, tools });
	}

	waitReady(): Promise<void> { return this.ready; }
	wait(): Promise<unknown> { return this.terminal; }
	control(): PiSessionControl {
		return {
			setModel: (providerId, modelId) => this.controlValue("set_model", `${providerId}/${modelId}`),
			setThinkingLevel: (level) => this.controlValue("set_thinking_level", level),
			steer: (prompt, images) => this.controlInput("steer", prompt, images),
			followUp: (prompt, images) => this.controlInput("follow_up", prompt, images),
		};
	}
	private async controlValue(action: "set_model" | "set_thinking_level", value: string): Promise<void> {
		await this.request((id) => ({ id, type: "session_control", action, value }));
	}
	private async controlInput(action: "steer" | "follow_up", prompt: string, images?: import("@earendil-works/pi-ai").ImageContent[]): Promise<"handled" | "queued"> {
		const response = await this.request((id) => ({ id, type: "session_control", action, prompt, ...(images ? { images: toJsonValue(images) as unknown[] } : {}) }));
		if (response.type !== "session_control_result" || !response.disposition) throw new Error("Pi worker did not return a session control disposition");
		return response.disposition as "handled" | "queued";
	}
	private request(makeMessage: (id: string) => PiWorkerMessage): Promise<PiWorkerMessage> {
		const id = this.id();
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.send(makeMessage(id));
		});
	}
	private id(): string { return String(++this.nextId); }
	private send(message: PiWorkerMessage): void {
		if (this.closed || !this.child.stdin.writable) return;
		try { this.child.stdin.write(`${JSON.stringify(signPiWorkerMessage(this.secret, message))}\n`); }
		catch (error) { this.terminate(error instanceof Error ? error : new Error(String(error))); }
	}
	private failPending(error: Error): void { for (const request of this.pending.values()) request.reject(error); this.pending.clear(); }
	private close(): void {
		if (this.closed) return; this.closed = true; this.stopMemoryMonitor(); this.stopCpuMonitor(); this.unregisterKillSwitch(); this.unregisterMandateRevocation?.();
		if (this.sessionId) { const requests = uiResponders.get(this.sessionId); for (const id of this.uiIds) requests?.delete(id); if (requests && !requests.size) uiResponders.delete(this.sessionId); }
	}
	private terminate(error: Error): void {
		if (this.closed) return;
		this.workerAbort.abort(error);
		this.close(); this.rejectReady(error); this.failPending(error); this.rejectTerminal(error);
		signalWorkerGroup(this.child, "SIGKILL");
	}
}

const uiResponders = new Map<string, Map<string, (response: Record<string, unknown>) => void>>();
export function registerPiWorkerUiResponder(sessionId: string, requestId: string, respond: (response: Record<string, unknown>) => void): void {
	const requests = uiResponders.get(sessionId) ?? new Map(); requests.set(requestId, respond); uiResponders.set(sessionId, requests);
}
export function respondToPiWorkerUi(sessionId: string, response: Record<string, unknown>): boolean {
	const requests = uiResponders.get(sessionId); const id = typeof response.id === "string" ? response.id : ""; const respond = requests?.get(id);
	if (!respond) return false; requests!.delete(id); if (!requests!.size) uiResponders.delete(sessionId); respond(response); return true;
}

export async function runPiTurnInWorker(options: PiTurnOptions): Promise<{ newMessages: import("@earendil-works/pi-agent-core").AgentMessage[]; messages: import("@earendil-works/pi-agent-core").AgentMessage[]; text: string; modelFallbackMessage?: string; usage: PiRunUsage }> {
	if (!Number.isInteger(options.agentDepth ?? 0) || (options.agentDepth ?? 0) < 0 || (options.agentDepth ?? 0) > 2) throw new Error("Pi child-agent recursion limit exceeded (maximum depth is 2)");
	const deadline = Date.now() + 60_000;
	options.signal?.throwIfAborted();
	let reservation = reservePiWorkerTree();
	while (!reservation.ok && reservation.saturated && options.executionSource === "swarm_worker" && Date.now() < deadline) {
		await delay(200, undefined, { signal: options.signal });
		reservation = reservePiWorkerTree();
	}
	// A saturated slot is capacity, not a failed turn: the caller keeps the work and retries.
	if (!reservation.ok) throw piWorkerCapacityError(reservation.reason);
	try { return await runPiTurnWithReservedMemory(options); }
	finally { reservation.release(); }
}

async function runPiTurnWithReservedMemory(options: PiTurnOptions): Promise<{ newMessages: import("@earendil-works/pi-agent-core").AgentMessage[]; messages: import("@earendil-works/pi-agent-core").AgentMessage[]; text: string; modelFallbackMessage?: string; usage: PiRunUsage }> {
	if (!Number.isInteger(options.agentDepth ?? 0) || (options.agentDepth ?? 0) < 0 || (options.agentDepth ?? 0) > 2) throw new Error("Pi child-agent recursion limit exceeded (maximum depth is 2)");
	const settings = await getAppSettings();
	const executionSource = options.executionSource ?? (options.uiSessionId ? "interactive_session" : "managed_execution");
	const autonomous = ["task_runtime", "superagent_worker", "swarm_worker"].includes(executionSource) || (executionSource === "managed_execution" && options.codingMode === true);
	if (autonomous) { const reservation = reserveAutonomousAction(); if (!reservation.ok) throw new Error(reservation.reason); }
	const category: PiUsageCategory = ["interactive_session", "gateway_write", "gateway_read", "swarm_worker"].includes(executionSource) ? "personal" : "execution";
	const configured: PiRunBudget = { ...(category === "personal" ? interactiveRunBudget(settings) : DEFAULT_PI_RUN_BUDGET), ...options.budget };
	const budget = enforceHardRunLimits(configured, category === "personal" ? MAX_INTERACTIVE_TOOL_CALLS : DEFAULT_PI_RUN_BUDGET.maxToolCalls, category === "personal" ? INTERACTIVE_RUN_TOKENS : DEFAULT_PI_RUN_BUDGET.maxTotalTokens, category === "personal" ? INTERACTIVE_RUN_MS : DEFAULT_PI_RUN_BUDGET.maxDurationMs);
	const reservation = reservePiRunBudget(category, budget.maxTotalTokens);
	if (!reservation.ok) { if (autonomous) finishAutonomousAction("cancelled"); throw new Error(reservation.reason); }
	if (budget.maxTotalTokens !== undefined) budget.maxTotalTokens = Math.min(budget.maxTotalTokens, reservation.reservedTokens);
	let used = 0;
	let observedMessageTokens = 0;
	let usageReported = false;
	let outcome: "completed" | "failed" | "cancelled" = "failed";
	const tools = new Map((options.tools ?? []).map((tool) => [tool.name, tool]));
	const descriptors = (options.tools ?? []).map((tool) => toJsonValue({ name: tool.name, label: tool.label, description: tool.description, promptSnippet: tool.promptSnippet, parameters: tool.parameters } as PiWorkerToolDescriptor));
	const { signal: _signal, tools: _tools, onSession: _onSession, onSessionControl: _onSessionControl, onMandateReady: _onMandateReady, onMcpServerState: _onMcpServerState, onEvent: _onEvent, onUsage: _onUsage, onMemorySample: _onMemorySample, maxMemoryMb: _maxMemoryMb, onCpuSample: _onCpuSample, maxCpuSeconds: _maxCpuSeconds, onUiRequest: _onUiRequest, onCheckpointMessage: _onCheckpointMessage, requestToolApproval: _requestToolApproval, ...serializableOptions } = options;
	const childOptions = { ...serializableOptions, budget, tools: [] as [], workerChild: true as const } as WorkerOptions;
	const heapLimitMb = workerHeapLimitMb(options.maxMemoryMb);
	const childArgs = [
		...(heapLimitMb ? [`--max-old-space-size=${heapLimitMb}`] : []),
		fileURLToPath(new URL("./pi-worker-entry.js", import.meta.url)),
	];
	const child = spawn(process.execPath, childArgs, { cwd: options.cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", AETHER_PI_WORKER_CHILD: "1" }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
	const hostCallbacks: WorkerCallbacks = {
		...options,
		signal: options.signal,
		onEvent: (event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				const tokens = event.message.usage?.totalTokens;
				if (typeof tokens === "number" && Number.isFinite(tokens)) observedMessageTokens += Math.max(0, Math.trunc(tokens));
				used = observedMessageTokens;
				recordPiRunBudgetUsage(category, used, reservation.reservationId);
			}
			options.onEvent?.(event);
		},
		onUsage: (usage) => { usageReported = true; used = Math.max(0, Math.trunc(usage.totalTokens)); recordPiRunBudgetUsage(category, used, reservation.reservationId); options.onUsage?.(usage); },
	};
	const host = new PiWorkerHost(child, hostCallbacks, tools, options.uiSessionId, options.maxMemoryMb, options.maxCpuSeconds);
	try {
		host.start(childOptions, descriptors);
		await host.waitReady();
		options.onSessionControl?.(host.control());
		const result = await host.wait() as { newMessages: unknown[]; messages: unknown[]; text: string; modelFallbackMessage?: string; usage: { totalTokens?: number } };
		used = Math.max(0, Math.trunc(result.usage?.totalTokens ?? 0)); usageReported = true; outcome = "completed"; return result as never;
	} catch (error) {
		if (options.signal?.aborted) { outcome = "cancelled"; used = observedMessageTokens; }
		else if (!usageReported) used = reservation.reservedTokens;
		throw error;
	}
	finally { finishPiRunBudget(category, used, reservation.reservedTokens, reservation.reservationId); if (autonomous) finishAutonomousAction(outcome === "completed" ? true : outcome === "cancelled" ? "cancelled" : false); }
}
