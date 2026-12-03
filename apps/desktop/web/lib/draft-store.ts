import type { DocumentAttachment, ImageAttachment, ReferencedSessionAttachment } from "./app-types";

export interface SessionDraft {
	text: string;
	attachments?: ImageAttachment[];
	documents?: DocumentAttachment[];
	referencedSessions?: ReferencedSessionAttachment[];
}

interface DraftStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

const STORAGE_KEY = "aether-composer-drafts-v1";
const MAX_PERSISTED_CHARS = 1_000_000;

function browserStorage(): DraftStorage | undefined {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
}

export class DraftStore {
	private drafts = new Map<string, SessionDraft>();
	private readonly storage: DraftStorage | undefined;

	constructor(storage: DraftStorage | undefined = browserStorage()) {
		this.storage = storage;
		this.restore();
	}

	private restore(): void {
		try {
			const raw = this.storage?.getItem(STORAGE_KEY);
			if (!raw || raw.length > MAX_PERSISTED_CHARS * 2) return;
			const saved: unknown = JSON.parse(raw);
			if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
			for (const [id, value] of Object.entries(saved)) {
				if (!id || !value || typeof value !== "object" || Array.isArray(value)) continue;
				const draft = value as Partial<SessionDraft>;
				if (typeof draft.text !== "string") continue;
				this.drafts.set(id, {
					text: draft.text,
					attachments: Array.isArray(draft.attachments) ? draft.attachments : [],
					documents: Array.isArray(draft.documents) ? draft.documents : [],
					referencedSessions: Array.isArray(draft.referencedSessions) ? draft.referencedSessions : [],
				});
			}
		} catch {
			// Storage may be disabled, full, or contain a partial write. Keep the
			// in-memory composer usable even when persistence is unavailable.
		}
	}

	private persist(): void {
		if (!this.storage) return;
		const drafts = this.getAllDrafts();
		if (Object.keys(drafts).length === 0) {
			try { this.storage.removeItem(STORAGE_KEY); } catch { /* storage is optional */ }
			return;
		}
		const estimatedChars = Object.values(drafts).reduce((size, draft) => size
			+ draft.text.length
			+ (draft.attachments ?? []).reduce((total, item) => total + item.data.length + item.name.length + item.mimeType.length, 0)
			+ (draft.documents ?? []).reduce((total, item) => total + item.text.length + item.name.length + (item.path?.length ?? 0), 0)
			+ (draft.referencedSessions ?? []).reduce((total, item) => total + item.id.length + item.title.length, 0), 0);
		try {
			if (estimatedChars <= MAX_PERSISTED_CHARS) {
				this.storage.setItem(STORAGE_KEY, JSON.stringify(drafts));
				return;
			}
		} catch {
			// Retry below with text only; image and document payloads can be large.
		}
		const textOnly = Object.fromEntries(Object.entries(drafts).map(([id, draft]) => [id, { text: draft.text, referencedSessions: draft.referencedSessions }]));
		try { this.storage.setItem(STORAGE_KEY, JSON.stringify(textOnly)); } catch { /* retain in memory */ }
	}

	getDraft(instanceId: string): SessionDraft | undefined {
		if (!instanceId) return undefined;
		const draft = this.drafts.get(instanceId);
		if (!draft) return undefined;
		return {
			text: draft.text,
			attachments: draft.attachments ? draft.attachments.map((item) => ({ ...item })) : [],
			documents: draft.documents ? draft.documents.map((item) => ({ ...item })) : [],
			referencedSessions: draft.referencedSessions ? draft.referencedSessions.map((item) => ({ ...item })) : [],
		};
	}

	setDraft(instanceId: string, draft: SessionDraft): void {
		if (!instanceId) return;
		const text = draft.text ?? "";
		const attachments = draft.attachments ? draft.attachments.map((item) => ({ ...item })) : [];
		const documents = draft.documents ? draft.documents.map((item) => ({ ...item })) : [];
		const referencedSessions = draft.referencedSessions ? draft.referencedSessions.map((item) => ({ ...item })) : [];

		if (!text.trim() && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0) {
			this.drafts.delete(instanceId);
			this.persist();
			return;
		}

		this.drafts.set(instanceId, {
			text,
			attachments,
			documents,
			referencedSessions,
		});
		this.persist();
	}

	clearDraft(instanceId: string): void {
		if (!instanceId) return;
		this.drafts.delete(instanceId);
		this.persist();
	}

	hasDraft(instanceId: string): boolean {
		if (!instanceId) return false;
		const draft = this.drafts.get(instanceId);
		if (!draft) return false;
		return Boolean(draft.text.trim() || draft.attachments?.length || draft.documents?.length || draft.referencedSessions?.length);
	}

	getAllDrafts(): Record<string, SessionDraft> {
		const result: Record<string, SessionDraft> = {};
		for (const [id] of this.drafts) {
			const draft = this.getDraft(id);
			if (draft) result[id] = draft;
		}
		return result;
	}

	clearAllDrafts(): void {
		this.drafts.clear();
		this.persist();
	}
}

export const draftStore = new DraftStore();

export const getDraft = (instanceId: string) => draftStore.getDraft(instanceId);
export const setDraft = (instanceId: string, draft: SessionDraft) => draftStore.setDraft(instanceId, draft);
export const clearDraft = (instanceId: string) => draftStore.clearDraft(instanceId);
export const hasDraft = (instanceId: string) => draftStore.hasDraft(instanceId);
