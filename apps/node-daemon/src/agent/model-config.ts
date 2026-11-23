import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "../paths.js";

/** Aether's existing provider/model definition, normalized for Pi's runtime. */
export type AetherPiProvider = {
	providerId: string;
	name: string;
	baseUrl: string;
	/** Kept in memory only; callers must not log or persist this value. */
	apiKey?: string;
	api: "openai-completions" | "openai-responses" | "anthropic-messages";
	models: Array<{
		id: string;
		name: string;
		api: AetherPiProvider["api"];
		baseUrl: string;
		input: Array<"text" | "image">;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		maxTokens: number;
		reasoning: boolean;
	}>;
};

export type AetherPiModelConfig = {
	providers: AetherPiProvider[];
	defaultModel?: { providerId: string; modelId: string };
	defaultThinkingLevel?: string;
};

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const str = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const num = (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

/** Split the persisted `provider/model` form without breaking provider IDs or
 * model IDs that themselves contain slashes. Prefer a known exact pair. */
export function parseModelReference(value: string, providers: AetherPiProvider[]): { providerId: string; modelId: string } | undefined {
	const exact = providers.flatMap((provider) => {
		const prefix = `${provider.providerId}/`;
		if (!value.startsWith(prefix)) return [];
		const modelId = value.slice(prefix.length);
		return provider.models.some((model) => model.id === modelId) ? [{ providerId: provider.providerId, modelId }] : [];
	}).sort((left, right) => right.providerId.length - left.providerId.length);
	if (exact.length > 0) return exact[0];
	const slash = value.lastIndexOf("/");
	return slash > 0 && slash < value.length - 1
		? { providerId: value.slice(0, slash), modelId: value.slice(slash + 1) }
		: undefined;
}

async function readJson(path: string): Promise<JsonObject> {
	try { return object(JSON.parse(await readFile(path, "utf8"))); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Unable to read Aether model configuration (${path}): ${(error as Error).message}`);
	}
}

function apiForProvider(id: string): AetherPiProvider["api"] {
	if (id === "anthropic") return "anthropic-messages";
	if (id === "openai-responses" || id === "openai") return "openai-responses";
	return "openai-completions";
}

/**
 * Read Aether's legacy `$AETHER_DIR/agent/models.json` and settings files without
 * modifying them. Credentials are returned only in memory for `registerProvider`.
 */
export async function loadAetherPiModelConfig(rootDir = dataDir): Promise<AetherPiModelConfig> {
	const agentDir = join(rootDir, "agent");
	const [modelsFile, settings, appSettings] = await Promise.all([
		readJson(join(agentDir, "models.json")),
		readJson(join(agentDir, "settings.json")),
		readJson(join(agentDir, "app_settings.json")),
	]);
	const providers: AetherPiProvider[] = [];
	for (const [providerId, raw] of Object.entries(object(modelsFile.providers))) {
		const provider = object(raw);
		const baseUrl = str(provider.baseUrl) ?? "https://api.openai.com/v1";
		const api = apiForProvider(providerId);
		const models = (Array.isArray(provider.models) ? provider.models : []).flatMap((rawModel) => {
			const item = object(rawModel);
			const id = str(item.id);
			if (!id) return [];
			return [{
				id,
				name: str(item.name) ?? id,
				api,
				baseUrl,
				input: ["text", "image"] as Array<"text" | "image">,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: num(item.contextWindow, 128_000),
				maxTokens: num(item.maxTokens, 8192),
				reasoning: item.reasoning === true,
			}];
		});
		if (!models.length) continue;
		providers.push({ providerId, name: str(provider.name) ?? providerId, baseUrl, ...(str(provider.apiKey) ? { apiKey: str(provider.apiKey) } : {}), api, models });
	}
	const defaultModelRaw = str(appSettings.defaultModel) ?? str(settings.defaultModel);
	const defaultProvider = str(appSettings.defaultProvider) ?? str(settings.defaultProvider);
	let defaultModel: AetherPiModelConfig["defaultModel"];
	if (defaultModelRaw) {
		if (defaultProvider && providers.some((provider) => provider.providerId === defaultProvider && provider.models.some((model) => model.id === defaultModelRaw))) {
			defaultModel = { providerId: defaultProvider, modelId: defaultModelRaw };
		} else if (parseModelReference(defaultModelRaw, providers)) defaultModel = parseModelReference(defaultModelRaw, providers);
		else if (defaultProvider) defaultModel = { providerId: defaultProvider, modelId: defaultModelRaw };
		else {
			const matches = providers.flatMap((p) => p.models.some((m) => m.id === defaultModelRaw) ? [p.providerId] : []);
			if (matches.length === 1) defaultModel = { providerId: matches[0], modelId: defaultModelRaw };
		}
	}
	return { providers, ...(defaultModel ? { defaultModel } : {}), ...(str(appSettings.defaultThinkingLevel) ?? str(settings.defaultThinkingLevel) ? { defaultThinkingLevel: str(appSettings.defaultThinkingLevel) ?? str(settings.defaultThinkingLevel) } : {}) };
}
