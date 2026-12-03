import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configureWorkerProfileIdentity, getWorkerProfile, listWorkerProfiles, type WorkerProfileId } from "@aether/superagent";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";

type Identity = { label: string; instruction: string };
type Config = Partial<Record<WorkerProfileId, Identity>>;
const path = join(dataDir, "agent", "worker-profiles.json");

function parse(value: unknown): Config {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Worker profile config must be an object");
	const source = value as Record<string, unknown>;
	for (const key of Object.keys(source)) if (key !== "coding" && key !== "review") throw new Error(`Unknown worker profile: ${key}`);
	const result: Config = {};
	for (const id of ["coding", "review"] as const) {
		const item = source[id];
		if (item === undefined) continue;
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`Invalid ${id} worker profile`);
		const fields = item as Record<string, unknown>;
		if (Object.keys(fields).some((key) => key !== "label" && key !== "instruction")) throw new Error(`Only label and instruction can be customized for ${id}`);
		if (typeof fields.label !== "string" || !fields.label.trim() || fields.label.trim().length > 80) throw new Error(`${id}.label must contain 1–80 characters`);
		if (typeof fields.instruction !== "string" || !fields.instruction.trim() || fields.instruction.trim().length > 4_000) throw new Error(`${id}.instruction must contain 1–4000 characters`);
		result[id] = { label: fields.label.trim(), instruction: fields.instruction.trim() };
	}
	return result;
}

async function load(): Promise<Config> {
	try { return parse(JSON.parse(await readFile(path, "utf8"))); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Unable to read worker profile config: ${(error as Error).message}`);
	}
}

export async function getConfiguredWorkerProfiles() {
	const config = await load();
	configureWorkerProfileIdentity(config);
	return listWorkerProfiles().map(({ id, label, instruction }) => ({ id, label, instruction }));
}

export async function getConfiguredWorkerProfile(id: unknown) {
	await getConfiguredWorkerProfiles();
	return getWorkerProfile(id);
}

export async function saveWorkerProfileIdentities(input: unknown) {
	assertNodeWritesEnabled();
	const config = parse(input);
	configureWorkerProfileIdentity(config);
	await mkdir(join(dataDir, "agent"), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
	return listWorkerProfiles().map(({ id, label, instruction }) => ({ id, label, instruction }));
}
