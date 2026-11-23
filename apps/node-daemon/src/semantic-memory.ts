import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mkdir, access, writeFile, rename, rm } from "node:fs/promises";
import { fetch, ProxyAgent } from "undici";
import { dataDir, databasePath } from "./paths.js";
import { systemProxy } from "./network-proxy.js";
import { canReadMemory } from "./memory-governance.js";
import { selectContextMemories } from "./memory-ops.js";

const MODEL = "Xenova/bge-small-zh-v1.5";
const INDEX_VERSION = `${MODEL}:chunks-v1`;
type TextEncoder = (text: string, options: { pooling: "cls"; normalize: true }) => Promise<{ data: Float32Array }>;
let encoder: Promise<TextEncoder> | undefined;

async function loadEncoder(): Promise<TextEncoder> {
	const { pipeline } = await import("@huggingface/transformers");
	const modelDir = join(process.env.AETHER_MODEL_CACHE ?? join(dataDir, "models"), "bge-small-zh-v1.5");
	await mkdir(join(modelDir, "onnx"), { recursive: true });
	const proxyUrl = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? systemProxy();
	const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	const files = ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "onnx/model_quantized.onnx"];
	try {
		for (const file of files) {
			const destination = join(modelDir, file);
			if (await access(destination).then(() => true, () => false)) continue;
			const response = await fetch(`https://huggingface.co/${MODEL}/resolve/main/${file}`, {
				dispatcher, signal: AbortSignal.timeout(300_000),
			});
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw new Error(`Local embedding model download failed: ${file} HTTP ${response.status}`);
			}
			try {
				await writeFile(destination + ".part", response.body as unknown as AsyncIterable<Uint8Array>);
				await rename(destination + ".part", destination);
			} catch (error) {
				await rm(destination + ".part", { force: true });
				throw error;
			}
		}
	} finally {
		await dispatcher?.close();
	}
	const createFeatureExtractor = pipeline as unknown as (task: "feature-extraction", path: string, options: { dtype: "q8"; local_files_only: true }) => Promise<TextEncoder>;
	return createFeatureExtractor("feature-extraction", modelDir, { dtype: "q8", local_files_only: true });
}

async function embed(text: string): Promise<number[]> {
	encoder ??= loadEncoder().catch(error => { encoder = undefined; throw error; });
	const output = await (await encoder)(text, { pooling: "cls", normalize: true });
	return Array.from(output.data as Float32Array);
}

type MemoryRow = { id: string; content: string; scope: string };
type ChunkVector = { offset: number; vector: number[] };

export async function searchSemanticMemory(cwd: string, query: string, agentId?: string, signal?: AbortSignal) {
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000");
	try {
		const records = db.prepare(`SELECT id,key||char(10)||value||CASE WHEN body IS NOT NULL AND body<>'' THEN char(10)||body ELSE '' END AS content,scope
			FROM memory_entries WHERE (cwd=? AND scope='project') OR scope='global'
			UNION ALL SELECT id,content,'user' AS scope FROM personal_memories WHERE expires_at IS NULL OR expires_at>?`)
			.all(cwd, new Date().toISOString()) as MemoryRow[];
		const visible = records.filter(record => canReadMemory(db, record.id, agentId));
		if (!visible.length) return [];
		signal?.throwIfAborted();
		const queryVector = await embed(query);
		const matches = [];
		for (const record of visible) {
			signal?.throwIfAborted();
			if (!canReadMemory(db, record.id, agentId)) continue;
			const version = createHash("sha256").update(record.content).digest("hex");
			const cached = db.prepare("SELECT vector FROM memory_vectors WHERE memory_id=? AND version=? AND model=?")
				.get(record.id, version, INDEX_VERSION) as { vector: string } | undefined;
			const chunks: ChunkVector[] = cached ? JSON.parse(cached.vector) : [];
			if (!cached) {
				for (const chunk of record.content.matchAll(/[\s\S]{1,384}/gu)) {
					signal?.throwIfAborted();
					chunks.push({ offset: chunk.index, vector: await embed(chunk[0]) });
				}
				db.prepare("INSERT OR REPLACE INTO memory_vectors(memory_id,version,model,vector) VALUES(?,?,?,?)")
					.run(record.id, version, INDEX_VERSION, JSON.stringify(chunks));
			}
			const best = chunks.map(chunk => ({
				offset: chunk.offset,
				similarity: queryVector.reduce((sum, value, index) => sum + value * (chunk.vector[index] ?? 0), 0),
			})).sort((left, right) => right.similarity - left.similarity)[0];
			if (!best) continue;
			matches.push({ ...record, totalChars: record.content.length, content: Array.from(record.content.slice(best.offset)).slice(0, 4000).join(""), version, ...best });
		}
		const semantic = matches.sort((left, right) => right.similarity - left.similarity)
			.filter(item => item.similarity >= 0.35 && canReadMemory(db, item.id, agentId)).slice(0, 16);
		const lexical = selectContextMemories(cwd, query, 16, agentId).map(record => ({
			id: record.id, content: record.content, scope: record.scope, version: record.version,
			totalChars: record.totalChars, offset: 0, similarity: 0,
		}));
		const combined = new Map<string, { record: typeof semantic[number]; score: number }>();
		for (const results of [semantic, lexical]) {
			for (const [index, record] of results.entries()) {
				const previous = combined.get(record.id);
				combined.set(record.id, { record: previous?.record ?? record, score: (previous?.score ?? 0) + 1 / (60 + index + 1) });
			}
		}
		return [...combined.values()].sort((left, right) => right.score - left.score).slice(0, 8)
			.map(item => ({ ...item.record, retrievalScore: item.score }));
	} finally {
		db.close();
	}
}
