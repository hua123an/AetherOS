import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "./paths.js";

/**
 * Opt-in recording of provider SSE streams.
 *
 * Some upstreams intermittently hand over a tool call whose `arguments` never
 * reassemble into valid JSON. By the time Pi reports `argumentsError` the raw
 * chunks are gone, so there is no way to tell "a fragment never arrived" from
 * "a fragment arrived and was dropped". This keeps the bytes.
 *
 * Off by default: it writes request-shaped content to disk, which a normal run
 * should not do. Enable either way:
 *
 *   AETHER_TRACE_PROVIDER_STREAM=1      (or a directory path)
 *   touch <dataDir>/traces/ENABLED      (works for a Finder-launched app, which
 *                                        does not inherit shell environment)
 *
 * Each stream produces two files:
 *   <stamp>.sse   the raw server-sent events, exactly as they arrived
 *   <stamp>.json  request metadata plus a summary of the argument fragments
 */

/** Refuse to record a runaway stream; the interesting part is always early. */
const MAX_TRACE_BYTES = 8 * 1024 * 1024;
/** A rejected request is worth keeping in full enough to reproduce; errors are short. */
const MAX_ERROR_CHARS = 8 * 1024;
/** Keep trace directories bounded so opt-in tracing cannot silently consume hundreds of MB. */
const DEFAULT_MAX_TRACE_FILES = 200;
const DEFAULT_MAX_TRACE_DIR_BYTES = 50 * 1024 * 1024;
const PRUNE_EVERY_WRITES = 20;
const PRESERVED_TRACE_NAMES = new Set(["ENABLED", "enabled.json"]);

let installed = false;
let writesSincePrune = 0;
let pruneInFlight: Promise<void> | undefined;

function configuredMaxTraceFiles(): number {
	const raw = Number(process.env.AETHER_TRACE_MAX_FILES);
	return Number.isFinite(raw) && raw >= 2 ? Math.floor(raw) : DEFAULT_MAX_TRACE_FILES;
}

function configuredMaxTraceDirBytes(): number {
	const raw = Number(process.env.AETHER_TRACE_MAX_MB);
	return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw * 1024 * 1024) : DEFAULT_MAX_TRACE_DIR_BYTES;
}

/** Evict oldest trace files (.sse / .json / .error.json) beyond count or byte budgets. */
export async function pruneTraceDirectory(
	directory: string,
	options: { maxFiles?: number; maxBytes?: number } = {},
): Promise<{ removedFiles: number; freedBytes: number }> {
	const maxFiles = Math.max(2, options.maxFiles ?? configuredMaxTraceFiles());
	const maxBytes = Math.max(1024, options.maxBytes ?? configuredMaxTraceDirBytes());
	let names: string[];
	try {
		names = await readdir(directory);
	} catch {
		return { removedFiles: 0, freedBytes: 0 };
	}
	const candidates = names.filter(
		(name) => !PRESERVED_TRACE_NAMES.has(name) && (name.endsWith(".sse") || name.endsWith(".json")),
	);
	if (candidates.length === 0) return { removedFiles: 0, freedBytes: 0 };

	const entries = (
		await Promise.all(
			candidates.map(async (name) => {
				const fullPath = join(directory, name);
				try {
					const info = await stat(fullPath);
					if (!info.isFile()) return null;
					return { name, fullPath, mtimeMs: info.mtimeMs, size: info.size };
				} catch {
					return null;
				}
			}),
		)
	).filter((item): item is { name: string; fullPath: string; mtimeMs: number; size: number } => item !== null);

	// Newest first; keep up to maxFiles and maxBytes, delete the tail.
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
	let keptFiles = 0;
	let keptBytes = 0;
	const toDelete: typeof entries = [];
	for (const entry of entries) {
		if (keptFiles < maxFiles && keptBytes + entry.size <= maxBytes) {
			keptFiles += 1;
			keptBytes += entry.size;
		} else {
			toDelete.push(entry);
		}
	}
	if (toDelete.length === 0) return { removedFiles: 0, freedBytes: 0 };
	let removedFiles = 0;
	let freedBytes = 0;
	for (const entry of toDelete) {
		try {
			await rm(entry.fullPath, { force: true });
			removedFiles += 1;
			freedBytes += entry.size;
		} catch {
			// Ignore concurrent deletion
		}
	}
	return { removedFiles, freedBytes };
}

function scheduleTracePrune(directory: string, force = false): void {
	if (!force) {
		writesSincePrune += 1;
		if (writesSincePrune < PRUNE_EVERY_WRITES) return;
	}
	if (pruneInFlight) return;
	writesSincePrune = 0;
	pruneInFlight = pruneTraceDirectory(directory)
		.then(({ removedFiles }) => {
			if (removedFiles > 0) console.error(`[trace] pruned ${removedFiles} old trace file(s) from ${directory}`);
		})
		.catch(() => undefined)
		.finally(() => {
			pruneInFlight = undefined;
		});
}

function traceDirectory(): string | undefined {
	const setting = process.env.AETHER_TRACE_PROVIDER_STREAM;
	if (setting === "0" || setting === "false") return undefined;
	const fallback = join(dataDir, "traces");
	// A packaged app is launched by Finder, so it never sees shell environment.
	// The marker file makes the switch usable without one.
	if (!setting && !existsSync(join(fallback, "ENABLED"))) return undefined;
	if (!setting || setting === "1" || setting === "true") return fallback;
	return setting;
}

function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return (input as Request).url;
}

function isChatCompletion(url: string): boolean {
	return url.includes("/chat/completions");
}

type FragmentSummary = {
	fragments: Array<{ index: number; size: number }>;
	joinedLength: number;
	parseable: boolean | null;
	parseError?: string;
	head: string;
	tail: string;
};

/** Rebuild each tool call from the SSE text and say whether it parses. */
function summarize(raw: string): FragmentSummary {
	const fragments: FragmentSummary["fragments"] = [];
	const byIndex = new Map<number, string>();
	for (const line of raw.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const body = line.slice(5).trim();
		if (!body || body === "[DONE]") continue;
		let chunk: Record<string, unknown>;
		try { chunk = JSON.parse(body) as Record<string, unknown>; } catch { continue; }
		const choices = (chunk.choices ?? []) as Array<Record<string, unknown>>;
		for (const choice of choices) {
			const delta = (choice?.delta ?? {}) as Record<string, unknown>;
			const calls = (delta.tool_calls ?? []) as Array<Record<string, unknown>>;
			for (const call of calls) {
				const fn = (call?.function ?? {}) as Record<string, unknown>;
				const args = fn.arguments;
				if (typeof args !== "string") continue;
				const index = typeof call.index === "number" ? call.index : -1;
				fragments.push({ index, size: args.length });
				byIndex.set(index, (byIndex.get(index) ?? "") + args);
			}
		}
	}
	const joined = byIndex.size === 1 ? [...byIndex.values()][0] ?? "" : "";
	let parseable: boolean | null = null;
	let parseError: string | undefined;
	if (byIndex.size === 1) {
		try { JSON.parse(joined); parseable = true; }
		catch (error) { parseable = false; parseError = error instanceof Error ? error.message : String(error); }
	}
	return {
		fragments,
		joinedLength: joined.length,
		parseable,
		parseError,
		head: joined.slice(0, 200),
		tail: joined.slice(-120),
	};
}

async function requestMetadata(input: RequestInfo | URL, init: RequestInit | undefined): Promise<Record<string, unknown>> {
	let body: unknown = init?.body;
	if (body === undefined && typeof Request !== "undefined" && input instanceof Request) {
		try { body = await input.clone().text(); } catch { return {}; }
	}
	if (typeof body !== "string") return {};
	try {
		const parsed = JSON.parse(body) as Record<string, unknown>;
		const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
		const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
		return {
			model: parsed.model,
			stream: parsed.stream,
			messageCount: messages.length,
			messageRoles: messages.map((message) => (message as Record<string, unknown>)?.role).filter((role) => typeof role === "string"),
			messageContentChars: messages.reduce((sum, message) => {
				const content = (message as Record<string, unknown>)?.content;
				return sum + (typeof content === "string" ? content.length : Array.isArray(content) ? content.reduce((n, part) => n + (typeof (part as Record<string, unknown>)?.text === "string" ? ((part as Record<string, unknown>).text as string).length : 0), 0) : 0);
			}, 0),
			tools: tools.map((tool) => ((tool as Record<string, unknown>)?.function as Record<string, unknown>)?.name).filter(Boolean),
			maxTokens: parsed.max_tokens,
			requestOptions: Object.fromEntries(Object.entries(parsed).filter(([key]) => !["model", "messages", "tools", "tool_choice", "functions", "function_call", "stream"].includes(key)).map(([key, value]) => [key, value === null || ["string", "number", "boolean"].includes(typeof value) ? value : Array.isArray(value) ? `array(${value.length})` : typeof value])),
			bodyBytes: Buffer.byteLength(body),
			bodySha256: createHash("sha256").update(body).digest("hex"),
		};
	} catch {
		return {};
	}
}

function redactedRequestHeaders(input: RequestInfo | URL, init: RequestInit | undefined): Record<string, string> {
	const headers = new Headers(typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined);
	if (init?.headers) new Headers(init.headers).forEach((value, name) => headers.set(name, value));
	return Object.fromEntries([...headers.entries()].map(([name, value]) => [name, /authorization|api[-_]key|cookie/i.test(name) ? "[REDACTED]" : value]));
}

export function installProviderStreamTrace(): void {
	const directory = traceDirectory();
	if (!directory || installed) return;
	installed = true;
	const original = globalThis.fetch;

	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		let url = "";
		try { url = requestUrl(input); } catch { return original(input, init); }
		const tracedRequest = isChatCompletion(url);
		// Start reading a clone before the original fetch can consume a Request body.
		// Pi's OpenAI client commonly calls fetch(Request), not fetch(url, init).
		const metadataPromise = tracedRequest ? requestMetadata(input, init) : undefined;
		const response = await original(input, init);
		if (!tracedRequest) return response;
		const contentType = response.headers.get("content-type") ?? "";

		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const digest = createHash("sha256").update(`${url}\0${stamp}`).digest("hex").slice(0, 8);
		const base = join(directory, `${stamp}-${digest}`);

		// A rejected request never reaches the stream recorder: the provider answers
		// with JSON, and by the time the UI shows "400" the body is gone. Keep the
		// outgoing body next to the provider's explanation — a 400 is a statement
		// about the request, so one without the other is not diagnosable.
		if (!response.ok) {
			void (async () => {
				const metadata = metadataPromise ? await metadataPromise : {};
				let errorBody = "";
				try { errorBody = (await response.clone().text()).slice(0, MAX_ERROR_CHARS); } catch { /* body already consumed */ }
				const responseHeaders: Record<string, string> = {};
				for (const name of ["retry-after", "x-request-id", "openai-request-id", "x-cpa-trace-id", "x-cpa-version", "x-server-version", "x-server-build-date"]) {
					const value = response.headers.get(name);
					if (value) responseHeaders[name] = value;
				}
				await mkdir(directory, { recursive: true });
				await writeFile(`${base}.error.json`, `${JSON.stringify({
					url,
					status: response.status,
					...metadata,
					requestHeaders: redactedRequestHeaders(input, init),
					responseHeaders,
					errorBody,
				}, null, 2)}\n`, "utf8");
				console.error(`[trace] ${String(metadata.model ?? "?")} HTTP ${response.status} -> ${base}.error.json`);
				scheduleTracePrune(directory);
			})().catch((error: unknown) => console.error(`[trace] could not write ${base}.error.json: ${error instanceof Error ? error.message : String(error)}`));
			return response;
		}

		if (!contentType.includes("text/event-stream") || !response.body) return response;

		const requestHeaders = redactedRequestHeaders(input, init);
		let raw = "";
		let truncated = false;
		let finalized = false;
		const decoder = new TextDecoder();

		/**
		 * Write what we have. Called from both the end of the body and from
		 * `cancel`, because the OpenAI SDK cancels the response as soon as it sees
		 * `[DONE]` — with `pipeThrough` the transform's `flush` never ran, so a
		 * recording that only listened for the end silently wrote nothing at all.
		 *
		 * Metadata hashing/parsing is resolved here asynchronously rather than before
		 * returning the Response stream, so tracing never delays Time-To-First-Token.
		 */
		const finalize = (): void => {
			if (finalized) return;
			finalized = true;
			if (raw.length < MAX_TRACE_BYTES) raw += decoder.decode();
			const summary = summarize(raw);
			void Promise.resolve(metadataPromise)
				.catch(() => ({}))
				.then(async (metadata) => {
					const meta: Record<string, unknown> = {
						url,
						...(metadata ?? {}),
						requestHeaders,
						contentType,
					};
					await mkdir(directory, { recursive: true });
					await Promise.all([
						writeFile(`${base}.sse`, raw, "utf8"),
						writeFile(`${base}.json`, `${JSON.stringify({ ...meta, truncated, summary }, null, 2)}\n`, "utf8"),
					]);
					const shape = summary.fragments.map((fragment) => `${fragment.index}:${fragment.size}`).join(",");
					console.error(`[trace] ${meta.model ?? "?"} fragments=[${shape}] parseable=${summary.parseable} -> ${base}.sse`);
					scheduleTracePrune(directory);
				})
				.catch((error: unknown) => console.error(`[trace] could not write ${base}: ${error instanceof Error ? error.message : String(error)}`));
		};

		const reader = response.body.getReader();
		const traced = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) {
						controller.close();
						finalize();
						return;
					}
					if (raw.length < MAX_TRACE_BYTES) raw += decoder.decode(value, { stream: true });
					else truncated = true;
					controller.enqueue(value);
				} catch (error) {
					controller.error(error);
					finalize();
				}
			},
			cancel(reason) {
				finalize();
				void reader.cancel(reason).catch(() => undefined);
			},
		});

		return new Response(traced, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
	console.error(`[trace] provider stream tracing enabled -> ${directory}`);
	// Leave a timestamped marker so "is tracing actually on?" has an answer
	// without digging through the Electron process's stdout.
	void mkdir(directory, { recursive: true })
		.then(() => writeFile(
			join(directory, "enabled.json"),
			`${JSON.stringify({ since: new Date().toISOString(), pid: process.pid }, null, 2)}\n`,
			"utf8",
		))
		.then(() => scheduleTracePrune(directory, true))
		.catch((error: unknown) => console.error(`[trace] could not mark tracing enabled: ${error instanceof Error ? error.message : String(error)}`));
}
