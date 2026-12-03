import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AssistantMessage, Context, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { dataDir } from "../paths.js";
import { BackgroundModelCallDeferredError, shouldDeferBackgroundModelCall } from "./foreground-turn.js";
import { loadAetherPiModelConfig, type AetherPiModelConfig, type AetherPiProvider } from "./model-config.js";

/**
 * Register AetherOS's configured providers into a Pi SDK `ModelRuntime`, preserving
 * all Pi v1.0–v1.6.1 model & provider fields (`compat`, `thinkingLevelMap`,
 * `samplingParamsByThinkingLevel`, `promptCache`, `inputLimits`, `headers`, `authHeader`,
 * per-model `api`/`baseUrl`, and real `cost`).
 */
export function registerAetherProviders(modelRuntime: ModelRuntime, providers: readonly AetherPiProvider[]): void {
	for (const provider of providers) {
		modelRuntime.registerProvider(provider.providerId, {
			name: provider.name,
			baseUrl: provider.baseUrl,
			...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
			api: provider.api,
			...(provider.headers ? { headers: provider.headers } : {}),
			...(provider.authHeader !== undefined ? { authHeader: provider.authHeader } : {}),
			models: provider.models.map((model) => ({
				type: "chat" as const,
				id: model.id,
				name: model.name,
				api: model.api,
				baseUrl: model.baseUrl,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				reasoning: model.reasoning,
				...(model.headers ? { headers: model.headers } : {}),
				...(model.compat ? { compat: model.compat } : {}),
				...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
				...(model.promptCache ? { promptCache: model.promptCache } : {}),
				...(model.inputLimits ? { inputLimits: model.inputLimits } : {}),
				...(model.samplingParams ? { samplingParams: model.samplingParams } : {}),
				...(model.samplingParamsByThinkingLevel ? { samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel } : {}),
			})),
		});
	}
}

type CachedRuntime = {
	key: string;
	runtime: ModelRuntime;
};

let cachedRuntime: CachedRuntime | undefined;

export function fingerprintAetherModelConfig(config: AetherPiModelConfig): string {
	return createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 16);
}

/** Clear the cached ModelRuntime (called when models.json or auth changes). */
export function invalidateAetherModelRuntimeCache(): void {
	cachedRuntime = undefined;
}

/**
 * Acquire a Pi SDK `ModelRuntime` populated with AetherOS's configured providers.
 * Reuses the cached instance while `(dataDir, config)` remain unchanged.
 */
export async function getAetherModelRuntime(preloadedConfig?: AetherPiModelConfig): Promise<{
	runtime: ModelRuntime;
	config: AetherPiModelConfig;
	configFingerprint: string;
}> {
	const config = preloadedConfig ?? await loadAetherPiModelConfig();
	const configFingerprint = fingerprintAetherModelConfig(config);
	const cacheKey = `${dataDir}\0${configFingerprint}`;
	if (cachedRuntime && cachedRuntime.key === cacheKey) {
		return { runtime: cachedRuntime.runtime, config, configFingerprint };
	}
	const piRuntimeDir = join(dataDir, "pi-agent");
	const runtime = await ModelRuntime.create({
		authPath: join(dataDir, "auth.json"),
		modelsPath: join(piRuntimeDir, "models.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	registerAetherProviders(runtime, config.providers);
	cachedRuntime = { key: cacheKey, runtime };
	return { runtime, config, configFingerprint };
}

/**
 * Single-shot completion through the official Pi SDK `ModelRuntime.completeSimple()` API
 * (replaces the deprecated `@earendil-works/pi-ai/compat` entrypoint).
 */
export async function completeWithAetherModel(input: {
	providerId: string;
	modelId: string;
	context: Context;
	options?: ModelsSimpleStreamOptions;
	config?: AetherPiModelConfig;
	apiKey?: string;
	/**
	 * `background` marks speculative work (insights, predictions, memory consolidation). It yields
	 * while a conversation turn is running so the two never queue against the same provider — the
	 * user is waiting on the foreground one.
	 */
	purpose?: "foreground" | "background";
}): Promise<AssistantMessage> {
	if (shouldDeferBackgroundModelCall(input.purpose)) throw new BackgroundModelCallDeferredError();
	const { runtime } = await getAetherModelRuntime(input.config);
	const model = runtime.getModel(input.providerId, input.modelId);
	if (!model) {
		throw new Error(`Pi model not found: ${input.providerId}/${input.modelId}`);
	}
	const requestOptions: ModelsSimpleStreamOptions = {
		...(input.options ?? {}),
		...(input.apiKey && !input.options?.apiKey ? { apiKey: input.apiKey } : {}),
	};
	return await runtime.completeSimple(model, input.context, requestOptions);
}
