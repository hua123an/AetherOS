import type { StageScene } from "./living-stage";
import { contentText, visibleMessageText } from "./helpers";

export interface ChatSearchMatch {
	id: string;
	sceneIndex: number;
	sceneNumber: number;
	sceneId: string;
	role: "user" | "assistant" | "reasoning";
	before: string;
	match: string;
	after: string;
	messageKey?: string;
}

function buildSnippet(source: string, index: number, length: number): { before: string; match: string; after: string } {
	const contextRadius = 22;
	const start = Math.max(0, index - contextRadius);
	const end = Math.min(source.length, index + length + contextRadius);
	const clean = (s: string) => s.replace(/\s+/g, " ");
	return {
		before: (start > 0 ? "…" : "") + clean(source.slice(start, index)),
		match: clean(source.slice(index, index + length)),
		after: clean(source.slice(index + length, end)) + (end < source.length ? "…" : ""),
	};
}

/** Search across all Living Stage scenes (user prompt, assistant reply, reasoning). */
export function searchStageScenes(scenes: StageScene[], rawQuery: string, maxMatches = 120): ChatSearchMatch[] {
	const query = rawQuery.trim();
	if (!query) return [];
	const needle = query.toLowerCase();
	const matches: ChatSearchMatch[] = [];

	for (let sceneIndex = 0; sceneIndex < scenes.length; sceneIndex += 1) {
		const scene = scenes[sceneIndex]!;
		const sources: Array<{ role: ChatSearchMatch["role"]; text: string; messageKey?: string }> = [];
		const userText = scene.userItem ? visibleMessageText(contentText(scene.userItem.message.content)) : "";
		if (userText && scene.userItem) {
			sources.push({ role: "user", text: userText, messageKey: scene.userItem.key });
		}
		if (scene.assistantItem?.text) {
			sources.push({ role: "assistant", text: scene.assistantItem.text, messageKey: scene.assistantItem.key });
		}
		if (scene.assistantItem?.reasoning) {
			sources.push({ role: "reasoning", text: scene.assistantItem.reasoning, messageKey: scene.assistantItem.key });
		}

		for (const src of sources) {
			const lower = src.text.toLowerCase();
			let pos = 0;
			let occurrence = 0;
			while (pos < lower.length && matches.length < maxMatches) {
				const found = lower.indexOf(needle, pos);
				if (found < 0) break;
				const snippet = buildSnippet(src.text, found, query.length);
				matches.push({
					id: `${scene.id}:${src.role}:${occurrence}`,
					sceneIndex,
					sceneNumber: scene.sceneNumber,
					sceneId: scene.id,
					role: src.role,
					messageKey: src.messageKey,
					...snippet,
				});
				occurrence += 1;
				pos = found + Math.max(1, needle.length);
			}
			if (matches.length >= maxMatches) return matches;
		}
	}
	return matches;
}

const BOOKMARK_STORAGE_PREFIX = "aether:chat-bookmarks:";

function bookmarkStorageKey(sessionId: string): string {
	return `${BOOKMARK_STORAGE_PREFIX}${sessionId}`;
}

export function loadBookmarkedKeys(sessionId?: string): string[] {
	if (!sessionId || typeof window === "undefined") return [];
	try {
		const raw = window.localStorage.getItem(bookmarkStorageKey(sessionId));
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
	} catch {
		return [];
	}
}

export function saveBookmarkedKeys(sessionId: string | undefined, keys: string[]): void {
	if (!sessionId || typeof window === "undefined") return;
	try {
		if (keys.length === 0) window.localStorage.removeItem(bookmarkStorageKey(sessionId));
		else window.localStorage.setItem(bookmarkStorageKey(sessionId), JSON.stringify(keys));
	} catch {
		// Ignore quota errors
	}
}

export function toggleBookmarkedKey(current: string[], key: string): string[] {
	if (!key) return current;
	return current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
}
