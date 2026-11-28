import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function parse(relativePath: string) {
	const path = resolve(process.cwd(), relativePath);
	return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
}

function caseNames(source: ts.SourceFile) {
	const names = new Set<string>();
	function visit(node: ts.Node) {
		if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) names.add(node.expression.text);
		ts.forEachChild(node, visit);
	}
	visit(source);
	return names;
}

describe("Agent OS IPC contracts", () => {
	const calls = new Set<string>();
	function visit(node: ts.Node) {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "call") {
			const channel = node.arguments[0];
				if (channel && ts.isStringLiteral(channel) && /^(security_records$|revoke_capability_grant$|clear_remembered_tool_approvals$|world_|list_runtime_events$|runtime_trigger_|list_gateway_executions$|get_mcp_config$|save_mcp_config$)/.test(channel.text)) calls.add(channel.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(parse("web/api.ts"));
	it("forwards every Agent OS frontend operation through Electron", () => {
		const electron = caseNames(parse("electron/main.ts"));
		expect(calls.size).toBeGreaterThanOrEqual(19);
		expect([...calls].filter((name) => !electron.has(name))).toEqual([]);
	});
	it("implements every exposed Agent OS operation in the Node daemon", () => {
		const daemon = caseNames(parse("../node-daemon/src/index.ts"));
		expect([...calls].filter((name) => !daemon.has(name))).toEqual([]);
	});
	it("bridges task, emergency stop, and Swarm operations", () => {
		const desktop = caseNames(parse("electron/main.ts"));
		const daemon = caseNames(parse("../node-daemon/src/index.ts"));
		for (const name of [
			"task_run_events", "set_global_kill_switch", "swarm_adopt", "swarm_discard",
			"swarm_activity", "swarm_worktrees", "swarm_adoptions",
			"list_superagent_worker_profiles", "save_superagent_worker_profiles",
		]) {
			expect(desktop.has(name), `Electron IPC: ${name}`).toBe(true);
			expect(daemon.has(name), `daemon IPC: ${name}`).toBe(true);
		}
	});
	it("queues requests behind the complete daemon restart", () => {
		const electron = parse("electron/main.ts").getText();
		const restart = electron.slice(electron.indexOf('if (channel === "restart_daemon")'), electron.indexOf("await daemonReady;\n\tconst sessionId"));
		expect(restart).toContain("daemonReady = daemonReady.catch(() => undefined).then(async () => {");
		expect(restart.indexOf("daemonReady =")).toBeLessThan(restart.indexOf("await stopDaemon()"));
	});
	it("handles daemon lifecycle, speech recognition, and media forwarding in Electron", () => {
		const electronSource = parse("electron/main.ts");
		const electronText = electronSource.getText();
		const cases = caseNames(electronSource);

		expect(electronText).toContain('if (channel === "start_daemon")');
		expect(electronText).toContain('if (channel === "stop_daemon")');
		expect(electronText).toContain('if (channel === "restart_daemon")');

		for (const channel of [
			"start_speech_recognition",
			"stop_speech_recognition",
			"get_media_capabilities",
			"generate_image",
			"create_video",
			"get_video",
		]) {
			expect(cases.has(channel)).toBe(true);
		}

		const mediaBlock = electronText.slice(
			electronText.indexOf('case "get_media_capabilities":'),
			electronText.indexOf('case "start_speech_recognition":'),
		);
		expect(mediaBlock).toContain("appOp(channel");
		expect(mediaBlock).not.toContain("throw new Error");

		const speechBlock = electronText.slice(
			electronText.indexOf('case "start_speech_recognition":'),
			electronText.indexOf('case "cloud_set_auth":'),
		);
		expect(speechBlock).toContain("return false;");
	});
	it("forwards retry_last_turn from web/api.ts through Electron to daemon rpc('retry')", () => {
		const apiText = parse("web/api.ts").getText();
		const electronSource = parse("electron/main.ts");
		const electronText = electronSource.getText();
		const cases = caseNames(electronSource);

		expect(apiText).toContain('call<RetryLastTurnReply>("retry_last_turn", input, 1)');
		expect(cases.has("retry_last_turn")).toBe(true);
		const retryBlock = electronText.slice(
			electronText.indexOf('case "retry_last_turn":'),
			electronText.indexOf('case "abort_conversation":'),
		);
		expect(retryBlock).toContain('rpc("retry"');
		expect(retryBlock).toContain("submissionId");
		expect(retryBlock).toContain("targetEntryId");
	});
	it("forwards Native Mem Engine operations across web/api.ts, Electron, and Node daemon", () => {
		const apiText = parse("web/api.ts").getText();
		const electronCases = caseNames(parse("electron/main.ts"));
		const daemonCases = caseNames(parse("../node-daemon/src/index.ts"));
		for (const channel of [
			"get_memory_graph",
			"delete_memory_edge",
			"run_memory_sleep_consolidation",
			"record_proactive_habit_memory",
			"prune_synthesized_skills",
			"delete_memory_skill",
		]) {
			expect(apiText).toContain(`"${channel}"`);
			expect(electronCases.has(channel)).toBe(true);
			expect(daemonCases.has(channel)).toBe(true);
		}
	});
	it("forwards MCP, Skills, Plugins, and Marketplace operations across web/api.ts, Electron, and Node daemon", () => {
		const apiText = parse("web/api.ts").getText();
		const electronCases = caseNames(parse("electron/main.ts"));
		const daemonCases = caseNames(parse("../node-daemon/src/index.ts"));
		for (const channel of [
			"list_mcp_servers",
			"upsert_mcp_server",
			"delete_mcp_server",
			"toggle_mcp_server",
			"test_mcp_server",
			"read_skill_content",
			"set_skill_enabled",
			"import_skill_from_url",
			"set_package_enabled",
			"set_extension_enabled",
			"fetch_marketplace_repo",
			"get_marketplace_repos",
			"save_marketplace_repos",
		]) {
			expect(apiText).toContain(`"${channel}"`);
			expect(electronCases.has(channel)).toBe(true);
			expect(daemonCases.has(channel)).toBe(true);
		}
	});
});
