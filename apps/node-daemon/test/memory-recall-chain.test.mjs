import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("memory recall finds long-body matches, preserves Unicode, and rejects a changed revision through the Pi tool", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-recall-chain-"));
	process.env.AETHER_DIR = join(isolated, "data");
	const cwd = join(isolated, "workspace");
	let created;
	try {
		await mkdir(cwd);
		await mkdir(join(process.env.AETHER_DIR, "agent"), { recursive: true });
		await writeFile(join(process.env.AETHER_DIR, "agent", "models.json"), JSON.stringify({ providers: {
			mock: { name: "Mock", baseUrl: "http://127.0.0.1:1/v1", apiKey: "test-only", models: [{ id: "recall-model" }] },
		} }));
		const [{ initializeNodeDatabase }, memory, storage, security, pi] = await Promise.all([
			import("../dist/database.js"), import("../dist/memory-ops.js"), import("../dist/storage.js"),
			import("../dist/authorization-ops.js"), import("../dist/agent/pi.js"),
		]);
		await initializeNodeDatabase();
		const body = `${"text ".repeat(3000)}recalltarget 🧠 final evidence`;
		memory.writeMemoryEntry({ cwd, type: "note", key: "long-memory", value: "summary", body });
		const personalContent = `${"a".repeat(3999)}🧠${"b".repeat(10000)}recalltarget`;
		storage.upsertPersonalMemory({ id: "personal-long", category: "note", content: personalContent });
		const selected = memory.selectContextMemories(cwd, "recalltarget");
		assert.equal(selected.length, 2, "matches after the inline selection preview remain discoverable");
		const project = selected.find((entry) => entry.source === "project_memory");
		assert.ok(project.totalChars > project.content.length);
		assert.equal(memory.recallContextMemory(join(isolated, "other"), "recalltarget", project.id), undefined);
		for (const reference of selected) {
			let offset = 0;
			let restored = "";
			for (;;) {
				const page = memory.recallContextMemory(cwd, "recalltarget", reference.id, offset, 4000, reference.version);
				assert.equal(page.version, reference.version);
				assert.equal(page.content.isWellFormed(), true);
				restored += page.content;
				if (page.nextOffset === null) break;
				assert.ok(page.nextOffset > offset);
				offset = page.nextOffset;
			}
			assert.equal(restored, reference.source === "project_memory" ? `long-memory\nsummary\n${body}` : personalContent);
		}
		const first = memory.recallContextMemory(cwd, "recalltarget", "personal-long");
		assert.equal(first.nextOffset, 3999);
		assert.equal(memory.recallContextMemory(cwd, "recalltarget", "personal-long", 3999, 1).content, "🧠");
		assert.throws(() => memory.recallContextMemory(cwd, "recalltarget", "personal-long", 4000), /splits a Unicode/);
		const mandateId = await security.beginExecutionMandate({ cwd, source: "recall-test", objective: "recalltarget", codingMode: false });
		created = await pi.createPiSession({ cwd, contextQuery: "recalltarget", mandateId, extensionsEnabled: false, model: { providerId: "mock", modelId: "recall-model" } });
		const tool = created.session.getToolDefinition("memory_recall");
		assert.ok(tool);
		const result = await tool.execute("recall-page", { referenceId: project.id, offset: 0, version: project.version });
		assert.equal(JSON.parse(result.content[0].text).version, project.version);
		memory.writeMemoryEntry({ cwd, type: "note", key: "long-memory", value: "updated summary", body });
		const changed = await tool.execute("stale-page", { referenceId: project.id, offset: 4000, version: project.version });
		assert.equal(changed.isError, true);
		assert.match(changed.content[0].text, /Memory reference changed/);
		const legacyContinuation = await tool.execute("legacy-stale-page", { referenceId: project.id, offset: 4000 });
		assert.equal(legacyContinuation.isError, true, "offset-only continuations retain the first page version inside the Pi session");
		assert.match(legacyContinuation.content[0].text, /Memory reference changed/);
		const refreshed = await tool.execute("restart-recall", { referenceId: project.id, offset: 0 });
		assert.notEqual(JSON.parse(refreshed.content[0].text).version, project.version);
		security.closeExecutionMandate(mandateId, "completed");
	} finally {
		created?.session.dispose();
		created?.disposeExtensions();
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
