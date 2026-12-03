import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";

function sessionJsonl(prompt, toolResults) {
	const lines = [
		JSON.stringify({ type: "message", message: { role: "user", content: prompt } }),
		...toolResults.map((item) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "toolResult",
					toolName: item.tool,
					isError: item.isError === true,
					content: [{ type: "text", text: item.text }],
				},
			}),
		),
	];
	return `${lines.join("\n")}\n`;
}

test("Dream-RSI replays sessions, computes contextual betas & insights, enforces cooldown, and applies contextual thresholds at runtime", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-jev-dreamer-test-"));
	const dataDir = join(isolated, "data");
	const sessionsDir = join(dataDir, "sessions");
	process.env.AETHER_DIR = dataDir;
	try {
		vi.resetModules();
		await mkdir(sessionsDir, { recursive: true });
		await writeFile(
			join(sessionsDir, "fix-session.jsonl"),
			sessionJsonl("帮我修复这个报错 bug", [
				{ tool: "bash", isError: true, text: "TypeError: cannot read property" },
				{ tool: "bash", isError: true, text: "Permission denied" },
				{ tool: "edit", isError: false, text: "1 file changed, 4 insertions(+)" },
				{ tool: "bash", isError: false, text: "12 passed, all checks passed" },
			]),
		);
		await writeFile(
			join(sessionsDir, "refactor-session.jsonl"),
			sessionJsonl("请帮我重构这个模块的架构", [
				{ tool: "read", isError: false, text: "module content" },
				{ tool: "grep", isError: false, text: "matches found" },
				{ tool: "edit", isError: false, text: "3 files changed, 45 insertions(+)" },
				{ tool: "bash", isError: false, text: "Build succeeded" },
			]),
		);

		const [dreamer, runtime] = await Promise.all([
			import("../dist/jev-dreamer.js"),
			import("../dist/jev-runtime.js"),
		]);

		assert.equal(dreamer.inferDreamContext("修复一个 crash 报错"), "quick_fix");
		assert.equal(dreamer.inferDreamContext("重构整个路由架构"), "refactor");
		assert.equal(dreamer.inferDreamContext("调研并对比两个方案"), "exploration");
		assert.equal(dreamer.inferDreamContext("你好"), "general");

		const first = await dreamer.triggerJevDreaming();
		assert.equal(first.status, "success");
		assert.equal(first.sessions_evaluated, 2);
		assert.ok(typeof first.optimal_beta === "number");
		assert.ok(typeof first.contextual_betas.quick_fix === "number");
		assert.ok(typeof first.contextual_betas.refactor === "number");
		assert.ok(first.insights && Array.isArray(first.insights.highFailureTools));
		assert.ok(first.insights.highFailureTools.some((t) => t.tool === "bash"));

		// Immediate second call respects cooldown
		const skipped = await dreamer.triggerJevDreaming();
		assert.equal(skipped.status, "skipped");
		assert.equal(skipped.reason, "cooldown_active");

		// Write explicit contextual betas to verify contextual runtime resolution & LoopBreaker behavior
		await writeFile(
			join(dataDir, "jev_dream_state.json"),
			JSON.stringify({
				version: 1,
				optimalBeta: 0.5,
				contextualBetas: { quick_fix: 0.15, refactor: 0.85 },
				lastMetrics: null,
				lastDreamTimeMs: Date.now(),
			}),
		);

		const fixPolicy = await dreamer.resolveDreamPolicy("帮我排查这个 bug 报错");
		assert.equal(fixPolicy.context, "quick_fix");
		assert.equal(fixPolicy.source, "contextual");
		assert.equal(fixPolicy.loopBreakerThreshold, 2);

		const refactorPolicy = await dreamer.resolveDreamPolicy("重构一下核心模块");
		assert.equal(refactorPolicy.context, "refactor");
		assert.equal(refactorPolicy.source, "contextual");
		assert.equal(refactorPolicy.loopBreakerThreshold, 4);

		// Verify wrapJevTools applies quick_fix threshold (2) vs refactor threshold (4)
		const failingTool = {
			name: "bash",
			execute: async () => ({ content: [{ type: "text", text: "error: failed" }], isError: true }),
		};
		const [fixWrapped] = await runtime.wrapJevTools([failingTool], "sess-fix", undefined, "修复 bug");
		const fix1 = await fixWrapped.execute("1", { command: "npm test" });
		assert.notEqual(fix1.terminate, true);
		const fix2 = await fixWrapped.execute("2", { command: "npm test" });
		assert.equal(fix2.terminate, true);

		const [refWrapped] = await runtime.wrapJevTools([failingTool], "sess-ref", undefined, "重构架构");
		const ref1 = await refWrapped.execute("1", { command: "npm test" });
		const ref2 = await refWrapped.execute("2", { command: "npm test" });
		assert.notEqual(ref1.terminate, true);
		assert.notEqual(ref2.terminate, true);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("startJevDreamScheduler respects busy and kill-switch guards before dreaming when idle", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-jev-scheduler-test-"));
	const dataDir = join(isolated, "data");
	const sessionsDir = join(dataDir, "sessions");
	process.env.AETHER_DIR = dataDir;
	try {
		vi.resetModules();
		await mkdir(sessionsDir, { recursive: true });
		await writeFile(
			join(sessionsDir, "idle-session.jsonl"),
			sessionJsonl("fix failing test", [
				{ tool: "bash", isError: true, text: "fail 1" },
				{ tool: "edit", isError: false, text: "1 file changed, 2 insertions(+)" },
				{ tool: "bash", isError: false, text: "5 passed" },
			]),
		);

		const dreamer = await import("../dist/jev-dreamer.js");
		let idle = false;
		let blocked = true;
		const stop = dreamer.startJevDreamScheduler({
			isIdle: () => idle,
			isBlocked: () => blocked,
			intervalMs: 100,
		});
		try {
			await new Promise((r) => setTimeout(r, 220));
			const whileBlocked = await dreamer.getJevDreamerStatus();
			assert.equal(whileBlocked.last_dream_time_ms, null);
			assert.equal(whileBlocked.auto_scheduler.enabled, true);

			idle = true;
			blocked = false;
			await new Promise((r) => setTimeout(r, 260));
			const afterIdle = await dreamer.getJevDreamerStatus();
			assert.ok(typeof afterIdle.last_dream_time_ms === "number");
			const stateFile = JSON.parse(await readFile(join(dataDir, "jev_dream_state.json"), "utf8"));
			assert.equal(stateFile.version, 1);
		} finally {
			stop();
		}
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
