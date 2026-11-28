import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SwarmMetaSchema, SwarmPostSchema, SwarmRosterSchema, type SwarmMeta, type SwarmPost, type SwarmRoster } from "./contracts.js";

/**
 * Durable swarm state, one directory per swarm.
 *
 * `board.jsonl` is append-only: the only write is an appended line, so a crash can cost the
 * last line but never the log. `members.json` and `meta.json` are small and rewritten whole
 * through a temp file + rename, so a reader never sees half a roster.
 */

export type SwarmStorePaths = {
	root: string;
	meta: string;
	roster: string;
	board: string;
};

export function swarmStorePaths(root: string): SwarmStorePaths {
	return {
		root,
		meta: join(root, "swarm.json"),
		roster: join(root, "members.json"),
		board: join(root, "board.jsonl"),
	};
}

export type SwarmStore = {
	readonly paths: SwarmStorePaths;
	ensure(): Promise<void>;
	readMeta(): Promise<SwarmMeta | null>;
	writeMeta(meta: SwarmMeta): Promise<void>;
	readRoster(): Promise<SwarmRoster>;
	writeRoster(roster: SwarmRoster): Promise<void>;
	/** Reads every parseable line; a corrupt tail line is skipped rather than fatal. */
	readPosts(): Promise<SwarmPost[]>;
	appendPost(post: SwarmPost): Promise<void>;
};

async function readJson<T>(path: string, parse: (value: unknown) => T): Promise<T | null> {
	try {
		const text = await readFile(path, "utf8");
		if (!text.trim()) return null;
		return parse(JSON.parse(text) as unknown);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	const temp = `${path}.${process.pid}.${nextTempId()}.tmp`;
	await writeFile(temp, `${JSON.stringify(value, null, "\t")}\n`, "utf8");
	await rename(temp, path);
}

let tempCounter = 0;
function nextTempId(): number {
	tempCounter += 1;
	return tempCounter;
}

export function createFileSwarmStore(root: string): SwarmStore {
	const paths = swarmStorePaths(root);
	// Small files are rewritten whole. Writes are serialized per store so two posts landing in
	// the same tick cannot interleave a read-modify-write of the roster or race on a temp file.
	let writeChain: Promise<unknown> = Promise.resolve();
	const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
		const next = writeChain.then(operation, operation);
		writeChain = next.catch(() => undefined);
		return next;
	};

	return {
		paths,
		async ensure() {
			await mkdir(paths.root, { recursive: true });
		},
		readMeta: () => readJson(paths.meta, (value) => SwarmMetaSchema.parse(value)),
		writeMeta: (meta) => serialized(async () => {
			await mkdir(paths.root, { recursive: true });
			await writeJsonAtomic(paths.meta, SwarmMetaSchema.parse(meta));
		}),
		readRoster: async () => {
			const roster = await readJson(paths.roster, (value) => SwarmRosterSchema.parse(value));
			return roster ?? { title: "", members: {} };
		},
		writeRoster: (roster) => serialized(async () => {
			await mkdir(paths.root, { recursive: true });
			await writeJsonAtomic(paths.roster, SwarmRosterSchema.parse(roster));
		}),
		async readPosts() {
			let text: string;
			try {
				text = await readFile(paths.board, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			const posts: SwarmPost[] = [];
			for (const line of text.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					posts.push(SwarmPostSchema.parse(JSON.parse(trimmed) as unknown));
				} catch {
					// A truncated final line after a crash: keep the rest of the log.
				}
			}
			return posts.sort((left, right) => left.seq - right.seq);
		},
		async appendPost(post) {
			await mkdir(paths.root, { recursive: true });
			await appendFile(paths.board, `${JSON.stringify(SwarmPostSchema.parse(post))}\n`, "utf8");
		},
	};
}
