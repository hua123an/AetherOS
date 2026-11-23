export interface MemoryCandidate<T> {
	record: T;
	text: string;
	identity: string;
	updatedAt: string;
	prior: number;
}

/** Corpus-aware term weighting keeps rare project facts ahead of repeated boilerplate. */
export function rankMemoryCandidates<T>(candidates: MemoryCandidate<T>[], terms: string[], limit: number): T[] {
	const documents = candidates.map((candidate) => ({ ...candidate, normalized: candidate.text.normalize("NFKC").toLocaleLowerCase() }));
	const frequencies = terms.map((term) => documents.reduce((count, document) => count + Number(document.normalized.includes(term)), 0));
	const averageLength = documents.reduce((total, document) => total + document.normalized.length, 0) / Math.max(1, documents.length);
	const ranked = documents.flatMap((document) => {
		let relevance = 0;
		for (const [index, term] of terms.entries()) {
			const occurrences = document.normalized.split(term).length - 1;
			if (!occurrences) continue;
			const inverseFrequency = Math.log(1 + (documents.length - frequencies[index]! + 0.5) / (frequencies[index]! + 0.5));
			const denominator = occurrences + 1.2 * (0.25 + 0.75 * document.normalized.length / Math.max(1, averageLength));
			relevance += inverseFrequency * occurrences * 2.2 / denominator;
		}
		if (!relevance) return [];
		const ageDays = Math.max(0, (Date.now() - Date.parse(document.updatedAt)) / 86_400_000);
		const freshness = Number.isFinite(ageDays) ? 0.15 / (1 + ageDays / 30) : 0;
		return [{ ...document, score: relevance * (1 + Math.min(0.3, Math.max(0, document.prior) * 0.05)) + freshness }];
	}).sort((left, right) => right.score - left.score || right.updatedAt.localeCompare(left.updatedAt) || left.identity.localeCompare(right.identity));
	const seen = new Set<string>();
	const selected: T[] = [];
	for (const candidate of ranked) {
		const fingerprint = candidate.identity.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
		if (seen.has(fingerprint)) continue;
		seen.add(fingerprint);
		selected.push(candidate.record);
		if (selected.length >= limit) break;
	}
	return selected;
}
