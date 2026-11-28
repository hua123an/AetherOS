import { contentText } from "./helpers";

export interface MessageDocument {
	name: string;
	path?: string;
}

export interface MessageReferencedSession {
	id: string;
	title: string;
}

// Decode only the attribute escaping used by the sender, in a single pass.
function decodeAttribute(value: string): string {
	return value.replace(/&(amp|quot|lt|gt);/g, (_, entity: string) => ({
		amp: "&", quot: '"', lt: "<", gt: ">",
	})[entity] ?? _);
}

/** Read referenced historical sessions from persisted user message content. */
export function contentReferencedSessions(content: unknown): MessageReferencedSession[] {
	const text = contentText(content);
	if (!text) return [];
	const sessions: MessageReferencedSession[] = [];
	const seen = new Set<string>();
	for (const block of text.matchAll(/<aether-session-refs>([\s\S]*?)<\/aether-session-refs>/g)) {
		const payload = block[1] ?? "";
		for (const tag of payload.matchAll(/<session\s+([^>]+?)\/?\s*>/g)) {
			const attrs = tag[1] ?? "";
			const idMatch = /\bid="([^"]+)"/.exec(attrs);
			const titleMatch = /\btitle="([^"]*)"/.exec(attrs);
			const id = idMatch?.[1] ? decodeAttribute(idMatch[1]).trim() : "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const title = titleMatch?.[1] ? decodeAttribute(titleMatch[1]).trim() : "";
			sessions.push({ id, title: title || `会话 ${id.slice(0, 8)}` });
		}
	}
	return sessions;
}

/** Read attachment names from the persisted payload, not transient composer state. */
export function contentDocuments(content: unknown): MessageDocument[] {
	const documents: MessageDocument[] = [];
	for (const attachment of contentText(content).matchAll(/<aether-attachments>([\s\S]*?)<\/aether-attachments>/g)) {
		const payload = attachment[1];
		const files = [...payload.matchAll(/<file\s+name="([^"]*)"(?:\s+path="([^"]*)")?\s*>[\s\S]*?<\/file>/g)];
		for (const file of files) {
			documents.push({
				name: decodeAttribute(file[1]),
				...(file[2] ? { path: decodeAttribute(file[2]) } : {}),
			});
		}
		// Older transcripts used a plain-text separator instead of a file element.
		if (files.length === 0) {
			for (const file of payload.matchAll(/^--- (.+) ---\s*$/gm)) {
				documents.push({ name: file[1] });
			}
		}
	}
	return documents;
}
