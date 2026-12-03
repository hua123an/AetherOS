import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { fetch as networkFetch, ProxyAgent } from "undici";
import { getAppSettings } from "../conversation-config.js";
import { systemProxy } from "../network-proxy.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { assertActionAuthorizationExecutable, authorizeAction, digestActionArguments, updateActionAuthorization } from "../authorization-ops.js";

const MAX_RESPONSE_BYTES = 600_000;
const MAX_TEXT_CHARS = 20_000;


function decodeXml(value: string): string {
	return value.replace(/&#(x[0-9a-f]+|\d+);|&(amp|lt|gt|quot|apos);/gi, (match, number: string | undefined, named: string | undefined) => {
		if (number) return String.fromCodePoint(Number.parseInt(number.startsWith("x") ? number.slice(1) : number, number.startsWith("x") ? 16 : 10));
		return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[named?.toLowerCase() ?? ""] ?? match;
	});
}

function plainText(html: string): string {
	return decodeXml(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()).slice(0, MAX_TEXT_CHARS);
}

async function boundedFetch(url: URL, signal?: AbortSignal): Promise<string> {
	const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
	const settings = await getAppSettings();
	const proxyUrl = typeof settings.httpProxy === "string" && settings.httpProxy.trim()
		? settings.httpProxy.trim()
		: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY ?? systemProxy();
	const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	let response;
	try {
		response = proxy
			? await networkFetch(url, { signal: requestSignal, headers: { "User-Agent": "AetherOS/1.2" }, redirect: "error", dispatcher: proxy })
			: await fetch(url, { signal: requestSignal, headers: { "User-Agent": "AetherOS/1.2" }, redirect: "error" });
	} catch (error) {
		await proxy?.close();
		const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
		throw new Error(`Web request failed: ${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause})` : ""}`);
	}
	if (!response.ok) { await response.body?.cancel(); await proxy?.close(); throw new Error(`HTTP ${response.status}`); }
	const length = Number(response.headers.get("content-length"));
	if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) { await response.body?.cancel(); await proxy?.close(); throw new Error("Web response is too large"); }
	const reader = response.body?.getReader();
	if (!reader) { await proxy?.close(); return ""; }
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_RESPONSE_BYTES) throw new Error("Web response is too large");
			chunks.push(value);
		}
	} finally { await reader.cancel().catch(() => undefined); await proxy?.close(); }
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return new TextDecoder().decode(bytes);
}

function result(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError: true } : {}) };
}

export function createWebTools(cwd: string, mandateId: string | (() => string)): ToolDefinition[] {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	const resource = realpathSync.native(cwd);
	async function execute(action: string, args: unknown, operation: () => Promise<string>) {
		const authorization = authorizeAction({ mandateId: resolveMandateId(), capability: "web.read", action, resource, argumentsDigest: digestActionArguments(JSON.stringify(args)) });
		if (!authorization.allowed) return result(`Web access denied: ${authorization.reason}`, true);
		try {
			updateActionAuthorization(authorization.authorizationId, "authorized", "Web read grant accepted");
			assertActionAuthorizationExecutable(authorization.authorizationId);
			const text = await operation();
			assertActionAuthorizationExecutable(authorization.authorizationId);
			updateActionAuthorization(authorization.authorizationId, "succeeded", action);
			return result(text);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			updateActionAuthorization(authorization.authorizationId, "failed", message);
			return result(message, true);
		}
	}
	const searchSchema = Type.Object({ query: Type.String({ minLength: 1, maxLength: 300 }) });
	const search: ToolDefinition<typeof searchSchema> = {
		name: "web_search", label: "Search the web", description: "Search the public web for recent information. Returns result titles, source URLs and snippets. Open a result with web_fetch for details.",
		parameters: searchSchema,
		execute: async (_id, args, signal) => execute("tool:web_search", args, async () => {
			const xml = await boundedFetch(new URL(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(args.query)}`), signal);
			const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 8).map((match) => {
				const field = (name: string) => decodeXml(match[1]!.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`))?.[1] ?? "");
				return `${field("title")}\n${field("link")}\n${plainText(field("description"))}`;
			});
			if (!items.length) throw new Error("Search returned no results");
			return items.join("\n\n");
		}),
	};
	const fetchSchema = Type.Object({ url: Type.String({ minLength: 1 }) });
	const fetchPage: ToolDefinition<typeof fetchSchema> = {
		name: "web_fetch", label: "Read web page", description: "Read public HTTPS page text from a search result, up to 20,000 characters.",
		parameters: fetchSchema,
		execute: async (_id, args, signal) => execute("tool:web_fetch", args, async () => {
			const url = new URL(args.url);
			if (url.protocol !== "https:" || url.username || url.password) throw new Error("A public HTTPS URL is required");
			const host = url.hostname.toLowerCase();
			if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) throw new Error("A public hostname is required");
			const html = await boundedFetch(url, signal);
			return `${url.href}\n${plainText(html)}`;
		}),
	};
	return [search, fetchPage];
}
