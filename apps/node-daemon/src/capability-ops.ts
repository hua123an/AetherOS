import { randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";
import { SYSTEM_MEMORY_TOOL_INFO } from "./agent/system-tools.js";
import { describeMcpServers, mcpConfigPath } from "./mcp-config.js";

const execFile = promisify(execFileCallback);
const agentDir = join(dataDir, "agent");
const skillsDir = join(agentDir, "skills");
const extensionsDir = join(agentDir, "extensions");
const npmDir = join(agentDir, "npm");

type JsonObject = Record<string, unknown>;
type CapabilityPackage = { source: string; scope: "user"; filtered: boolean; installedPath?: string };
type CapabilityExtension = { path: string; commands: string[]; tools: string[]; sourceInfo: { path: string; source: string; scope: "user"; origin: "package" } };
type Skill = {
	name: string;
	description: string;
	filePath: string;
	disableModelInvocation: boolean;
	sourceInfo: { path: string; source: string; scope: "user"; origin: "top-level" };
};

const object = (value: unknown): JsonObject => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

async function readJsonObject(path: string): Promise<JsonObject> {
	try {
		return object(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Unable to read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function writeJsonObject(path: string, value: JsonObject): Promise<void> {
	assertNodeWritesEnabled();
	await mkdir(agentDir, { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporaryPath, path);
	} catch (error) {
		await rm(temporaryPath, { force: true }).catch(() => undefined);
		throw new Error(`Unable to save ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function validateSkillId(id: string): void {
	if (!id || id === "." || id === ".." || /[\/\\\0:]/.test(id) || /[\x00-\x1f\x7f]/.test(id)) {
		throw new Error("Invalid skill id: must be a single path component");
	}
}

async function assertDirectoryIsNotSymlink(path: string, label: string): Promise<void> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Refusing unsafe ${label}: ${path}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function parseSkillMetadata(content: string, fallbackName: string): { name: string; description: string } {
	const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	const frontmatter = match?.[1] ?? "";
	const name = /^name:\s*(?:"([^"]*)"|'([^']*)'|([^\r\n]+))\s*$/m.exec(frontmatter);
	const description = /^description:\s*(?:"((?:\\.|[^"])*)"|'([^']*)'|([^\r\n]+))\s*$/m.exec(frontmatter);
	const rawDescription = description?.[1] ?? description?.[2] ?? description?.[3];
	return {
		name: (name?.[1] ?? name?.[2] ?? name?.[3] ?? fallbackName).trim(),
		description: rawDescription?.replace(/\\"/g, "\"").trim() || "扩展技能",
	};
}

async function listSkills(): Promise<Skill[]> {
	await assertDirectoryIsNotSymlink(skillsDir, "skills root");
	const entries = await readdir(skillsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const skills: Skill[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const directory = join(skillsDir, entry.name);
		await assertDirectoryIsNotSymlink(directory, "skill directory");
		const filePath = join(directory, "SKILL.md");
		let content: string;
		try { content = await readFile(filePath, "utf8"); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		const metadata = parseSkillMetadata(content, entry.name);
		skills.push({
			name: entry.name,
			description: metadata.description,
			filePath,
			disableModelInvocation: false,
			sourceInfo: { path: filePath, source: entry.name, scope: "user", origin: "top-level" },
		});
	}
	return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function packageName(source: string): string {
	const spec = source.startsWith("npm:") ? source.slice(4) : source;
	if (spec.startsWith("@")) {
		const [scope, name] = spec.split("/");
		if (!scope || !name) throw new Error(`Invalid npm package source: ${source}`);
		return `${scope}/${name.split("@")[0]}`;
	}
	const name = spec.split(/[ @]/, 1)[0];
	if (!name) throw new Error(`Invalid npm package source: ${source}`);
	return name;
}

async function listPackages(): Promise<CapabilityPackage[]> {
	const settings = await readJsonObject(join(agentDir, "settings.json"));
	const sources = Array.isArray(settings.packages) ? settings.packages : [];
	return await Promise.all(sources.filter((raw): raw is string => typeof raw === "string" && Boolean(raw.trim())).map(async (raw) => {
		const source = raw.trim();
		let resolved = source;
		let installed = false;
		try {
			const name = packageName(source);
			resolved = join(npmDir, "node_modules", name);
			const info = await lstat(resolved);
			installed = info.isDirectory() && !info.isSymbolicLink();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof Error && error.message.startsWith("Invalid npm package source"))) throw error;
		}
		return { source, scope: "user" as const, filtered: false, ...(installed ? { installedPath: resolved } : {}) };
	}));
}

async function listExtensions(): Promise<CapabilityExtension[]> {
	await assertDirectoryIsNotSymlink(extensionsDir, "extensions root");
	const entries = await readdir(extensionsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	return entries.filter((entry) => entry.isFile() && /\.(?:[cm]?js|ts)$/.test(entry.name))
		.map((entry) => {
			const path = join(extensionsDir, entry.name);
			return { path, commands: [], tools: [], sourceInfo: { path, source: entry.name, scope: "user" as const, origin: "package" as const } };
		})
		.sort((a, b) => a.sourceInfo.source.localeCompare(b.sourceInfo.source));
}

/** Read real configured skills, npm packages, extensions, and MCP server metadata. */
export async function getConversationCapabilities(scope?: string): Promise<JsonObject> {
	const [skills, packages, extensions, mcp] = await Promise.all([
		listSkills(), listPackages(), listExtensions(), describeMcpServers(scope),
	]);
	const tools = [
		{ name: SYSTEM_MEMORY_TOOL_INFO.name, description: SYSTEM_MEMORY_TOOL_INFO.description, active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
		{ name: "workspace_read_file", description: "Read files inside the active workspace", active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
		{ name: "workspace_list_directory", description: "List directories inside the active workspace", active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
		{ name: "workspace_search_text", description: "Search text inside the active workspace", active: true, sourceInfo: { path: agentDir, source: "Node Pi runtime", scope: "user" as const, origin: "top-level" as const } },
	];
	for (const server of mcp.servers) for (const name of server.toolNames) tools.push({ name, description: `MCP tool from ${server.name}`, active: server.status === "connected", sourceInfo: { path: mcpConfigPath, source: `MCP ${server.name}`, scope: "user", origin: "top-level" } });
	return {
		skills,
		extensions,
		tools,
		packages,
		diagnostics: packages.filter((item) => !item.installedPath).map((item) => ({ resource: "extension" as const, type: "error" as const, message: `Package is configured but not installed: ${item.source}` })),
		mcp: {
			configured: mcp.configured,
			loaded: mcp.loaded,
			packageSources: packages.map((item) => item.source),
			extensionPaths: extensions.map((item) => item.path),
			commands: [],
			tools: mcp.servers.flatMap((server) => server.toolNames),
			servers: mcp.servers,
			diagnostics: mcp.diagnostics,
		},
	};
}

/** Install or replace one user skill using the established agent/skills/<id>/SKILL.md format. */
export async function installSkill(input: { id: string; name?: string; description?: string; content?: string }): Promise<JsonObject> {
	assertNodeWritesEnabled();
	validateSkillId(input.id);
	await assertDirectoryIsNotSymlink(skillsDir, "skills root");
	await mkdir(skillsDir, { recursive: true, mode: 0o700 });
	const targetDir = join(skillsDir, input.id);
	await assertDirectoryIsNotSymlink(targetDir, "skill directory");
	await mkdir(targetDir, { recursive: true, mode: 0o700 });
	const content = input.content ?? "";
	const formatted = content.trimStart().startsWith("---")
		? content
		: `---\nname: ${input.id}\ndescription: "${(input.description ?? "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\r?\n/g, " ")}"\n---\n\n${content || `# ${input.name || input.id}\n\n${input.description || ""}`}\n`;
	await writeFile(join(targetDir, "SKILL.md"), formatted, { encoding: "utf8", mode: 0o600 });
	return await getConversationCapabilities();
}

/** Remove a user skill; return an error when no skill existed. */
export async function removeSkill(id: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	validateSkillId(id);
	await assertDirectoryIsNotSymlink(skillsDir, "skills root");
	const targetDir = join(skillsDir, id);
	await assertDirectoryIsNotSymlink(targetDir, "skill directory");
	try {
		await lstat(targetDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Skill not found: ${id}`);
		throw error;
	}
	await rm(targetDir, { recursive: true });
	return await getConversationCapabilities();
}

async function runNpm(args: string[]): Promise<void> {
	await mkdir(npmDir, { recursive: true, mode: 0o700 });
	try {
		await execFile("npm", args, { cwd: npmDir, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024 });
	} catch (error) {
		const detail = error && typeof error === "object" && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "").trim() : "";
		throw new Error(`npm ${args[0]} failed${detail ? `: ${detail.slice(-2000)}` : `: ${error instanceof Error ? error.message : String(error)}`}`);
	}
}

/** Install an npm capability package and persist it only after npm succeeds. */
export async function installConversationPackage(source: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const normalized = source.trim();
	if (!normalized || normalized.length > 512 || /[\x00-\x1f\x7f]/.test(normalized)) throw new Error("Invalid package source");
	const name = packageName(normalized);
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const packages = Array.isArray(settings.packages) ? settings.packages.filter((item): item is string => typeof item === "string") : [];
	if (packages.includes(normalized)) throw new Error(`Package is already configured: ${normalized}`);
	await runNpm(["install", normalized.startsWith("npm:") ? normalized.slice(4) : normalized, "--legacy-peer-deps", "--no-audit", "--no-fund"]);
	const installedPath = join(npmDir, "node_modules", name);
	try {
		const info = await lstat(installedPath);
		if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("installed package path is unsafe");
	} catch (error) {
		throw new Error(`npm completed but package could not be verified at ${installedPath}: ${error instanceof Error ? error.message : String(error)}`);
	}
	settings.packages = [...packages, normalized];
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities();
}

/** Uninstall an npm capability package and remove its configured source. */
export async function removeConversationPackage(source: string): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const normalized = source.trim();
	if (!normalized) throw new Error("Missing package source");
	const name = packageName(normalized);
	const settingsPath = join(agentDir, "settings.json");
	const settings = await readJsonObject(settingsPath);
	const packages = Array.isArray(settings.packages) ? settings.packages.filter((item): item is string => typeof item === "string") : [];
	const next = packages.filter((item) => item !== normalized && packageName(item) !== name);
	if (next.length === packages.length) throw new Error(`Package is not configured: ${normalized}`);
	await runNpm(["uninstall", name, "--no-audit", "--no-fund"]);
	settings.packages = next;
	await writeJsonObject(settingsPath, settings);
	return await getConversationCapabilities();
}
