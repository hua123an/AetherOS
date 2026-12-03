import { fetch as networkFetch, ProxyAgent } from "undici";
import { getAppSettings } from "./conversation-config.js";
import { systemProxy } from "./network-proxy.js";

export type TechFeedCategory = "ai-agent" | "ai" | "tech";
export type TechFeedTopic = "all" | TechFeedCategory;

export interface TechFeedItem {
	id: string;
	title: string;
	url: string;
	source: string;
	category: TechFeedCategory;
	publishedAt: string;
	score?: number;
	commentsCount?: number;
	summary?: string;
}

export interface TechFeedResponse {
	items: TechFeedItem[];
	fetchedAt: string;
	sources: string[];
	partialError?: string;
}

export interface TechFeedOptions {
	topic?: TechFeedTopic;
	forceRefresh?: boolean;
	limit?: number;
	/** Test-only override for HTTP requests. */
	fetchJson?: (url: string) => Promise<unknown>;
}

const CACHE_TTL_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

const AI_AGENT_PATTERN =
	/\b(ai\s*agent|agents?|agentic|multi-agent|mcp|model context protocol|tool\s*use|function\s*calling|autonomous|claude\s*code|codex|cursor|windsurf|openclaw|langgraph|autogen|crewai|swarm|computer\s*use|browser\s*use)\b/i;

const AI_PATTERN =
	/\b(ai|llm|llms|gpt|openai|anthropic|claude|gemini|deepseek|qwen|llama|mistral|transformer|reasoning|inference|rag|embedding|diffusion|neural|machine learning|ml)\b/i;

let cachedFeed: { fetchedAtMs: number; response: TechFeedResponse } | null = null;

export function resetTechFeedCache(): void {
	cachedFeed = null;
}

export function classifyTechFeedItem(title: string, summary = ""): TechFeedCategory {
	const text = `${title} ${summary}`;
	if (AI_AGENT_PATTERN.test(text)) return "ai-agent";
	if (AI_PATTERN.test(text)) return "ai";
	return "tech";
}

async function defaultFetchJson(url: string): Promise<unknown> {
	const settings = await getAppSettings().catch(() => ({} as Record<string, unknown>));
	const proxyUrl = typeof settings.httpProxy === "string" && settings.httpProxy.trim()
		? settings.httpProxy.trim()
		: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY ?? systemProxy();
	const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	try {
		const response = proxy
			? await networkFetch(url, { signal, headers: { "User-Agent": "AetherOS/1.2" }, dispatcher: proxy })
			: await fetch(url, { signal, headers: { "User-Agent": "AetherOS/1.2" } });
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}
		return await response.json();
	} finally {
		await proxy?.close().catch(() => undefined);
	}
}

interface HnHit {
	objectID?: string;
	title?: string | null;
	story_title?: string | null;
	url?: string | null;
	story_url?: string | null;
	points?: number | null;
	num_comments?: number | null;
	created_at?: string | null;
}

interface HfDailyPaper {
	paper?: {
		id?: string;
		title?: string;
		summary?: string;
		publishedAt?: string;
		upvotes?: number;
	};
	title?: string;
	summary?: string;
	publishedAt?: string;
}

function normalizeHnHits(payload: unknown, sourceLabel: string): TechFeedItem[] {
	const hits = Array.isArray((payload as { hits?: unknown })?.hits)
		? ((payload as { hits: HnHit[] }).hits)
		: [];
	const items: TechFeedItem[] = [];
	for (const hit of hits) {
		const title = (hit.title || hit.story_title || "").trim();
		const id = String(hit.objectID || "").trim();
		if (!title || !id) continue;
		const url = (hit.url || hit.story_url || `https://news.ycombinator.com/item?id=${id}`).trim();
		const publishedAt = typeof hit.created_at === "string" && hit.created_at
			? hit.created_at
			: new Date().toISOString();
		items.push({
			id: `hn:${id}`,
			title,
			url,
			source: sourceLabel,
			category: classifyTechFeedItem(title),
			publishedAt,
			...(typeof hit.points === "number" ? { score: hit.points } : {}),
			...(typeof hit.num_comments === "number" ? { commentsCount: hit.num_comments } : {}),
		});
	}
	return items;
}

function normalizeHfPapers(payload: unknown): TechFeedItem[] {
	if (!Array.isArray(payload)) return [];
	const items: TechFeedItem[] = [];
	for (const entry of payload as HfDailyPaper[]) {
		const paper = entry.paper ?? {};
		const id = (paper.id || "").trim();
		const title = (paper.title || entry.title || "").trim();
		if (!id || !title) continue;
		const summary = (paper.summary || entry.summary || "").replace(/\s+/g, " ").trim().slice(0, 220);
		const publishedAt = (paper.publishedAt || entry.publishedAt || new Date().toISOString()).trim();
		items.push({
			id: `hf:${id}`,
			title,
			url: `https://huggingface.co/papers/${id}`,
			source: "Hugging Face Papers",
			category: classifyTechFeedItem(title, summary),
			publishedAt,
			...(typeof paper.upvotes === "number" ? { score: paper.upvotes } : {}),
			...(summary ? { summary } : {}),
		});
	}
	return items;
}

function filterAndLimit(items: TechFeedItem[], topic: TechFeedTopic, limit: number): TechFeedItem[] {
	const filtered = topic === "all" ? items : items.filter((item) => item.category === topic);
	return filtered.slice(0, limit);
}

export async function getTechFeed(options: TechFeedOptions = {}): Promise<TechFeedResponse> {
	const topic: TechFeedTopic = options.topic === "ai-agent" || options.topic === "ai" || options.topic === "tech"
		? options.topic
		: "all";
	const limit = typeof options.limit === "number" && Number.isFinite(options.limit)
		? Math.max(1, Math.min(50, Math.round(options.limit)))
		: 20;

	const useCache = !options.forceRefresh && !options.fetchJson && cachedFeed && (Date.now() - cachedFeed.fetchedAtMs < CACHE_TTL_MS);
	if (useCache && cachedFeed) {
		return {
			...cachedFeed.response,
			items: filterAndLimit(cachedFeed.response.items, topic, limit),
		};
	}

	const fetchJson = options.fetchJson ?? defaultFetchJson;
	const sourcesConfig = [
		{
			name: "Hacker News AI",
			url: "https://hn.algolia.com/api/v1/search_by_date?query=AI%20agent%20OR%20LLM%20OR%20OpenAI%20OR%20Anthropic%20OR%20Gemini%20OR%20MCP&tags=story&hitsPerPage=18",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News"),
		},
		{
			name: "Hacker News Tech",
			url: "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=15",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News"),
		},
		{
			name: "Hugging Face Papers",
			url: "https://huggingface.co/api/daily_papers?limit=12",
			parse: (data: unknown) => normalizeHfPapers(data),
		},
	];

	const results = await Promise.allSettled(
		sourcesConfig.map(async (src) => ({
			name: src.name,
			items: src.parse(await fetchJson(src.url)),
		})),
	);

	const merged: TechFeedItem[] = [];
	const seenKeys = new Set<string>();
	const succeededSources: string[] = [];
	const errors: string[] = [];

	for (let i = 0; i < results.length; i++) {
		const res = results[i];
		const srcName = sourcesConfig[i].name;
		if (res.status === "fulfilled") {
			succeededSources.push(srcName);
			for (const item of res.value.items) {
				const dedupeKey = item.url.toLowerCase();
				if (seenKeys.has(dedupeKey)) continue;
				seenKeys.add(dedupeKey);
				merged.push(item);
			}
		} else {
			errors.push(`${srcName}: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`);
		}
	}

	if (merged.length === 0 && errors.length > 0) {
		throw new Error(`实时资讯获取失败：${errors.join("; ")}`);
	}

	merged.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

	const fullResponse: TechFeedResponse = {
		items: merged,
		fetchedAt: new Date().toISOString(),
		sources: succeededSources,
		...(errors.length > 0 ? { partialError: errors.join("; ") } : {}),
	};

	if (!options.fetchJson) {
		cachedFeed = { fetchedAtMs: Date.now(), response: fullResponse };
	}

	return {
		...fullResponse,
		items: filterAndLimit(merged, topic, limit),
	};
}
