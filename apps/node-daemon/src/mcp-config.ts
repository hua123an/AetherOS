import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";
import { McpServerConfigSchema, type McpServerConfig } from "./contracts.js";

export const mcpConfigPath = join(dataDir, "agent", "mcp_servers.json");
export type ConfiguredMcpServer = { config: McpServerConfig; digest: string };
export type McpServerState = {
	name: string;
	status: "configured" | "disabled" | "starting" | "connected" | "disconnected" | "approval_required" | "error";
	toolCount: number;
	error?: string;
	toolNames: string[];
};
type CachedState = { connectionId: string; state: McpServerState };
const states = new Map<string, Map<string, CachedState>>();

function configDigest(config: McpServerConfig): string {
	return createHash("sha256").update(JSON.stringify({
		...config,
		env: Object.fromEntries(Object.entries(config.env).sort(([left], [right]) => left.localeCompare(right))),
		headers: Object.fromEntries(Object.entries(config.headers).sort(([left], [right]) => left.localeCompare(right))),
	})).digest("hex");
}

/** Read owner-authored MCP configuration without starting processes or making connections. */
export function parseMcpConfiguration(content: string): { servers: ConfiguredMcpServer[]; diagnostics: string[] } {
	let raw: unknown;
	try { raw = JSON.parse(content); }
	catch { return { servers: [], diagnostics: ["MCP configuration contains invalid JSON."] }; }
	let entries: unknown[];
	if (Array.isArray(raw)) entries = raw;
	else if (raw && typeof raw === "object" && "mcpServers" in raw && raw.mcpServers && typeof raw.mcpServers === "object" && !Array.isArray(raw.mcpServers)) {
		entries = Object.entries(raw.mcpServers).map(([name, value]) => ({ ...(value && typeof value === "object" ? value : {}), name }));
	} else return { servers: [], diagnostics: ["MCP configuration must contain an array or a mcpServers object."] };
	const servers: ConfiguredMcpServer[] = [];
	const diagnostics: string[] = [];
	const names = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const input = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
		const parsed = McpServerConfigSchema.safeParse({ ...input, transport: input.transport ?? input.type });
		if (!parsed.success) { diagnostics.push(`Invalid MCP server entry ${index + 1}. Check its name, transport, arguments, and credentials fields.`); continue; }
		const config = parsed.data;
		if (names.has(config.name)) { diagnostics.push(`Duplicate MCP server name '${config.name}'.`); continue; }
		names.add(config.name);
		config.transport ??= config.command ? "stdio" : "http";
		servers.push({ config, digest: configDigest(config) });
	}
	return { servers, diagnostics };
}

export async function readMcpConfigurationText(): Promise<{ content: string }> {
	try { return { content: await readFile(mcpConfigPath, "utf8") }; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "[]\n" };
		throw new Error("Unable to read agent/mcp_servers.json");
	}
}

export async function readMcpConfiguration(): Promise<{ servers: ConfiguredMcpServer[]; diagnostics: string[] }> {
	try { return parseMcpConfiguration((await readMcpConfigurationText()).content); }
	catch { return { servers: [], diagnostics: ["Unable to read agent/mcp_servers.json"] }; }
}

export async function saveMcpConfigurationText(content: string): Promise<void> {
	assertNodeWritesEnabled();
	const parsed = parseMcpConfiguration(content);
	if (parsed.diagnostics.length) throw new Error(parsed.diagnostics.join("\n"));
	await mkdir(dirname(mcpConfigPath), { recursive: true, mode: 0o700 });
	const temporary = `${mcpConfigPath}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, mcpConfigPath);
	} finally { await rm(temporary, { force: true }); }
}

export function setMcpServerState(scope: string, digest: string, connectionId: string, state: McpServerState): void {
	let scoped = states.get(scope);
	if (!scoped) {
		if (states.size >= 200) states.delete(states.keys().next().value!);
		scoped = new Map();
		states.set(scope, scoped);
	}
	scoped.set(digest, { connectionId, state });
}

export function finishMcpServerState(scope: string, digest: string, connectionId: string): void {
	const current = states.get(scope)?.get(digest);
	if (current?.connectionId !== connectionId || current.state.status !== "connected") return;
	current.state = { ...current.state, status: "disconnected" };
}

export async function describeMcpServers(scope?: string): Promise<{ configured: boolean; loaded: boolean; servers: McpServerState[]; diagnostics: string[] }> {
	const configuration = await readMcpConfiguration();
	const servers = configuration.servers.map(({ config, digest }) => {
		let cached = scope ? states.get(scope)?.get(digest) : undefined;
		if (!scope) {
			const candidates = [...states.values()].flatMap((items) => items.has(digest) ? [items.get(digest)!] : []);
			cached = candidates.find((item) => item.state.status === "connected") ?? candidates.at(-1);
		}
		return cached?.state ?? { name: config.name, status: config.enabled && !config.disabled ? "configured" as const : "disabled" as const, toolCount: 0, toolNames: [] };
	});
	return { configured: configuration.servers.length > 0 || configuration.diagnostics.length > 0, loaded: servers.some((server) => server.status === "connected"), servers, diagnostics: configuration.diagnostics };
}

export function describeMcpError(config: McpServerConfig, error: unknown): string {
	let message = error instanceof Error ? error.message : String(error);
	const secrets = [...Object.values(config.headers), ...Object.entries(config.env).filter(([key]) => /token|secret|password|key|auth/i.test(key)).map(([, value]) => value)];
	if (config.url) secrets.push(config.url);
	for (const value of secrets) if (value) message = message.replaceAll(value, "<redacted>");
	return message.slice(0, 1000);
}
