import type { ConversationMessage } from "../types";
import { contentText, visibleMessageText } from "./helpers";

export interface PredictionMessage { role: "user" | "assistant"; content: string }
export interface PredictionRequest { provider: string; modelId: string; messages: PredictionMessage[] }

/** Stream/journal snapshots can replace assistant content and the selected UI
 * instance ID can migrate. Anchor to the persisted session plus the user turn,
 * never a temporary/unselected instance ID, model or assistant timestamp. */
export function predictionTurnKey(sessionId: string | undefined, messages: ConversationMessage[]): string {
	const users = messages.filter((message) => message.role === "user" &&
		!(message as unknown as { customType?: string }).customType);
	return JSON.stringify([sessionId ?? "", users.length,
		users.at(-1) ? visibleMessageText(contentText(users.at(-1)!.content)) : ""]);
}

/** Only text already present in this thread. No memory, tools, files or app lookups. */
export function predictionMessages(messages: ConversationMessage[]): PredictionMessage[] {
	return messages.filter((message) =>
		(message.role === "user" || message.role === "assistant") && !message.errorMessage &&
		!(message as unknown as { customType?: string }).customType,
	).map((message) => ({
		role: message.role as "user" | "assistant",
		content: visibleMessageText(contentText(message.content)).slice(-4000),
	})).filter((message) => message.content.trim()).slice(-12).reduceRight<PredictionMessage[]>((result, message) => {
		if (result.reduce((size, item) => size + item.content.length, 0) + message.content.length <= 24000) result.unshift(message);
		return result;
	}, []);
}

export async function requestPrediction(request: PredictionRequest): Promise<string | null> {
	if (typeof window === "undefined") return null;
	const bridge = (window as unknown as { aether?: { invoke(channel: string, args: unknown): Promise<unknown> } }).aether;
	if (!bridge) return null;
	// No automatic retries: this optional request must not multiply model usage.
	const result = await bridge.invoke("predict_next_message", request) as { prediction?: unknown };
	const text = result?.prediction;
	return typeof text === "string" && text.trim() && [...text].length <= 500 ? text.trim() : null;
}

/** Renderer-session single flight. Successful predictions are cached per turn
 * (a remount cannot re-bill); an abstention/failure (null) is evicted on
 * settle so a later eligibility window may retry instead of caching dead
 * silence. Keep pending entries pinned. No persistence. */
export class PredictionRequests {
	private entries = new Map<string, { promise: Promise<string | null>; settled: boolean }>();
	private send: typeof requestPrediction;
	private historyLimit: number;
	constructor(send = requestPrediction, historyLimit = 100) {
		this.send = send;
		this.historyLimit = historyLimit;
	}
	request(key: string, payload: PredictionRequest): Promise<string | null> {
		const existing = this.entries.get(key);
		if (existing) return existing.promise;
		const entry = { promise: Promise.resolve(null) as Promise<string | null>, settled: false };
		entry.promise = Promise.resolve().then(() => this.send(payload)).catch(() => null).then((text) => {
			entry.settled = true;
			if (!text) {
				if (this.entries.get(key) === entry) this.entries.delete(key);
				return null;
			}
			const settled = [...this.entries].filter(([, value]) => value.settled);
			for (const [oldKey] of settled.slice(0, Math.max(0, settled.length - this.historyLimit))) this.entries.delete(oldKey);
			return text;
		});
		this.entries.set(key, entry);
		return entry.promise;
	}
}

export const predictionRequests = new PredictionRequests();

/** A dismissed/accepted turn cannot reappear, and late replies cannot cross threads. */
export class PredictionGate {
	private version = 0;
	private activeKey = "";
	private consumed = new Set<string>();
	begin(key: string): number | null {
		this.activeKey = key;
		this.version++;
		return this.consumed.has(key) ? null : this.version;
	}
	current(key: string, version: number): boolean {
		return this.activeKey === key && this.version === version && !this.consumed.has(key);
	}
	invalidate(): void { this.version++; }
	consume(key: string): void {
		this.consumed.add(key);
		if (this.consumed.size > 100) this.consumed.delete(this.consumed.values().next().value!);
		this.invalidate();
	}
}
