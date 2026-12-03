import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const explicitDataDir = process.env.AETHER_DIR ?? process.env.OPENPI_DIR;
const home = process.env.HOME ?? homedir();
const aetherDir = join(home, ".aether");
const legacyDir = join(home, ".openpi");

export const dataDir = explicitDataDir
	?? (existsSync(legacyDir) && !existsSync(join(aetherDir, "agent")) ? legacyDir : aetherDir);
const allowSharedWrites = process.env.AETHER_NODE_ALLOW_SHARED_WRITES === "1";
export function assertNodeWritesEnabled(): void {
	if (!explicitDataDir && !allowSharedWrites) {
		throw new Error("Node preview writes are disabled for the shared home data directory; set AETHER_DIR to an isolated directory, or explicitly set AETHER_NODE_ALLOW_SHARED_WRITES=1");
	}
}

const explicitDatabasePath = process.env.AETHER_DB_PATH ?? process.env.OPENPI_DB_PATH;
const defaultDatabasePath = join(dataDir, "aether.db");
const legacyDatabasePath = join(dataDir, "openpi.db");
export const databasePath = explicitDatabasePath
	?? (existsSync(defaultDatabasePath) || !existsSync(legacyDatabasePath) ? defaultDatabasePath : legacyDatabasePath);

export const socketPath = process.env.AETHER_SOCKET_PATH
	?? process.env.OPENPI_SOCKET_PATH
	?? join(dataDir, "aether-node.sock");

export const instancesPath = join(dataDir, "instances.json");
