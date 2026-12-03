import { getAppSettings, getProviderModelConfig } from "./conversation-config.js";

type JsonObject = Record<string, unknown>;

export type MediaCapabilities = {
	configured: boolean;
	imageModel: string;
	videoModel: string;
	reason?: string;
};

export type GeneratedImage = {
	url?: string;
	data?: string;
	mimeType?: string;
	revisedPrompt?: string;
};

export type ImageGenerationResult = {
	model: string;
	created?: number;
	images: GeneratedImage[];
};

export type VideoStatus = "queued" | "in_progress" | "completed" | "failed";

export type VideoGenerationResult = {
	model: string;
	taskId?: string;
	videoId: string;
	status: VideoStatus;
	progress: number;
	createdAt?: number;
	completedAt?: number;
	seconds?: string;
	size?: string;
	url?: string;
	sizeMapping?: unknown;
	error?: unknown;
};

type ResolvedMediaProvider = {
	id: string;
	baseUrl: string;
	apiKey: string;
	authHeader: boolean;
	headers: Record<string, string>;
	imageModel: string;
	videoModel: string;
	isGeminiNative: boolean;
};

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const obj = (value: unknown): JsonObject => (value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {});
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

const IMAGE_MODEL_PATTERN = /(?:^|[-_/])(dall-e|gpt-image|imagen|flux|sdxl|stable-diffusion|cogview|kolors|seedream|wanx|ideogram|recraft|midjourney)(?:[-_/0-9.]|$)|image-gen|image-preview/i;
const VIDEO_MODEL_PATTERN = /(?:^|[-_/])(sora|veo|kling|runway|luma|minimax-video|hailuo|wan|cogvideo|seedance|vidu|pika)(?:[-_/0-9.]|$)|video-gen/i;

function defaultBaseUrlForProvider(providerId: string): string {
	const id = providerId.toLowerCase();
	if (id === "openai" || id === "openai-responses") return "https://api.openai.com/v1";
	if (id === "gemini" || id === "google") return "https://generativelanguage.googleapis.com/v1beta/openai";
	return "";
}

function isOpenAiProvider(providerId: string, baseUrl: string): boolean {
	return providerId.toLowerCase() === "openai" || providerId.toLowerCase() === "openai-responses" || /api\.openai\.com/i.test(baseUrl);
}

function isGeminiProvider(providerId: string, baseUrl: string): boolean {
	return providerId.toLowerCase() === "gemini" || providerId.toLowerCase() === "google" || /generativelanguage\.googleapis\.com/i.test(baseUrl);
}

function isGeminiNativeEndpoint(baseUrl: string): boolean {
	return /generativelanguage\.googleapis\.com/i.test(baseUrl) && !/\/openai\/?$/i.test(baseUrl);
}

function detectModelsFromProvider(providerId: string, config: JsonObject, baseUrl: string): { imageModel: string; videoModel: string } {
	const models = Array.isArray(config.models) ? config.models.map(obj) : [];
	let imageModel = "";
	let videoModel = "";

	for (const model of models) {
		const id = text(model.id);
		if (!id) continue;
		const modality = text(model.modality || model.type).toLowerCase();
		if (!imageModel && (modality === "image" || IMAGE_MODEL_PATTERN.test(id))) imageModel = id;
		if (!videoModel && (modality === "video" || VIDEO_MODEL_PATTERN.test(id))) videoModel = id;
	}

	if (!imageModel && !videoModel) {
		if (isOpenAiProvider(providerId, baseUrl)) {
			imageModel = "gpt-image-1";
			videoModel = "sora-2";
		} else if (isGeminiProvider(providerId, baseUrl)) {
			imageModel = "imagen-3.0-generate-002";
		}
	}

	return { imageModel, videoModel };
}

async function resolveMediaProviders(): Promise<ResolvedMediaProvider[]> {
	const [providers, settings] = await Promise.all([getProviderModelConfig(), getAppSettings()]);
	const preferredProvider = text(settings.mediaProvider) || text(settings.defaultProvider);
	const explicitImageModel = text(settings.imageModel);
	const explicitVideoModel = text(settings.videoModel);

	const candidates: Array<ResolvedMediaProvider & { priority: number }> = [];

	for (const [id, raw] of Object.entries(providers)) {
		const baseUrl = (text(raw.baseUrl) || defaultBaseUrlForProvider(id)).replace(/\/+$/, "");
		const apiKey = text(raw.apiKey);
		const authHeader = raw.authHeader !== false;
		if (!baseUrl || (!apiKey && authHeader)) continue;

		const detected = detectModelsFromProvider(id, raw, baseUrl);
		const isPreferred = preferredProvider !== "" && (id === preferredProvider || text(raw.name) === preferredProvider);
		const imageModel = (isPreferred && explicitImageModel) || detected.imageModel || (isPreferred && explicitImageModel ? explicitImageModel : "");
		const videoModel = (isPreferred && explicitVideoModel) || detected.videoModel || (isPreferred && explicitVideoModel ? explicitVideoModel : "");

		if (!imageModel && !videoModel) continue;

		const headers: Record<string, string> = {};
		for (const [key, value] of Object.entries(obj(raw.headers))) {
			if (typeof value === "string" && value.trim()) headers[key] = value.trim();
		}

		let priority = 0;
		if (isPreferred) priority += 100;
		if (detected.imageModel || detected.videoModel) priority += 20;
		if (isOpenAiProvider(id, baseUrl)) priority += 10;

		candidates.push({
			id,
			baseUrl,
			apiKey,
			authHeader,
			headers,
			imageModel,
			videoModel,
			isGeminiNative: isGeminiNativeEndpoint(baseUrl),
			priority,
		});
	}

	return candidates.sort((a, b) => b.priority - a.priority);
}

async function requireMediaProvider(kind: "image" | "video"): Promise<ResolvedMediaProvider> {
	const candidates = await resolveMediaProviders();
	const match = candidates.find((candidate) => (kind === "image" ? Boolean(candidate.imageModel) : Boolean(candidate.videoModel)));
	if (!match) {
		const label = kind === "image" ? "Image generation" : "Video generation";
		throw new Error(`${label} is not configured: no media-capable provider with an API key was found. Configure an OpenAI, Gemini, or compatible ${kind} model in Settings.`);
	}
	return match;
}

function buildHeaders(provider: ResolvedMediaProvider): Record<string, string> {
	const headers: Record<string, string> = {
		Accept: "application/json",
		"Content-Type": "application/json",
		...provider.headers,
	};
	if (provider.apiKey && provider.authHeader) {
		if (provider.isGeminiNative) {
			if (!Object.keys(headers).some((k) => k.toLowerCase() === "x-goog-api-key")) {
				headers["x-goog-api-key"] = provider.apiKey;
			}
		} else if (!Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
			headers.Authorization = `Bearer ${provider.apiKey}`;
		}
	}
	return headers;
}

async function fetchMediaJson(url: string, init: RequestInit, timeoutMs: number): Promise<JsonObject> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, { ...init, signal: controller.signal });
		const payload = obj(await response.json().catch(() => ({})));
		if (!response.ok) {
			const errorObj = obj(payload.error);
			const message = text(errorObj.message) || text(payload.message) || response.statusText || `HTTP ${response.status}`;
			throw new Error(`Media provider error (HTTP ${response.status}): ${message}`);
		}
		return payload;
	} finally {
		clearTimeout(timer);
	}
}

function mapImageSize(ratio: string, size: string): string {
	const is4k = size === "3K" || size === "4K";
	switch (ratio) {
		case "16:9":
		case "3:2":
		case "21:9":
		case "4:3":
			return is4k ? "1792x1024" : "1536x1024";
		case "9:16":
		case "2:3":
		case "3:4":
			return is4k ? "1024x1792" : "1024x1536";
		default:
			return "1024x1024";
	}
}

function normalizeVideoStatus(raw: unknown): VideoStatus {
	const value = text(raw).toLowerCase();
	if (value === "completed" || value === "succeeded" || value === "done") return "completed";
	if (value === "failed" || value === "error" || value === "cancelled") return "failed";
	if (value === "in_progress" || value === "processing" || value === "running") return "in_progress";
	return "queued";
}

function parseVideoResult(payload: JsonObject, fallbackModel: string): VideoGenerationResult {
	const videoId = text(payload.id) || text(payload.videoId) || text(payload.task_id) || text(payload.taskId);
	if (!videoId) throw new Error("Media provider returned a video response without an ID");
	const taskId = text(payload.taskId) || text(payload.task_id);
	const status = normalizeVideoStatus(payload.status);
	const progress = num(payload.progress) ?? (status === "completed" ? 100 : 0);
	const createdAt = num(payload.createdAt) ?? num(payload.created_at);
	const completedAt = num(payload.completedAt) ?? num(payload.completed_at);
	const url = text(payload.url) || text(payload.video_url);
	const size = text(payload.size);
	const seconds = payload.seconds !== undefined && payload.seconds !== null ? String(payload.seconds) : undefined;

	return {
		model: text(payload.model) || fallbackModel,
		...(taskId ? { taskId } : {}),
		videoId,
		status,
		progress,
		...(createdAt !== undefined ? { createdAt } : {}),
		...(completedAt !== undefined ? { completedAt } : {}),
		...(seconds ? { seconds } : {}),
		...(size ? { size } : {}),
		...(url ? { url } : {}),
		...(payload.sizeMapping !== undefined ? { sizeMapping: payload.sizeMapping } : {}),
		...(payload.error !== undefined ? { error: payload.error } : {}),
	};
}

/** Inspect configured providers and models to report whether image/video generation is available. */
export async function getMediaCapabilities(): Promise<MediaCapabilities> {
	const candidates = await resolveMediaProviders();
	const imageModel = candidates.find((c) => c.imageModel)?.imageModel ?? "";
	const videoModel = candidates.find((c) => c.videoModel)?.videoModel ?? "";

	if (!imageModel && !videoModel) {
		return {
			configured: false,
			imageModel: "",
			videoModel: "",
			reason: "No media-capable provider with an API key is configured. Add an OpenAI, Gemini, or compatible media provider/model in Settings.",
		};
	}

	return {
		configured: true,
		imageModel,
		videoModel,
	};
}

/** Generate one or more images using the configured image-capable provider. */
export async function generateImage(input: JsonObject): Promise<ImageGenerationResult> {
	const prompt = text(input.prompt);
	if (!prompt) throw new Error("generate_image requires a non-empty prompt");

	const provider = await requireMediaProvider("image");
	const model = provider.imageModel;
	const size = text(input.size) || "1K";
	const ratio = text(input.ratio) || "1:1";
	const returnBase64 = input.returnBase64 === true;

	if (provider.isGeminiNative) {
		const url = `${provider.baseUrl}/models/${encodeURIComponent(model)}:predict`;
		const payload = await fetchMediaJson(
			url,
			{
				method: "POST",
				headers: buildHeaders(provider),
				body: JSON.stringify({
					instances: [{ prompt }],
					parameters: { sampleCount: 1, aspectRatio: ratio },
				}),
			},
			60_000,
		);
		const predictions = Array.isArray(payload.predictions) ? payload.predictions.map(obj) : [];
		const images: GeneratedImage[] = predictions.flatMap((item) => {
			const b64 = text(item.bytesBase64Encoded);
			if (!b64) return [];
			return [{ data: b64, mimeType: text(item.mimeType) || "image/png" }];
		});
		return { model, created: Math.floor(Date.now() / 1000), images };
	}

	const body: JsonObject = {
		model,
		prompt,
		size: mapImageSize(ratio, size),
	};
	if (returnBase64 && /^dall-e/i.test(model)) {
		body.response_format = "b64_json";
	}
	if (Array.isArray(input.images) && input.images.length > 0) {
		body.images = input.images.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	}

	const payload = await fetchMediaJson(
		`${provider.baseUrl}/images/generations`,
		{
			method: "POST",
			headers: buildHeaders(provider),
			body: JSON.stringify(body),
		},
		60_000,
	);

	const data = Array.isArray(payload.data) ? payload.data.map(obj) : [];
	const images: GeneratedImage[] = data.flatMap((item) => {
		const url = text(item.url);
		const b64 = text(item.b64_json) || text(item.data);
		const revisedPrompt = text(item.revised_prompt) || text(item.revisedPrompt);
		if (!url && !b64) return [];
		return [{
			...(url ? { url } : {}),
			...(b64 ? { data: b64, mimeType: text(item.mimeType) || "image/png" } : {}),
			...(revisedPrompt ? { revisedPrompt } : {}),
		}];
	});

	return {
		model: text(payload.model) || model,
		...(num(payload.created) !== undefined ? { created: num(payload.created) } : {}),
		images,
	};
}

/** Submit a video generation job to the configured video-capable provider. */
export async function createVideo(input: JsonObject): Promise<VideoGenerationResult> {
	const prompt = text(input.prompt);
	if (!prompt) throw new Error("create_video requires a non-empty prompt");

	const provider = await requireMediaProvider("video");
	const model = provider.videoModel;
	const width = num(input.width) ?? 1280;
	const height = num(input.height) ?? 720;
	const numFrames = num(input.numFrames) ?? 120;
	const frameRate = num(input.frameRate) ?? 24;
	const seconds = String(Math.max(1, Math.round(numFrames / frameRate)));

	const body: JsonObject = {
		model,
		prompt,
		size: `${Math.round(width)}x${Math.round(height)}`,
		seconds,
	};
	if (text(input.image)) body.image = text(input.image);
	if (text(input.negativePrompt)) body.negative_prompt = text(input.negativePrompt);
	if (num(input.seed) !== undefined) body.seed = num(input.seed);

	const payload = await fetchMediaJson(
		`${provider.baseUrl}/videos`,
		{
			method: "POST",
			headers: buildHeaders(provider),
			body: JSON.stringify(body),
		},
		30_000,
	);

	return parseVideoResult(payload, model);
}

/** Poll the status/result of an existing video generation job. */
export async function getVideo(input: JsonObject): Promise<VideoGenerationResult> {
	const videoId = text(input.videoId);
	if (!videoId) throw new Error("get_video requires a non-empty videoId");

	const provider = await requireMediaProvider("video");
	const payload = await fetchMediaJson(
		`${provider.baseUrl}/videos/${encodeURIComponent(videoId)}`,
		{
			method: "GET",
			headers: buildHeaders(provider),
		},
		30_000,
	);

	return parseVideoResult(payload, provider.videoModel);
}
