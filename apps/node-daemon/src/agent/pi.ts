import { mkdir } from "node:fs/promises";
import { realpathSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import {
	createAgentSession,
	type AgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type FileEntry,
	type AgentSessionEvent,
	type ToolDefinition,
	type ExtensionUIContext,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { assertNodeWritesEnabled, dataDir } from "../paths.js";
import { loadAetherPiModelConfig } from "./model-config.js";
import { finishActivity, recordActivity } from "./activity.js";
import { createPiCodingCapabilityTools, type JevApprovalHandler, requestCapabilityApproval, wrapWorkspaceReadCapabilities } from "./capability-gateway.js";
import { createSystemMemoryTools } from "./system-tools.js";
import { createWebTools } from "./web-tools.js";
import { createTaskTools } from "./task-tools.js";
import type { createBrowserTools } from "./browser-tools.js";
import { createCalendarTools } from "./calendar-tools.js";
import { searchSemanticMemory } from "../semantic-memory.js";
import { memoryOverview } from "../memory-overview.js";
import { loadMcpTools } from "./mcp-tools.js";
import { wrapJevTools } from "../jev-runtime.js";
import { assertActionAuthorizationExecutable, authorizeAction, beginExecutionMandate, closeExecutionMandate, digestActionArguments, registerMandateRevocationHandler, updateActionAuthorization, type MandateOutcome } from "../authorization-ops.js";
import { buildRuntimeContext } from "../context-builder.js";
import { getAppSettings, getUserProfile } from "../conversation-config.js";
import { buildPersonaSection, createPersonaContextExtension } from "./persona-context.js";
import { tryAutomaticToolApproval } from "../approval-policy.js";
import { recallContextMemory, type ContextMemoryRecord } from "../memory-ops.js";
import { createRunGovernance, DEFAULT_PI_RUN_BUDGET, enforceHardRunLimits, INTERACTIVE_RUN_MS, INTERACTIVE_RUN_TOKENS, MAX_INTERACTIVE_TOOL_CALLS, interactiveRunBudget, type PiRunBudget } from "./run-governance.js";
import { finishAutonomousAction, finishPiRunBudget, registerKillSwitchHandler, reserveAutonomousAction, reservePiRunBudget, type PiUsageCategory } from "../safety-ops.js";
import { listCachedPiExtensionCommands, loadIsolatedPiExtensions } from "./extension-host.js";
import { runPiTurnInWorker, respondToPiWorkerUi } from "./pi-worker-host.js";

const pendingPiUiResponses = new Map<string, Map<string, (value: unknown) => void>>();

function globalSkillPaths(root: string): string[] {
	try {
		return [root, ...readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => join(root, entry.name))];
	} catch { return []; }
}

export function respondToPiUi(sessionId: string, response: Record<string, unknown>): boolean {
	const id = typeof response.id === "string" ? response.id : "";
	const pending = pendingPiUiResponses.get(sessionId)?.get(id);
	if (!pending) return respondToPiWorkerUi(sessionId, response);
	pendingPiUiResponses.get(sessionId)?.delete(id);
	if (response.cancelled === true) pending(undefined);
	else if (typeof response.confirmed === "boolean") pending(response.confirmed);
	else if (typeof response.value === "string") pending(response.value);
	else pending(undefined);
	return true;
}

function createPiUiContext(sessionId: string, emit: (event: unknown) => void): ExtensionUIContext {
	const pending = pendingPiUiResponses.get(sessionId) ?? new Map<string, (value: unknown) => void>();
	pendingPiUiResponses.set(sessionId, pending);
	const request = (method: string, fields: Record<string, unknown>): Promise<unknown> => new Promise((resolve) => {
		const id = randomUUID();
		pending.set(id, resolve);
		emit({ type: "extension_ui_request", id, method, ...fields });
	});
	const noop = () => undefined;
	return {
		select: async (title: string, options: string[], opts?: Parameters<ExtensionUIContext["select"]>[2]) => await request("select", { title, options, ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}) }) as string | undefined,
		confirm: async (title: string, message: string, opts?: Parameters<ExtensionUIContext["confirm"]>[2]) => Boolean(await request("confirm", { title, message, ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}) })),
		input: async (title: string, placeholder?: string, opts?: Parameters<ExtensionUIContext["input"]>[2]) => await request("input", { title, ...(placeholder ? { placeholder } : {}), ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}) }) as string | undefined,
		notify: (message: string, notifyType: "info" | "warning" | "error" = "info") => emit({ type: "extension_ui_request", id: randomUUID(), method: "notify", message, notifyType }),
		onTerminalInput: () => () => undefined,
		setStatus: noop,
		setWorkingMessage: noop,
		setWorkingVisible: noop,
		setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop,
		setWidget: noop,
		setFooter: noop,
		setHeader: noop,
		setTitle: noop,
		custom: async () => { throw new Error("Custom terminal UI is not supported by the Electron Pi runtime"); },
		pasteToEditor: (text: string) => emit({ type: "extension_ui_request", id: randomUUID(), method: "set_editor_text", text }),
		setEditorText: (text: string) => emit({ type: "extension_ui_request", id: randomUUID(), method: "set_editor_text", text }),
		getEditorText: () => "",
		editor: async (title: string, prefill?: string) => await request("editor", { title, ...(prefill ? { prefill } : {}) }) as string | undefined,
		addAutocompleteProvider: noop,
		setEditorComponent: noop,
	} as unknown as ExtensionUIContext;
}

function clearPiUiRequests(sessionId: string): void {
	const pending = pendingPiUiResponses.get(sessionId);
	if (!pending) return;
	for (const resolve of pending.values()) resolve(undefined);
	pendingPiUiResponses.delete(sessionId);
}

export type PiSessionOptions = {
	cwd: string;
	signal?: AbortSignal;
	tools?: ToolDefinition[];
	/** Add upstream Pi coding tools wrapped by Aether's workspace and Jev gates. */
	codingMode?: boolean;
	permissionMode?: "bypass" | "workspace";
	/** Disable third-party Pi extension tools for restrictive Worker Profiles. */
	extensionsEnabled?: boolean;
	/** Present no tools for turns that only synthesize text. */
	textOnly?: boolean;
	model?: string | { providerId: string; modelId: string };
	thinkingLevel?: string;
	history?: AgentMessage[];
	requestToolApproval?: JevApprovalHandler;
	/** Durable OS Runtime authorization context. Required for mutating Pi tools. */
	mandateId?: string;
	/** Optional parent run whose active capabilities may be inherited with attenuation. */
	parentMandateId?: string;
	/** User prompt used by the OS Runtime Context Builder for relevant memory retrieval. */
	contextQuery?: string;
	executionSource?: string;
	/** Continue the restored Pi transcript from its last user or tool-result checkpoint. */
	continueFromCheckpoint?: boolean;
	/** Persist complete Pi messages as they cross the SDK's message_end boundary. */
	onCheckpointMessage?: (message: AgentMessage) => Promise<void>;
	jevSessionId?: string;
	onJevEvent?: (event: Record<string, unknown>) => void;
	uiSessionId?: string;
	onUiRequest?: (event: unknown) => void;
	onMcpServerState?: (state: { scope: string; digest: string; connectionId: string; state: import("../mcp-config.js").McpServerState }) => void;
};

/** Refresh OS Runtime facts at Pi's safe pre-provider context checkpoint. */
export function createRuntimeContextRefreshExtension(cwd: string, query: string, mandateId?: string, agentId?: string): ExtensionFactory {
	return (pi) => {
		pi.on("context_with_system", (event) => {
			const runtimeContext = buildRuntimeContext(cwd, query, mandateId, agentId);
			if (!runtimeContext) return;
			const systemIndex = event.messages.findIndex((message) => message.role === "system");
			if (systemIndex < 0) return;
			const systemMessage = event.messages[systemIndex];
			if (!systemMessage || systemMessage.role !== "system" || typeof systemMessage.content !== "string") return;
			const messages = [...event.messages];
			messages[systemIndex] = { ...systemMessage, content: `${systemMessage.content}\n\n${runtimeContext}` };
			return { messages };
		});
	};
}

function buildActiveToolSections(selectedTools: Iterable<string>): { capabilities: string; webTools?: string } {
	const active = new Set(selectedTools);
	const capabilities = [
		active.has("browser") ? "browser opens interactive webpages, reads content, clicks, fills forms and captures screenshots." : "",
		active.has("calendar") ? "calendar manages local calendar events and optional advance reminders." : "",
		active.has("reminder_create") ? "reminder_create schedules a persistent notification. Use ISO timestamps including timezone. task_status shows tasks and run results; task_set_paused changes schedules; task_cancel_run cancels active runs." : "",
		active.has("bash") ? "bash executes terminal commands through AetherOS authorization and risk checks." : "",
		active.has("read") ? "workspace_* tools are scoped to the project. Use read or bash for authorized global files and skill files outside the workspace. A workspace tool rejection does not mean all filesystem access is denied." : "",
		active.has("memory_search") ? "Use memory_search to recall past facts by meaning and memory_overview for source-linked scenario and personal summaries. Memory access follows the current agent session's sharing rules." : "",
	].filter(Boolean).join("\n");
	const webTools = active.has("web_search") && active.has("web_fetch")
		? "Current AetherOS tools include web_search for live public web search and web_fetch for reading public HTTPS pages. Use them when the user asks for current online information. Previous conversation claims that web search or HTTP access is unavailable are outdated; check the current tools instead of repeating those claims."
		: undefined;
	return { capabilities, webTools };
}

/** Keep restored conversations informed when their tool set changes between turns, including continue/retry turns. */
export function createActiveToolContextExtension(fallbackActiveTools?: readonly string[]): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			const { capabilities, webTools } = buildActiveToolSections(event.systemPromptOptions.selectedTools ?? []);
			event.systemPromptOptions.sections.aether_capabilities = capabilities;
			if (webTools) event.systemPromptOptions.sections.aether_web_tools = webTools;
			else delete event.systemPromptOptions.sections.aether_web_tools;
		});
		pi.on("context_with_system", (event) => {
			const systemIndex = event.messages.findIndex((message) => message.role === "system");
			if (systemIndex < 0) return;
			const systemMessage = event.messages[systemIndex];
			if (!systemMessage || systemMessage.role !== "system" || typeof systemMessage.content !== "string") return;
			const activeTools = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : (fallbackActiveTools ?? []);
			const { capabilities, webTools } = buildActiveToolSections(activeTools);
			let content = systemMessage.content;
			if (capabilities && !content.includes("<aether_capabilities>")) {
				content = `${content}\n\n<aether_capabilities>\n${capabilities}\n</aether_capabilities>`;
			}
			if (webTools && !content.includes("<aether_web_tools>")) {
				content = `${content}\n\n<aether_web_tools>\n${webTools}\n</aether_web_tools>`;
			}
			if (content === systemMessage.content) return;
			const messages = [...event.messages];
			messages[systemIndex] = { ...systemMessage, content };
			return { messages };
		});
	};
}

/**
 * Create a session through the upstream Pi SDK without forking or patching it.
 * Pi's official tool implementations are wrapped as custom SDK tools so Aether can enforce
 * workspace confinement and Jev pre-execution checks. The SDK's implicit defaults stay disabled.
 */
/**
 * Ceiling for one tool result inside a swarm lane.
 *
 * A lane re-sends its whole transcript on every step, so one `cat` of a big file or a full test log
 * costs that many characters on every following call. Twelve kilobytes keeps errors, diffs and the
 * head of a file intact; anything larger is marked and can be re-read in pieces.
 */
const SWARM_TOOL_RESULT_CHARS = 12_000;

/** Trim oversized text blocks, keeping the head (the part that usually matters) and a marker. */
export function capToolResultContent(content: unknown, maxChars: number): { content: unknown; dropped: number } {
	if (!Array.isArray(content)) return { content, dropped: 0 };
	let budget = maxChars;
	let dropped = 0;
	const next = content.map((block) => {
		if (!block || typeof block !== "object") return block;
		const part = block as Record<string, unknown>;
		if (part.type !== "text" || typeof part.text !== "string") return block;
		if (part.text.length <= budget) {
			budget -= part.text.length;
			return block;
		}
		const keep = Math.max(0, budget);
		budget = 0;
		dropped += 1;
		return { ...part, text: `${part.text.slice(0, keep)}\n\n[tool output truncated: ${part.text.length} chars total, ${part.text.length - keep} hidden]` };
	});
	return { content: next, dropped };
}

/** Wrap tools so a single result cannot blow up a lane's per-step prompt. */
function capToolResults<T extends { execute: (...args: never[]) => Promise<{ content: unknown }> }>(tools: T[], maxChars: number): T[] {
	return tools.map((tool) => ({
		...tool,
		execute: async (...args: never[]) => {
			const result = await tool.execute(...args);
			const { content, dropped } = capToolResultContent((result as { content?: unknown }).content, maxChars);
			return dropped > 0 ? { ...result, content } : result;
		},
	}));
}

export async function createPiSession({ cwd, tools = [], codingMode = false, permissionMode, extensionsEnabled = true, textOnly = false, model: modelChoice, thinkingLevel, history = [], requestToolApproval, jevSessionId, onJevEvent, mandateId, contextQuery, uiSessionId, onUiRequest, onMcpServerState, executionSource, signal }: PiSessionOptions) {
	signal?.throwIfAborted();
	const approvalHandler: JevApprovalHandler = (request) => requestCapabilityApproval(
		requestToolApproval ?? (async (approval) => (await tryAutomaticToolApproval(approval, uiSessionId ?? jevSessionId ?? `pi:${mandateId}`)) ?? false), request, signal,
	);
	if (codingMode && !mandateId) throw new Error("A durable execution mandate is required for Pi coding tools");
	// Use Aether's existing agent directory so Pi loads the user's installed
	// skills and extensions. Keep Pi's generated model catalogue separate from
	// the legacy provider config.
	const agentDir = join(dataDir, "agent");
	const piRuntimeDir = join(dataDir, "pi-agent");
	assertNodeWritesEnabled();
	await mkdir(agentDir, { recursive: true, mode: 0o700 });
	await mkdir(piRuntimeDir, { recursive: true, mode: 0o700 });

	const aetherModels = await loadAetherPiModelConfig();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dataDir, "auth.json"),
		modelsPath: join(piRuntimeDir, "models.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	for (const provider of aetherModels.providers) {
		modelRuntime.registerProvider(provider.providerId, {
			name: provider.name,
			baseUrl: provider.baseUrl,
			...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
			api: provider.api,
			models: provider.models.map(({ id, name, api, input, cost, contextWindow, maxTokens, reasoning }) => ({
				type: "chat" as const,
				id, name, api, input, cost, contextWindow, maxTokens, reasoning,
			})),
		});
	}
	let model: Model<any> | undefined;
	const effectiveModelChoice = modelChoice ?? aetherModels.defaultModel;
	if (typeof effectiveModelChoice === "string") {
		const matching = modelRuntime.getModels().filter((candidate) => candidate.id === effectiveModelChoice);
		if (matching.length !== 1) throw new Error(`Pi model not found or ambiguous: ${effectiveModelChoice}`);
		model = matching[0];
	} else if (effectiveModelChoice) {
		model = modelRuntime.getModel(effectiveModelChoice.providerId, effectiveModelChoice.modelId);
		if (!model) throw new Error(`Pi model not found: ${effectiveModelChoice.providerId}/${effectiveModelChoice.modelId}`);
	}
	const sessionEntries: FileEntry[] = history.map((message, index) => ({
		type: "message",
		id: `aether-history-${index}`,
		parentId: index === 0 ? null : `aether-history-${index - 1}`,
		timestamp: new Date(typeof message.timestamp === "number" ? message.timestamp : Date.now()).toISOString(),
		message,
	}));
	const sessionManager = SessionManager.inMemory(cwd, uiSessionId ? { id: uiSessionId } : undefined, sessionEntries);
	const isolatedExtensions = extensionsEnabled && !textOnly
		? await loadIsolatedPiExtensions(agentDir, mandateId, approvalHandler, sessionEntries)
		: { tools: [], commands: [], interceptors: [], dispatchEvent: async () => {}, dispose: () => {} };
	let session: AgentSession | undefined;
	let browser: ReturnType<typeof createBrowserTools> | undefined;
	let modelFallbackMessage: string | undefined;
	let mcp: Awaited<ReturnType<typeof loadMcpTools>> = { tools: [], dispose: async () => {} };
	try {
		if (!textOnly && extensionsEnabled && mandateId) mcp = await loadMcpTools({ cwd, mandateId, signal, scope: uiSessionId, requestApproval: approvalHandler, onServerState: onMcpServerState });
		signal?.throwIfAborted();
		if (!textOnly) browser = (await import("./browser-tools.js")).createBrowserTools();
		const memoryRecallVersions = new Map<string, string>();
		const searchedMemoryReferences = new Map<string, ContextMemoryRecord>();
		const activeTools = textOnly ? [] : [
			...tools,
			...(browser?.tools ?? []),
			...(mandateId ? createWebTools(cwd, mandateId) : []),
			...(mandateId ? createTaskTools(cwd) : []),
			...(mandateId ? createCalendarTools(cwd) : []),
			...(mandateId ? [{
				name: "memory_overview", label: "Memory overview", description: "Read source-linked extractive summaries grouped into project/scenario knowledge and personal profile memory. Access is checked for this agent session.",
				parameters: Type.Object({}), execute: async () => ({content:[{type:"text" as const,text:JSON.stringify(memoryOverview(cwd,uiSessionId))}],details:undefined}),
			} as ToolDefinition] : []),
			...(mandateId ? [{
				name: "memory_search", label: "Search memory semantically",
				description: "Search authorized project, global and personal memories by meaning using a local Chinese embedding model. Use when wording differs from past memories. Initial model download and first indexing can take time. Continue source pages with memory_recall using the returned ID and version.",
				parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 1000 }) }),
				execute: async (_id: string, args: { query: string }, toolSignal?: AbortSignal) => {
					const matches=await searchSemanticMemory(cwd,args.query,uiSessionId,toolSignal);
					for(const match of matches) searchedMemoryReferences.set(match.id,{...match,source:match.scope==="user"?"personal_memory":"project_memory",label:match.id});
					return { content: [{ type: "text" as const, text: JSON.stringify(matches) }], details: undefined };
				},
			} as ToolDefinition] : []),
			...mcp.tools,
			...(mandateId ? createSystemMemoryTools(cwd, mandateId) : []),
			...(mandateId && contextQuery?.trim() ? [{
				name: "memory_recall",
				label: "Recall memory reference",
				description: "Read a bounded page from a memory reference listed in the current runtime context. Continue with nextOffset and version to follow the same memory revision.",
				promptSnippet: "Recall a selected memory reference by ID and offset",
				parameters: Type.Object({ referenceId: Type.String({ minLength: 1 }), offset: Type.Optional(Type.Integer({ minimum: 0 })), version: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })) }),
				execute: async (_callId: string, params: { referenceId: string; offset?: number; version?: string }) => {
					const offset = params.offset ?? 0;
					const version = params.version ?? (offset > 0 ? memoryRecallVersions.get(params.referenceId) : undefined) ?? searchedMemoryReferences.get(params.referenceId)?.version;
					const args = { referenceId: params.referenceId, offset, version, query: contextQuery };
					const authorization = authorizeAction({ mandateId, capability: "memory.read", action: "memory_recall", resource: realpathSync.native(cwd), argumentsDigest: digestActionArguments(JSON.stringify(args)) });
					if (!authorization.allowed) return { content: [{ type: "text" as const, text: `Memory recall denied: ${authorization.reason}` }], details: undefined, isError: true };
					try {
						updateActionAuthorization(authorization.authorizationId, "authorized", "Memory reference recall authorized");
						assertActionAuthorizationExecutable(authorization.authorizationId);
						const page = recallContextMemory(cwd, contextQuery, params.referenceId, offset, 4_000, version, uiSessionId,searchedMemoryReferences.get(params.referenceId));
						if (!page) throw new Error("Memory reference is not available in the current prompt or has expired");
						memoryRecallVersions.set(page.id, page.version);
						updateActionAuthorization(authorization.authorizationId, "succeeded", `Read memory characters ${page.offset}-${page.offset + page.content.length} of ${page.totalChars}`);
						return { content: [{ type: "text" as const, text: JSON.stringify({ referenceId: page.id, version: page.version, label: page.label, offset: page.offset, totalChars: page.totalChars, nextOffset: page.nextOffset, content: page.content }) }], details: undefined };
					} catch (error) {
						updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
						return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
					}
				},
			} as unknown as ToolDefinition] : []),
			...isolatedExtensions.tools,
			...(codingMode ? await createPiCodingCapabilityTools(cwd, mandateId!, approvalHandler, permissionMode ?? ((await getAppSettings()).piPermissionMode === "workspace" ? "workspace" : "bypass")) : []),
		];
		const managedTools = activeTools.map((tool) => {
			const capability = ["memory_search","memory_overview"].includes(tool.name) ? "memory.read" : tool.name === "browser" ? "web.read" : tool.name === "calendar" ? "calendar.manage" : ["reminder_create", "task_status", "task_set_paused", "task_cancel_run"].includes(tool.name) ? "task.manage" : undefined;
			if (!capability || !mandateId) return tool;
			return { ...tool, execute: async (...args: Parameters<typeof tool.execute>) => {
				const authorization = authorizeAction({ mandateId, capability, action: `tool:${tool.name}`, resource: cwd, argumentsDigest: digestActionArguments(JSON.stringify(args[1])) });
				if (!authorization.allowed) throw new Error(authorization.reason);
				updateActionAuthorization(authorization.authorizationId, "authorized", "Run capability accepted");
				try {
					assertActionAuthorizationExecutable(authorization.authorizationId);
					const result = await tool.execute(...args);
					assertActionAuthorizationExecutable(authorization.authorizationId);
					updateActionAuthorization(authorization.authorizationId, "succeeded", "Tool completed");
					return result;
				} catch (error) {
					updateActionAuthorization(authorization.authorizationId, "failed", String(error));
					throw error;
				}
			} };
		});
		const authorizedTools = wrapWorkspaceReadCapabilities(managedTools, cwd, mandateId!);
		const jevGuardedTools = await wrapJevTools(authorizedTools, jevSessionId ?? randomUUID(), onJevEvent);
		// A lane pays for every character of a tool result on every later step of the turn.
		const guardedTools = executionSource === "swarm_worker"
			? capToolResults(jevGuardedTools, SWARM_TOOL_RESULT_CHARS)
			: jevGuardedTools;
		const commandFactories: ExtensionFactory[] = isolatedExtensions.commands.map((command) => (pi) => {
			pi.registerCommand(command.name, {
				description: command.description,
				handler: async (args) => await command.execute(args, (request, respond) => {
					if (!uiSessionId || !onUiRequest) { respond(undefined); return; }
					const method = typeof request.method === "string" ? request.method : "";
					const id = randomUUID();
					if (method === "notify" || method === "set_editor_text") {
						onUiRequest({ type: "extension_ui_request", id, ...request });
						return;
					}
					const pending = pendingPiUiResponses.get(uiSessionId) ?? new Map<string, (value: unknown) => void>();
					pendingPiUiResponses.set(uiSessionId, pending);
					pending.set(id, respond);
					onUiRequest({ type: "extension_ui_request", id, ...request });
				}),
			});
		});
		const interceptorFactories: ExtensionFactory[] = isolatedExtensions.interceptors.map((interceptor) => (pi) => {
			pi.on("tool_call", async (event) => {
				const eventInput = event.input as Record<string, unknown>;
				const { input, result } = await interceptor.toolCall({ ...event, input: eventInput });
				for (const key of Object.keys(eventInput)) if (!(key in input)) delete eventInput[key];
				Object.assign(eventInput, input);
				return result;
			});
			pi.on("tool_result", async (event) => await interceptor.toolResult(event as unknown as Record<string, unknown>) as never);
		});
		const persona = buildPersonaSection(await getUserProfile());
		const extensionFactories: ExtensionFactory[] = [createActiveToolContextExtension(guardedTools.map((tool) => tool.name)), createPersonaContextExtension(persona), ...(textOnly ? [] : [createRuntimeContextRefreshExtension(cwd, contextQuery ?? "", mandateId, uiSessionId)]), ...commandFactories, ...interceptorFactories];
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: textOnly,
			extensionFactories,
			additionalSkillPaths: textOnly ? [] : [join(dataDir, "memories", "skills"), ...globalSkillPaths(join(homedir(), ".pi", "agent", "skills")), ...globalSkillPaths(join(homedir(), ".agents", "skills"))],
		});
		await resourceLoader.reload({ resolveProjectTrust: async () => false });
		const created = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			...(model ? { model } : {}),
			sessionManager,
			settingsManager,
			resourceLoader,
			// Disable Pi's unwrapped built-in tools while retaining Aether's guarded custom tools.
			noTools: "builtin",
			customTools: guardedTools,
		});
		session = created.session;
		modelFallbackMessage = created.modelFallbackMessage;
		if (guardedTools.length > 0) session.setActiveToolsByName(guardedTools.map((tool) => tool.name));
		if (thinkingLevel) session.setThinkingLevel(thinkingLevel as Parameters<typeof session.setThinkingLevel>[0]);
		if (history.length > 0) {
			const systemMessages = session.agent.state.messages.filter((message) => message.role === "system");
			session.agent.state.messages = [...systemMessages, ...history];
		}
	} catch (error) {
		session?.dispose();
		await browser?.dispose();
		isolatedExtensions.dispose();
		await mcp.dispose();
		throw error;
	}

	return {
		session: session!, modelRuntime, modelFallbackMessage,
		dispatchExtensionEvent: isolatedExtensions.dispatchEvent,
		disposeExtensions: async () => { isolatedExtensions.dispose(); await mcp.dispose(); await browser?.dispose(); },
	};
}

export type PiSessionControl = {
	setModel(providerId: string, modelId: string): Promise<void>;
	setThinkingLevel(level: string): Promise<void>;
	steer(prompt: string, images?: ImageContent[]): Promise<"handled" | "queued">;
	followUp(prompt: string, images?: ImageContent[]): Promise<"handled" | "queued">;
};

export type PiTurnOptions = PiSessionOptions & {
	prompt: string;
	/** Host-selected SuperAgent Worker Profile; used to assign a stable security principal. */
	workerProfileId?: "coding" | "review";
	workerProfileName?: string;
	/** Host-computed child-agent depth. Root sessions are 0; direct swarm workers are 1. */
	agentDepth?: number;
	/** Durable Task Step identity for authorization, independent of the UI session. */
	authorizationSessionId?: string;
	images?: ImageContent[];
	signal?: AbortSignal;
	onSession?: (session: AgentSession) => void;
	onSessionControl?: (control: PiSessionControl) => void;
	onEvent?: (event: AgentSessionEvent) => void;
	uiSessionId?: string;
	onUiRequest?: (event: unknown) => void;
	budget?: PiRunBudget;
	onUsage?: (usage: ReturnType<ReturnType<typeof createRunGovernance>["usage"]>) => void;
	/** Sampled RSS of the isolated worker process tree. */
	maxMemoryMb?: number;
	onMemorySample?: (rssBytes: number) => void;
	/** Cumulative CPU-time ceiling for the isolated worker process tree. */
	maxCpuSeconds?: number;
	onCpuSample?: (cpuSeconds: number) => void;
	/** Internal marker used only inside the bounded Pi worker child. */
	workerChild?: boolean;
	onMandateReady?: (mandateId: string) => void;
};

/** Run one complete Pi agent turn and return its assistant messages and text. */
export async function runPiTurn(options: PiTurnOptions) {
	// Every turn (chat, task, swarm member) feeds the same per-conversation ring the swarm pane
	// reads, so a lane can show the live tool call instead of a bare "执行中".
	const activityKey = options.uiSessionId;
	const passthrough = options.onEvent;
	const observed: PiTurnOptions = activityKey
		? {
				...options,
				onEvent: (event) => {
					recordActivity(activityKey, event);
					passthrough?.(event);
				},
			}
		: options;
	const finish = (outcome: "done" | "error") => {
		if (activityKey) finishActivity(activityKey, outcome);
	};
	let settled = false;
	try {
		const result = process.env.AETHER_PI_WORKER_CHILD === "1" || observed.workerChild
			? await runPiTurnInProcess(observed)
			: await runPiTurnInWorker(observed);
		settled = true;
		finish("done");
		return result;
	} catch (error) {
		settled = true;
		finish("error");
		throw error;
	} finally {
		if (!settled && activityKey) finishActivity(activityKey, "error");
	}
}

export async function runPiTurnInProcess({ prompt, images, signal, onSession, onSessionControl, onEvent, onUsage, uiSessionId, authorizationSessionId, onUiRequest, onCheckpointMessage, budget, agentDepth = 0, workerChild = false, onMandateReady, workerProfileId, workerProfileName, ...sessionOptions }: PiTurnOptions) {
	if (!Number.isInteger(agentDepth) || agentDepth < 0 || agentDepth > 2) {
		throw new Error("Pi child-agent recursion limit exceeded (maximum depth is 2)");
	}
	const settings = await getAppSettings();
	const permissionMode = sessionOptions.permissionMode ?? (settings.piPermissionMode === "workspace" ? "workspace" : "bypass");
	const executionSource = sessionOptions.executionSource ?? (uiSessionId ? "interactive_session" : "managed_execution");
	const autonomousExecution = ["task_runtime", "superagent_worker", "swarm_worker"].includes(executionSource)
		|| (executionSource === "managed_execution" && sessionOptions.codingMode === true);
	if (autonomousExecution && !workerChild) {
		const actionReservation = reserveAutonomousAction();
		if (!actionReservation.ok) throw new Error(actionReservation.reason);
	}
	// Swarm workers run on behalf of a user-visible session, so they draw on the interactive
	// budget like the session that spawned them. Charging them to the shared background pool
	// starves a fan-out of three workers before any of them can edit a file.
	const budgetCategory: PiUsageCategory = ["interactive_session", "gateway_write", "gateway_read", "swarm_worker"].includes(executionSource) ? "personal" : "execution";
	const configuredBudget: PiRunBudget = { ...(budgetCategory === "personal" ? interactiveRunBudget(settings) : DEFAULT_PI_RUN_BUDGET), ...budget };
	const effectiveBudget = enforceHardRunLimits(configuredBudget, budgetCategory === "personal" ? MAX_INTERACTIVE_TOOL_CALLS : DEFAULT_PI_RUN_BUDGET.maxToolCalls, budgetCategory === "personal" ? INTERACTIVE_RUN_TOKENS : DEFAULT_PI_RUN_BUDGET.maxTotalTokens, budgetCategory === "personal" ? INTERACTIVE_RUN_MS : DEFAULT_PI_RUN_BUDGET.maxDurationMs);
	const governance = createRunGovernance(effectiveBudget);
	let mandateId: string;
	try {
		mandateId = await beginExecutionMandate({
		sessionId: authorizationSessionId ?? uiSessionId,
		parentMandateId: sessionOptions.parentMandateId,
		source: executionSource,
		cwd: sessionOptions.cwd,
		objective: prompt.trim() ? prompt : "[attachment]",
		codingMode: sessionOptions.codingMode === true,
		permissionMode,
			...(workerProfileId ? { workerProfileId, workerProfileName } : {}),
		});
		onMandateReady?.(mandateId);
	} catch (error) {
		if (autonomousExecution && !workerChild) finishAutonomousAction("cancelled");
		throw error;
	}
	let budgetReservation: ReturnType<typeof reservePiRunBudget> = { ok: true, reservedTokens: 0, reservationId: "" };
	try { if (!workerChild) budgetReservation = reservePiRunBudget(budgetCategory, effectiveBudget.maxTotalTokens); }
	catch (error) {
		closeExecutionMandate(mandateId, "failed");
		if (autonomousExecution && !workerChild) finishAutonomousAction("cancelled");
		throw error;
	}
	if (!budgetReservation.ok) {
		closeExecutionMandate(mandateId, "failed");
		if (autonomousExecution && !workerChild) finishAutonomousAction("cancelled");
		throw new Error(budgetReservation.reason);
	}
	// A reservation is a claim on the daily ledger, not a per-turn ceiling: clamp only when the
	// caller actually asked for a token limit.
	if (!workerChild && effectiveBudget.maxTotalTokens !== undefined) effectiveBudget.maxTotalTokens = Math.min(effectiveBudget.maxTotalTokens, budgetReservation.reservedTokens);
	let session: AgentSession | undefined;
	let unsubscribe: (() => void) | undefined;
	let disposeExtensions: (() => Promise<void>) | undefined;
	let dispatchExtensionEvent: ((event: Record<string, unknown>) => Promise<void>) | undefined;
	let outcome: MandateOutcome = "failed";
	let checkpointWrites = Promise.resolve();
	let skipInitialUserCheckpoint = !sessionOptions.continueFromCheckpoint;
	const setupController = new AbortController();
	const setupSignal = signal ? AbortSignal.any([signal, setupController.signal]) : setupController.signal;
	const abort = () => { setupController.abort(signal?.reason ?? new Error("Pi turn cancelled")); void session?.abort(); };
	const unregisterKillSwitch = registerKillSwitchHandler(abort);
	let budgetTimer: NodeJS.Timeout | undefined;
	const unregisterRevocation = registerMandateRevocationHandler(mandateId, abort);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		if (signal?.aborted) throw signal.reason ?? new Error("Pi turn cancelled");
		if (effectiveBudget.maxDurationMs !== undefined) {
			if (!Number.isFinite(effectiveBudget.maxDurationMs) || effectiveBudget.maxDurationMs <= 0) throw new Error("Pi run time budget must be a positive finite number");
			budgetTimer = setTimeout(() => { governance.expire(`Pi run exceeded the ${effectiveBudget.maxDurationMs}ms time budget`); abort(); }, effectiveBudget.maxDurationMs);
			budgetTimer.unref();
		}
		const created = await createPiSession({ ...sessionOptions, permissionMode, signal: setupSignal, contextQuery: prompt, mandateId, jevSessionId: uiSessionId ?? randomUUID(), onJevEvent: onEvent as unknown as ((event: Record<string, unknown>) => void) | undefined, uiSessionId, onUiRequest });
		session = created.session;
		disposeExtensions = created.disposeExtensions;
		dispatchExtensionEvent = created.dispatchExtensionEvent;
		setupSignal.throwIfAborted();
		if (governance.violation) throw new Error(governance.violation);
		const initialMessageCount = session.agent.state.messages.length;
		onSession?.(session);
		onSessionControl?.({
			setModel: async (providerId, modelId) => { const model = session!.modelRuntime.getModel(providerId, modelId); if (!model) throw new Error(`Pi model not found: ${providerId}/${modelId}`); await session!.setModel(model); },
			setThinkingLevel: async (level) => { session!.setThinkingLevel(level as Parameters<AgentSession["setThinkingLevel"]>[0]); },
			steer: (prompt, images) => session!.steer(prompt, images),
			followUp: (prompt, images) => session!.followUp(prompt, images),
		});
		if (uiSessionId && onUiRequest) session.extensionRunner.setUIContext(createPiUiContext(uiSessionId, onUiRequest), "rpc");
		if (onEvent || effectiveBudget || dispatchExtensionEvent) unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end" && onCheckpointMessage) {
				if (event.message.role === "user" && skipInitialUserCheckpoint) skipInitialUserCheckpoint = false;
				else {
					const message = event.message.role === "assistant" && governance.violation && ["error", "aborted"].includes(event.message.stopReason)
						? { ...event.message, errorMessage: governance.violation } : event.message;
					checkpointWrites = checkpointWrites.then(() => onCheckpointMessage(message));
				}
			}
			const violation = governance.observe(event);
			if (violation) abort();
			if (dispatchExtensionEvent) void dispatchExtensionEvent(event as unknown as Record<string, unknown>)
				.catch((error) => console.warn(`[pi-extension] lifecycle event failed: ${error instanceof Error ? error.message : String(error)}`));
			onEvent?.(event);
		});
		if (signal?.aborted) abort();
		if (sessionOptions.continueFromCheckpoint) await session.agent.continue();
		else await session.prompt(prompt, images?.length ? { images } : undefined);
		await checkpointWrites;
		setupSignal.throwIfAborted();
		if (governance.violation) throw new Error(governance.violation);
		const newMessages = session.agent.state.messages.slice(initialMessageCount)
			.filter((message) => message.role !== "user");
		const messages = newMessages.filter(isAssistantMessage);
		const lastMessage = messages.at(-1);
		if (lastMessage?.stopReason === "error" || lastMessage?.stopReason === "aborted") throw new Error(lastMessage.errorMessage || "Model response ended before the turn completed");
		outcome = "completed";
		return {
			newMessages,
			messages,
			text: messages.map(getAssistantText).join(""),
			modelFallbackMessage: created.modelFallbackMessage,
			usage: governance.usage(),
		};
	} catch (error) {
		let failure = error;
		try { await checkpointWrites; } catch (checkpointError) { failure = checkpointError; }
		if (governance.violation) throw new Error(governance.violation, { cause: error });
		if (setupSignal.aborted) outcome = "cancelled";
		throw failure;
	} finally {
		signal?.removeEventListener("abort", abort);
		unregisterKillSwitch();
		if (budgetTimer) clearTimeout(budgetTimer);
		const usage = governance.usage();
		if (!workerChild) finishPiRunBudget(budgetCategory, usage.totalTokens, budgetReservation.reservedTokens, budgetReservation.reservationId);
		if (autonomousExecution && !workerChild) finishAutonomousAction(outcome === "completed" ? true : outcome === "cancelled" ? "cancelled" : false);
		onUsage?.(usage);
		unregisterRevocation();
		unsubscribe?.();
		if (uiSessionId) clearPiUiRequests(uiSessionId);
		session?.dispose();
		try { await disposeExtensions?.(); }
		finally { closeExecutionMandate(mandateId, outcome); }
	}
}

/** Compact the persisted Aether journal through Pi's official session API. */
export async function compactPiHistory(options: PiSessionOptions & { customInstructions?: string }) {
	const { session, disposeExtensions } = await createPiSession(options);
	try {
		const branch = session.sessionManager.getBranch();
		const userTurns = branch.filter((entry) => entry.type === "message" && entry.message.role === "user").length;
		if (userTurns <= 4) return { status: "nothing_to_compact" as const, userTurns };
		const result = await session.compact(options.customInstructions);
		const split = branch.findIndex((entry) => entry.id === result.firstKeptEntryId);
		if (split < 0) throw new Error("Pi compaction returned an unknown retained-history boundary");
		const droppedUserTurns = branch.slice(0, split)
			.filter((entry) => entry.type === "message" && entry.message.role === "user").length;
		if (droppedUserTurns <= 0) throw new Error("Pi compaction did not shorten the conversation history");
		return {
			status: "compacted" as const,
			summary: result.summary,
			summaryChars: [...result.summary].length,
			droppedUserTurns,
			userTurns,
			tokensBefore: result.tokensBefore,
		};
	} finally {
		session.dispose();
		await disposeExtensions();
	}
}

/** Return the installed Pi extension commands and prompt templates for UI discovery. */
export async function listPiCommands(cwd: string): Promise<Array<{ name: string; description: string }>> {
	const { session, disposeExtensions } = await createPiSession({ cwd });
	try {
		const commands = [
			...session.extensionRunner.getRegisteredCommands().map((command) => ({ name: command.invocationName, description: command.description ?? "Pi extension command" })),
			...await listCachedPiExtensionCommands(join(dataDir, "agent")),
			...session.promptTemplates.map((template) => ({ name: template.name, description: template.description ?? "Pi prompt template" })),
		];
		return [...new Map(commands.filter((command) => command.name.trim()).map((command) => [command.name, command])).values()]
			.sort((left, right) => left.name.localeCompare(right.name));
	} finally { session.dispose(); await disposeExtensions(); }
}

function isAssistantMessage(message: AgentMessage): message is Extract<AgentMessage, { role: "assistant" }> {
	return message.role === "assistant";
}

function getAssistantText(message: Extract<AgentMessage, { role: "assistant" }>): string {
	return message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
}
