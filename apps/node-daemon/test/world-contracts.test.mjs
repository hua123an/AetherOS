import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("World Model contracts reject invalid evidence before any facts, projections, or outbox rows change", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-world-contracts-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, world] = await Promise.all([import("../dist/database.js"), import("../dist/world-model-ops.js")]);
		await initializeNodeDatabase();
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			const counts = () => ["world_entities", "world_observations", "world_attribute_projection", "world_relations", "world_relation_projection", "world_identity_links", "runtime_outbox"]
				.map((table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
			const input = {
				source: "contract-test", sourceRef: "valid-observation", sourceNamespace: "repo", sourceKey: "project",
				entityType: "workspace", authorizationScope: "workspace:/project", observedAt: new Date().toISOString(),
			};
			const before = counts();
			const invalidInputs = [
				{ ...input, source: " " }, { ...input, confidence: 1.1 }, { ...input, observedAt: "yesterday" },
				{ ...input, expiresAt: input.observedAt }, { ...input, attributes: [] },
				{ ...input, attributes: { missing: undefined } }, { ...input, attributes: { invalid: Number.NaN } },
				{ ...input, attributes: { invalid: new Date() } }, { ...input, unknownField: "unexpected" },
				{ ...input, relations: [{ predicate: "contains", objectNamespace: "file", objectKey: "file", assertion: "invented" }] },
				{ ...input, relations: [{ predicate: "contains", objectNamespace: "file", objectKey: "file", objectType: " " }] },
				{ ...input, relations: [{ predicate: "contains", objectNamespace: "file", objectKey: "file", confidence: -1 }] },
			];
			for (const candidate of invalidInputs) assert.throws(() => world.recordWorldObservation(candidate));
			assert.deepEqual(counts(), before);
			world.upsertWorldRetentionPolicy({ entityType: "*", authorizationScope: "*", retentionMs: 86_400_000 });
			assert.throws(() => world.upsertWorldRetentionPolicy({ entityType: "repo*", authorizationScope: "*", retentionMs: 10 }));
			assert.throws(() => world.upsertWorldRetentionPolicy({ entityType: "*", authorizationScope: "team*:*", retentionMs: 10 }));
			const attributes = { count: 0, enabled: false, absent: null, nested: { names: ["alpha", "beta"] } };
			const accepted = world.recordWorldObservation({ ...input, attributes });
			const observation = world.listWorldObservations({ entityId: accepted.entityId })[0];
			assert.equal(Date.parse(observation.expiresAt) - Date.parse(input.observedAt), 86_400_000);
			assert.deepEqual(observation.payload.attributes, attributes);
			assert.equal(world.recordWorldObservation({ ...input, attributes }).duplicate, true);
			const beforeLink = counts();
			assert.throws(() => world.createWorldIdentityLink({ sourceNamespace: "repo", sourceKey: "alias", entityId: accepted.entityId, confidence: 2 }));
			assert.deepEqual(counts(), beforeLink);
		} finally { db.close(); }
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
