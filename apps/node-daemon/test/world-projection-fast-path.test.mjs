import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

/**
 * `world_attribute_projection` holds the newest observation per attribute and is maintained by every
 * write, so a scoped read can answer from it instead of re-expanding `json_each` over the entity's
 * whole history. The per-minute system-memory sensor had left ~11k rows and every turn paid ~600ms
 * to read six attributes.
 *
 * These tests pin the two things that must stay true: the projection path returns the same facts as
 * the full scan, and an entity without projections (legacy data) still falls back to the scan.
 */
test("scoped world reads answer from the projection and fall back for legacy entities", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-world-projection-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await mkdir(join(isolated, "workspace"), { recursive: true });
		const cwd = await realpath(join(isolated, "workspace"));
		const [{ initializeNodeDatabase }, world, paths] = await Promise.all([
			import("../dist/database.js"), import("../dist/world-model-ops.js"), import("../dist/paths.js"),
		]);
		await initializeNodeDatabase();
		const scope = `local_workspace:${cwd}`;
		const base = {
			source: "projection-test", sourceRef: "workspace", sourceNamespace: "workspace_path",
			sourceKey: cwd, entityType: "workspace", authorizationScope: scope,
		};
		world.recordWorldObservation({ ...base, sourceRef: "workspace-1", observedAt: new Date(Date.now() - 3_000).toISOString(), attributes: { branch: "first", changedFileCount: 1 } });
		world.recordWorldObservation({ ...base, sourceRef: "workspace-2", observedAt: new Date(Date.now() - 2_000).toISOString(), attributes: { branch: "second" } });
		const entityId = world.worldEntityIdFor("workspace_path", cwd);

		const projected = world.getScopedWorldAttributes(entityId, [scope]);
		assert.equal(projected.find((item) => item.attribute === "branch").value, "second", "the newest in-scope evidence wins");
		assert.equal(projected.find((item) => item.attribute === "changedFileCount").value, 1, "attributes only present in older observations are still returned");

		// A newer observation from a scope the caller may not read must not leak through the projection.
		world.recordWorldObservation({ ...base, sourceRef: "foreign", authorizationScope: `local_workspace:${isolated}/elsewhere`, observedAt: new Date().toISOString(), attributes: { branch: "FOREIGN" } });
		assert.equal(world.getScopedWorldAttributes(entityId, [scope]).find((item) => item.attribute === "branch").value, "second");

		// Legacy data without a projection row for the entity must still use the scoped scan.
		const db = new DatabaseSync(paths.databasePath);
		try { db.prepare("DELETE FROM world_attribute_projection WHERE entity_id=?").run(entityId); } finally { db.close(); }
		const legacy = world.getScopedWorldAttributes(entityId, [scope]);
		assert.equal(legacy.find((item) => item.attribute === "branch").value, "second", "the scan still answers when a projection is missing");
		assert.equal(legacy.find((item) => item.attribute === "changedFileCount").value, 1);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
