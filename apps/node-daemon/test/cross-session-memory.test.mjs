import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

async function loadIsolatedModules(dataDir) {
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_DB_PATH = join(dataDir, "aether.db");
	process.env.AETHER_NODE_ALLOW_SHARED_WRITES = "1";
	const database = await import("../dist/database.js");
	const sessions = await import("../dist/sessions.js");
	const journal = await import("../dist/journal.js");
	const recall = await import("../dist/session-recall.js");
	const memoryOps = await import("../dist/memory-ops.js");
	const memEngine = await import("../dist/mem-engine.js");
	return { database, sessions, journal, recall, memoryOps, memEngine };
}

test("cross-session list/search/read, cross-workspace memory recall, and all 5 memory quality fixes", async () => {
	const root = await mkdtemp(join(tmpdir(), "aether-cross-session-"));
	const prevDir = process.env.AETHER_DIR;
	const prevDb = process.env.AETHER_DB_PATH;
	const wsA = join(root, "ws-alpha");
	const wsB = join(root, "ws-beta");
	await mkdir(wsA, { recursive: true });
	await mkdir(wsB, { recursive: true });
	await writeFile(join(root, "profile.json"), JSON.stringify({ nickname: "Jane" }), "utf8");

	try {
		const { database, sessions, journal, recall, memoryOps, memEngine } = await loadIsolatedModules(root);
		await database.initializeNodeDatabase();

		// 1. Create two real sessions across different workspaces + one ephemeral swarm session
		const sTesla = await sessions.createSession({ cwd: wsA, mode: "chat", name: "特斯拉世界模型渲染架构" });
		const sBike = await sessions.createSession({ cwd: wsB, mode: "chat", name: "鹈鹕骑自行车动画" });
		const sSwarm = await sessions.createSession({ cwd: wsA, mode: "chat", name: "swarm · worker-1", ephemeral: true });

		for (const msg of [
			{
				role: "user",
				content: "<ambient_desktop_context>前台应用: 微信</ambient_desktop_context>\n特斯拉端到端世界模型渲染真实界面的核心原理是什么？",
				timestamp: Date.now() - 5000,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "核心是通过多视角视觉编码器构建 BEV 占据网络，再用神经渲染解码器实时生成驾驶场景。" }],
				timestamp: Date.now() - 4000,
			},
			{
				role: "user",
				content: "那在 Web 前端用 WebGL 怎么轻量复现？",
				timestamp: Date.now() - 3000,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "可以用 Three.js 配合实例化网格与轻量着色器模拟实时占用体素渲染。" }],
				timestamp: Date.now() - 2000,
			},
		]) {
			await journal.appendAgentMessage(sTesla.sessionId, msg);
		}

		for (const msg of [
			{ role: "user", content: "帮我写一个鹈鹕骑自行车的 Canvas 动画", timestamp: Date.now() - 1000 },
			{ role: "assistant", content: [{ type: "text", text: "已生成 pelican-bike/index.html，支持逐帧蹬腿和滚动背景。" }], timestamp: Date.now() },
		]) {
			await journal.appendAgentMessage(sBike.sessionId, msg);
		}

		await journal.appendAgentMessage(sSwarm.sessionId, { role: "user", content: "ephemeral internal worker prompt", timestamp: Date.now() });

		// listReadableSessions excludes current session and ephemeral swarm session
		const listed = await recall.listReadableSessions({ currentSessionId: sBike.sessionId, cwd: wsB });
		assert.equal(listed.length, 1);
		assert.equal(listed[0]?.sessionId, sTesla.sessionId);

		// searchCrossSessions finds sTesla from sBike across workspaces & strips ambient XML noise
		const hits = await recall.searchCrossSessions({
			query: "特斯拉世界模型 BEV 占据网络",
			currentSessionId: sBike.sessionId,
			cwd: wsB,
		});
		assert.ok(hits.length >= 1);
		assert.equal(hits[0]?.sessionId, sTesla.sessionId);
		assert.ok(!hits[0]?.snippet.includes("<ambient_desktop_context>"));

		// readCrossSession supports forward pagination and rejects ephemeral sessions
		const page1 = await recall.readCrossSession({ sessionId: sTesla.sessionId, offset: 0, limit: 2, fromEnd: false });
		assert.equal(page1.totalTurns, 4);
		assert.equal(page1.returnedTurns, 2);
		assert.equal(page1.hasMore, true);
		assert.equal(page1.nextOffset, 2);
		assert.ok(!page1.turns[0]?.text.includes("<ambient_desktop_context>"));

		const tail = await recall.readCrossSession({ sessionId: sTesla.sessionId, limit: 2, fromEnd: true });
		assert.equal(tail.offset, 2);
		assert.match(tail.turns[1]?.text ?? "", /Three\.js/);

		await assert.rejects(() => recall.readCrossSession({ sessionId: sSwarm.sessionId }), /临时子任务会话/);

		// formatRecentSessionsIndex surfaces session titles & IDs cleanly
		const idxText = await recall.formatRecentSessionsIndex(sBike.sessionId, wsB, 5);
		assert.match(idxText, /特斯拉世界模型渲染架构/);
		assert.ok(idxText.includes(sTesla.sessionId));

		// 1b. readCrossSession with fromEnd:true preserves the NEWEST turns under tight maxChars (never drops tail!)
		const sLong = await sessions.createSession({ cwd: wsA, mode: "chat", name: "超长技术排查" });
		for (let t = 0; t < 12; t += 1) {
			await journal.appendAgentMessage(sLong.sessionId, {
				role: t % 2 === 0 ? "user" : "assistant",
				content: `第${t}轮讨论内容：${"细节填充".repeat(90)} MARKER_TURN_${t}`,
				timestamp: Date.now() - (12 - t) * 1000,
			});
		}
		const longTail = await recall.readCrossSession({ sessionId: sLong.sessionId, limit: 12, fromEnd: true, maxChars: 1_200 });
		assert.ok(longTail.turns.some((turn) => turn.text.includes("MARKER_TURN_11")), "fromEnd:true must retain the newest turn #11");
		assert.ok(longTail.offset > 0, "older turns should be skipped first when budget is exceeded");

		// Unique 8-char prefix resolution works too
		const prefixRead = await recall.readCrossSession({ sessionId: sTesla.sessionId.slice(0, 8), limit: 4 });
		assert.equal(prefixRead.sessionId, sTesla.sessionId);

		// 1c. Deterministic @-referenced session pre-reading via buildRuntimeContextAsync (both XML tag & inline syntax)
		const contextBuilder = await import("../dist/context-builder.js");
		const xmlPrompt = `请先读取我引用的历史会话内容。\n\n<aether-session-refs>\n<session id="${sTesla.sessionId}" title="特斯拉世界模型渲染架构" />\n</aether-session-refs>`;
		const extractedXml = recall.extractReferencedSessionIds(xmlPrompt);
		assert.equal(extractedXml.length, 1);
		assert.equal(extractedXml[0]?.sessionId, sTesla.sessionId);

		const inlinePrompt = `@会话「特斯拉世界模型渲染架构」(sessionId:${sTesla.sessionId})`;
		assert.equal(recall.extractReferencedSessionIds(inlinePrompt)[0]?.sessionId, sTesla.sessionId);

		// Pre-loaded context MUST contain actual historical transcript even with a large MEMORY.md
		await writeFile(join(root, "memories", "MEMORY.md"), `# 长期记忆\n${"- 历史摘要条目\n".repeat(300)}`, "utf8").catch(async () => {
			await mkdir(join(root, "memories"), { recursive: true });
			await writeFile(join(root, "memories", "MEMORY.md"), `# 长期记忆\n${"- 历史摘要条目\n".repeat(300)}`, "utf8");
		});
		const preloadedRuntimeCtx = await contextBuilder.buildRuntimeContextAsync(wsB, xmlPrompt, undefined, sBike.sessionId);
		assert.match(preloadedRuntimeCtx, /PRE-LOADED @-REFERENCED HISTORICAL CONVERSATION/);
		assert.match(preloadedRuntimeCtx, /BEV 占据网络/);
		assert.match(preloadedRuntimeCtx, /Three\.js/);
		assert.equal(preloadedRuntimeCtx.split("</aether_runtime_context>").length - 1, 1);

		// Long referenced session includes BOTH Turn 0 opening AND latest Turn 11!
		const longRefCtx = await contextBuilder.buildRuntimeContextAsync(
			wsB,
			`@会话「超长技术排查」(sessionId:${sLong.sessionId}) 总结进展`,
			undefined,
			sBike.sessionId,
		);
		assert.match(longRefCtx, /MARKER_TURN_0/, "long referenced session should retain opening turn");
		assert.match(longRefCtx, /MARKER_TURN_11/, "long referenced session should retain newest turn");

		// deriveSessionTitleFromPrompt strips <aether-session-refs> and /swarm slash prefixes cleanly
		assert.equal(sessions.deriveSessionTitleFromPrompt(xmlPrompt), "延续：特斯拉世界模型渲染架构");
		assert.equal(sessions.deriveSessionTitleFromPrompt("/swarm  去获取一下全网最新的 ai 资讯"), "去获取一下全网最新的 ai 资讯");
		assert.equal(memoryOps.cleanMemoryDigestText("普通内容 <ambient_desktop_context>未闭合截断尾巴"), "普通内容");

		// 1d. pruneOrphanSwarmArtifacts removes orphan swarm boards & stale member markers while keeping live sessions
		const swarmOps = await import("../dist/swarm-ops.js");
		const orphanCoordId = "00000000-0000-0000-0000-deadbeef0001";
		const orphanWorkerId = "00000000-0000-0000-0000-deadbeef0002";
		await mkdir(join(root, "swarm", orphanCoordId), { recursive: true });
		await writeFile(join(root, "swarm", orphanCoordId, "board.jsonl"), '{"seq":1}\n', "utf8");
		await mkdir(join(root, "swarm", sTesla.sessionId), { recursive: true });
		await writeFile(join(root, "swarm", sTesla.sessionId, "board.jsonl"), '{"seq":1}\n', "utf8");
		await mkdir(join(root, "swarm", "members"), { recursive: true });
		await writeFile(join(root, "swarm", "members", `${orphanWorkerId}.json`), JSON.stringify({ coordinator: orphanCoordId, name: "old" }), "utf8");
		const swarmPrune = await swarmOps.pruneOrphanSwarmArtifacts({ minAgeMs: 0 });
		assert.equal(swarmPrune.removedSwarms, 1);
		assert.equal(swarmPrune.removedMemberMarkers, 1);
		const liveBoardAfterPrune = await readFile(join(root, "swarm", sTesla.sessionId, "board.jsonl"), "utf8");
		assert.match(liveBoardAfterPrune, /"seq":1/);

		// 2. Cross-workspace memory_entries recall + clean MEMORY.md digest without XML/chatter
		await memoryOps.recordConversationMemory({
			sessionId: sTesla.sessionId,
			cwd: wsA,
			userPrompt: "<ambient_desktop_context>前台应用: 微信</ambient_desktop_context> 特斯拉世界模型渲染方案对比与实现路径分析",
			assistantAnswer: "Darling，这个我来给你拆解清楚。\n采用 BEV 占据网络 + Three.js 轻量着色器实现本地演示。\n验证帧率稳定 60fps。",
		});
		const handbook = memoryOps.readMemoryHandbook();
		assert.ok(!handbook.includes("<ambient_desktop_context>"));
		assert.ok(!handbook.includes("Darling，"));
		assert.match(handbook, /特斯拉世界模型/);

		// From wsB, cross-workspace selectContextMemories & recallContextMemory must find wsA digest!
		const crossHits = memoryOps.selectContextMemories(wsB, "BEV 占据网络 Three.js", 6, undefined, { crossWorkspace: true });
		assert.ok(crossHits.some((h) => h.content.includes("BEV 占据网络")));
		const crossRef = crossHits.find((h) => h.content.includes("BEV 占据网络"));
		const recalledPage = memoryOps.recallContextMemory(wsB, "BEV 占据网络 Three.js", crossRef.id, 0, 2000, undefined, undefined, crossRef);
		assert.ok(recalledPage && recalledPage.content.includes("Three.js"));

		// 3. Self-entity aliasing ("Jane" -> "用户"), edge memory_id linkage, and sleep consolidation merge
		const db = new DatabaseSync(join(root, "aether.db"));
		try {
			const nowIso = new Date().toISOString();
			db.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, tags, related_entities)
				VALUES('pm-profile', 'profile', '用户称谓: Jane | 全栈工程师', 'profile', 1.0, 1.0, 1, ?, ?, '[]', '[]')`).run(nowIso, nowIso);
			// Seed legacy split "Jane" entity & edge with NULL memory_id
			db.prepare("INSERT INTO memory_entities(id, name, normalized_name, entity_type, summary, mention_count, first_seen_at, last_seen_at) VALUES('ent-jane', 'Jane', 'jane', 'person', '', 3, ?, ?)").run(nowIso, nowIso);
			db.prepare("INSERT INTO memory_entities(id, name, normalized_name, entity_type, summary, mention_count, first_seen_at, last_seen_at) VALUES('ent-tool', 'Three.js', 'three.js', 'tool', '', 1, ?, ?)").run(nowIso, nowIso);
			db.prepare("INSERT INTO memory_edges(id, source_entity_id, relation, target_entity_id, memory_id, confidence, valid_from, valid_to, created_at, updated_at) VALUES('edge-split', 'ent-jane', '使用', 'ent-tool', NULL, 0.9, ?, NULL, ?, ?)").run(nowIso, nowIso, nowIso);
		} finally {
			db.close();
		}

		// applyMemEngineDecision normalizes "Jane" -> "用户" AND attaches memory_id automatically
		memEngine.applyMemEngineDecision(
			{
				operations: [
					{ action: "ADD", category: "preference", content: "偏好使用 Vite 7 与 TypeScript 构建桌面前端", confidence: 0.9, importance: 0.85, tags: ["vite"], relatedEntities: ["Vite"] },
				],
				relations: [
					{ source: "Jane", sourceType: "person", relation: "偏好", target: "Vite", targetType: "tool", confidence: 0.92, supersedeRelation: false },
				],
			},
			{ sessionId: sTesla.sessionId },
		);

		// Sleep consolidation merges legacy split "ent-jane" into canonical "用户"
		const sleepReport = memEngine.runMemorySleepConsolidation();
		assert.ok(sleepReport.graphCleaned >= 1);

		const dbCheck = new DatabaseSync(join(root, "aether.db"));
		try {
			const janeRow = dbCheck.prepare("SELECT id FROM memory_entities WHERE normalized_name = 'jane'").get();
			assert.equal(janeRow, undefined, "Legacy split 'jane' entity should be unified into '用户'");
			const userEdges = dbCheck.prepare(`
				SELECT e.relation, t.name AS target, e.memory_id AS memId
				FROM memory_edges e
				JOIN memory_entities s ON s.id = e.source_entity_id
				JOIN memory_entities t ON t.id = e.target_entity_id
				WHERE s.normalized_name = '用户' AND e.valid_to IS NULL
			`).all();
			assert.ok(userEdges.some((e) => e.target === "Three.js"));
			assert.ok(userEdges.some((e) => e.target === "Vite" && Boolean(e.memId)));
		} finally {
			dbCheck.close();
		}

		// queryMemoryGraph expands unified "用户" hub when querying "Jane"
		const graphByNick = memEngine.queryMemoryGraph("Jane 平时用什么框架？", 8);
		assert.ok(graphByNick.edges.some((e) => e.targetName === "Vite" || e.targetName === "Three.js"));

		// 4. touchRecalledMemories enforces 15-min cooldown (second immediate call must NOT double-increment!)
		memEngine.touchRecalledMemories(["pm-profile"]);
		memEngine.touchRecalledMemories(["pm-profile"]);
		const dbTouch = new DatabaseSync(join(root, "aether.db"));
		try {
			const row = dbTouch.prepare("SELECT access_count FROM personal_memories WHERE id = 'pm-profile'").get();
			assert.equal(Number(row.access_count), 2, "Cooldown must prevent immediate double-increment");
		} finally {
			dbTouch.close();
		}

		// 5. pruneStaleRolloutSummaries bounds old rollout markdown files
		const rolloutsDir = join(root, "memories", "rollout_summaries");
		await mkdir(rolloutsDir, { recursive: true });
		for (let i = 0; i < 25; i += 1) {
			const day = String((i % 28) + 1).padStart(2, "0");
			await writeFile(join(rolloutsDir, `2025-01-${day}-hash-${String(i).padStart(2, "0")}.md`), "# old", "utf8");
		}
		const pruneRes = await memoryOps.pruneStaleRolloutSummaries(rolloutsDir, { maxKeep: 20, minAgeDays: 14 });
		assert.ok(pruneRes.removed >= 5);
		assert.equal(pruneRes.kept, 20);

		const mdText = await readFile(join(root, "memories", "MEMORY.md"), "utf8");
		assert.ok(!mdText.includes("<ambient_desktop_context>"));
	} finally {
		if (prevDir === undefined) delete process.env.AETHER_DIR;
		else process.env.AETHER_DIR = prevDir;
		if (prevDb === undefined) delete process.env.AETHER_DB_PATH;
		else process.env.AETHER_DB_PATH = prevDb;
		await rm(root, { recursive: true, force: true });
	}
});
