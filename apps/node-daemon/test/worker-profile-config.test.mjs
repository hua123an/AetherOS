import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("worker profiles customize identity while keeping host execution policy fixed", async () => {
	const root = await mkdtemp(join(tmpdir(), "aether-worker-profiles-"));
	process.env.AETHER_DIR = join(root, "data");
	try {
		const { getConfiguredWorkerProfile, getConfiguredWorkerProfiles, saveWorkerProfileIdentities } = await import("../dist/worker-profile-config.js");
		const saved = await saveWorkerProfileIdentities({
			coding: { label: "Builder", instruction: "Implement the requested project changes." },
			review: { label: "Auditor", instruction: "Inspect the project and report defects." },
		});
		assert.deepEqual(saved.map(({ id, label }) => ({ id, label })), [
			{ id: "coding", label: "Builder" },
			{ id: "review", label: "Auditor" },
		]);
		const profile = await getConfiguredWorkerProfile("coding");
		assert.equal(profile.label, "Builder");
		assert.equal(profile.instruction, "Implement the requested project changes.");
		assert.equal(profile.codingMode, true);
		assert.equal(profile.verification, true);
		assert.equal(profile.allowExtensions, true);
		assert.equal(profile.maxIterations, 10);
		assert.equal((await getConfiguredWorkerProfile("review")).codingMode, false);
		assert.equal((await getConfiguredWorkerProfiles()).length, 2);
		const config = JSON.parse(await readFile(join(process.env.AETHER_DIR, "agent", "worker-profiles.json"), "utf8"));
		assert.deepEqual(Object.keys(config.coding).sort(), ["instruction", "label"]);
		await assert.rejects(() => saveWorkerProfileIdentities({ coding: { label: "Unsafe", instruction: "x", codingMode: true } }), /Only label and instruction/);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(root, { recursive: true, force: true });
	}
});
