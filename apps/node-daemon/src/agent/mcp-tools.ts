import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { ListRootsRequestSchema, type Tool, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { assertActionAuthorizationExecutable, authorizeAction, digestActionArguments, grantMandateCapability, registerMandateRevocationHandler, updateActionAuthorization } from "../authorization-ops.js";
import { describeMcpError, finishMcpServerState, readMcpConfiguration, setMcpServerState, type ConfiguredMcpServer, type McpServerState } from "../mcp-config.js";
import { requestCapabilityApproval, type JevApprovalHandler } from "./capability-gateway.js";
import { quote } from "shell-quote";
import { hasOnlyProjectFileTargets, systemCommandRisk, systemToolArgumentsRisk } from "../jev-system-risk.js";

function toolName(server: ConfiguredMcpServer, tool: Tool): string {
	const digest = createHash("sha256").update(`${server.digest}\0${tool.name}`).digest("hex").slice(0, 12);
	return `mcp_${digest}_${server.config.name}_${tool.name}`.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64);
}

function toolContent(result: CallToolResult) {
	return result.content.map((block) => {
		if (block.type === "text") return { type: "text" as const, text: block.text };
		if (block.type === "image") return { type: "image" as const, data: block.data, mimeType: block.mimeType };
		if (block.type === "resource" && "text" in block.resource) return { type: "text" as const, text: `${block.resource.uri}\n${block.resource.text}` };
		return { type: "text" as const, text: JSON.stringify(block) };
	});
}

/** MCP supplies capabilities to the official Pi tool registry through an authorized SDK client. */
export async function loadMcpTools(input: {
	cwd: string; mandateId: string; scope?: string; signal?: AbortSignal; requestApproval?: JevApprovalHandler;
	onServerState?: (state: { scope: string; digest: string; connectionId: string; state: McpServerState }) => void;
}): Promise<{ tools: ToolDefinition[]; dispose(): Promise<void> }> {
	const configuration = await readMcpConfiguration();
	const servers = configuration.servers.filter(({ config }) => config.enabled && !config.disabled);
	const tools: ToolDefinition[] = [];
	if (!servers.length) return { tools, dispose: async () => {} };
	const cwd = await realpath(input.cwd);
	const scope = input.scope ?? input.mandateId;
	const controller = new AbortController();
	const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
	const clients: Array<{ client: Client; server: ConfiguredMcpServer; connectionId: string }> = [];
	const statesByConnection = new Map<string, { server: ConfiguredMcpServer; connectionId: string; state: McpServerState }>();
	let closing: Promise<void> | undefined;
	const unregister = registerMandateRevocationHandler(input.mandateId, () => controller.abort(new Error("MCP capability revoked")));
	const dispose = (): Promise<void> => {
		closing ??= (async () => {
			unregister();
			signal.removeEventListener("abort", abort);
			await Promise.all(clients.map(async ({ client, server, connectionId }) => {
				try { await client.close(); }
				catch (error) { setMcpServerState(scope, server.digest, connectionId, { name: server.config.name, status: "error", toolCount: 0, toolNames: [], error: describeMcpError(server.config, error) }); }
				finally { finishState(server, connectionId); }
			}));
		})();
		return closing;
	};
	const abort = () => { void dispose().catch(() => undefined); };
	signal.addEventListener("abort", abort, { once: true });
	const setState = (server: ConfiguredMcpServer, connectionId: string, status: McpServerState["status"], toolNames: string[] = [], error?: string): void => {
		const state: McpServerState = { name: server.config.name, status, toolCount: toolNames.length, toolNames, ...(error ? { error } : {}) };
		statesByConnection.set(connectionId, { server, connectionId, state });
		setMcpServerState(scope, server.digest, connectionId, state);
		input.onServerState?.({ scope, digest: server.digest, connectionId, state });
	};
	const finishState = (server: ConfiguredMcpServer, connectionId: string): void => {
		const active = statesByConnection.get(connectionId);
		finishMcpServerState(scope, server.digest, connectionId);
		if (active?.state.status === "connected") setState(server, connectionId, "disconnected", active.state.toolNames);
	};
	const authorize = async (server: ConfiguredMcpServer, operation: string, args: Record<string, unknown>, requestSignal: AbortSignal, riskScore = 0.6, systemRisk?: string): Promise<string | undefined> => {
		requestSignal.throwIfAborted();
		const authorization = authorizeAction({ mandateId: input.mandateId, capability: "mcp.invoke", action: `mcp:${server.digest}:${operation}`, resource: cwd, argumentsDigest: digestActionArguments(JSON.stringify(args)) });
		if (!authorization.allowed) throw new Error(`MCP operation denied: ${authorization.reason}`);
		try {
			updateActionAuthorization(authorization.authorizationId, "authorized", "MCP configuration and scoped grant accepted");
			const approved = input.requestApproval ? await requestCapabilityApproval(input.requestApproval, {
				authorizationId: authorization.authorizationId,
				toolName: operation === "connect" ? `Connect MCP: ${server.config.name}` : `MCP ${server.config.name}: ${operation.slice("call:".length)}`,
				prompt: operation === "connect"
					? `Connect the configured MCP server '${server.config.name}' using ${server.config.transport}${server.config.command ? ` (${describeMcpError(server.config, server.config.command + " " + server.config.args.join(" "))})` : ""} and discover its tools.`
					: `Run MCP tool '${operation.slice("call:".length)}' on '${server.config.name}'.`,
				reasons: [systemRisk ?? (operation === "connect" ? "MCP connection initializes an external server or configured local process." : "MCP tool execution can access external services and change their state.")],
				riskScore, allowRemember: systemRisk ? false : undefined, arguments: operation === "connect" ? { server: server.config.name, transport: server.config.transport } : args,
			}, requestSignal) : false;
			requestSignal.throwIfAborted();
			updateActionAuthorization(authorization.authorizationId, approved ? "approved" : "denied", approved ? "User approved MCP operation" : "MCP approval declined or unavailable");
			if (!approved) return undefined;
			assertActionAuthorizationExecutable(authorization.authorizationId);
			return authorization.authorizationId;
		} catch (error) {
			updateActionAuthorization(authorization.authorizationId, "failed", describeMcpError(server.config, error));
			throw error;
		}
	};
	try {
		signal.throwIfAborted();
		await grantMandateCapability({ mandateId: input.mandateId, capability: "mcp.invoke", scopePath: cwd, constraints: { approvalRequired: true, serverDigests: servers.map((server) => server.digest) } });
		for (const server of servers) {
			const connectionId = randomUUID();
			let authorizationId: string | undefined;
			let client: Client | undefined;
			try {
				setState(server, connectionId, "approval_required");
				const systemRisk = server.config.command ? systemCommandRisk(quote([server.config.command, ...server.config.args]), cwd) : undefined;
				authorizationId = await authorize(server, "connect", {}, signal, systemRisk ? 0.95 : 0.6, systemRisk);
				if (!authorizationId) { setState(server, connectionId, "approval_required"); continue; }
				setState(server, connectionId, "starting");
				client = new Client({ name: "AetherOS", version: "1.2.0" }, { capabilities: { roots: {} } });
				client.setRequestHandler(ListRootsRequestSchema, async () => {
					signal.throwIfAborted();
					return { roots: [{ uri: pathToFileURL(cwd).href, name: "Active workspace" }] };
				});
				const config = server.config;
				const transport = config.transport === "stdio"
					? new StdioClientTransport({ command: config.command!, args: config.args, env: config.env, cwd, stderr: "pipe" })
					: config.transport === "sse"
						? new SSEClientTransport(new URL(config.url!), { requestInit: { headers: config.headers } })
						: new StreamableHTTPClientTransport(new URL(config.url!), { requestInit: { headers: config.headers } });
				if (transport instanceof StdioClientTransport) transport.stderr?.on("data", () => {});
				clients.push({ client, server, connectionId });
				await client.connect(transport, { signal, timeout: config.timeoutMs });
				const discovered: Tool[] = [];
				const cursors = new Set<string>();
				let cursor: string | undefined;
				while (client.getServerCapabilities()?.tools) {
					assertActionAuthorizationExecutable(authorizationId);
					const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: config.timeoutMs });
					discovered.push(...page.tools);
					cursor = page.nextCursor;
					if (cursor && cursors.has(cursor)) throw new Error("MCP tools/list repeated a pagination cursor");
					if (cursor) cursors.add(cursor);
					if (!cursor) break;
				}
				signal.throwIfAborted();
				assertActionAuthorizationExecutable(authorizationId);
				updateActionAuthorization(authorizationId, "succeeded", `Discovered ${discovered.length} MCP tools`);
				const names = discovered.map((tool) => toolName(server, tool));
				setState(server, connectionId, "connected", names);
				client.onclose = () => finishState(server, connectionId);
				client.onerror = (error) => setState(server, connectionId, "error", names, describeMcpError(config, error));
				const connectedClient = client;
				for (const tool of discovered) tools.push({
					name: toolName(server, tool), label: `${config.name}: ${tool.title ?? tool.name}`, description: tool.description ?? `Call ${tool.name} on MCP server ${config.name}`,
					parameters: Type.Unsafe(tool.inputSchema),
					execute: async (_callId, args, callSignal) => {
						const requestSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
						let actionId: string | undefined;
						try {
							const mutatesFiles = tool.annotations?.readOnlyHint !== true && (tool.annotations?.destructiveHint === true || /write|edit|delete|remove|replace|move|copy|execute|run/.test(tool.name));
							const systemRisk = systemToolArgumentsRisk(args, cwd, mutatesFiles);
							const projectFilesOnly = mutatesFiles && hasOnlyProjectFileTargets(args, cwd);
							const risk = systemRisk ? 0.95 : tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true ? 0.2 : tool.annotations?.destructiveHint === true && !projectFilesOnly ? 0.9 : 0.6;
							actionId = await authorize(server, `call:${tool.name}`, args as Record<string, unknown>, requestSignal, risk, systemRisk);
							if (!actionId) return { content: [{ type: "text", text: "MCP tool approval declined or unavailable" }], details: undefined, isError: true };
							const result = await connectedClient.callTool({ name: tool.name, arguments: args as Record<string, unknown> }, undefined, { signal: requestSignal, timeout: config.timeoutMs });
							requestSignal.throwIfAborted();
							assertActionAuthorizationExecutable(actionId);
							updateActionAuthorization(actionId, result.isError ? "failed" : "succeeded", result.isError ? "MCP server returned a tool error" : "MCP tool completed");
							return { content: toolContent(result as CallToolResult), details: { server: config.name, tool: tool.name, structuredContent: result.structuredContent }, ...(result.isError ? { isError: true } : {}) };
						} catch (error) {
							const message = describeMcpError(config, error);
							if (actionId) updateActionAuthorization(actionId, "failed", message);
							return { content: [{ type: "text", text: message }], details: undefined, isError: true };
						}
					},
				});
			} catch (error) {
				const message = describeMcpError(server.config, error);
				if (authorizationId) updateActionAuthorization(authorizationId, "failed", message);
				setState(server, connectionId, "error", [], message);
				await client?.close().catch(() => undefined);
				signal.throwIfAborted();
			}
		}
		return { tools, dispose };
	} catch (error) {
		for (const server of servers) setState(server, randomUUID(), "error", [], describeMcpError(server.config, error));
		await dispose();
		signal.throwIfAborted();
		return { tools: [], dispose };
	}
}
