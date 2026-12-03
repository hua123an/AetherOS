import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { test } from "vitest";

function openAiChunk({ toolCall, text, finishReason }) {
	const delta = toolCall
		? { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }] }
		: { role: "assistant", content: text ?? "" };
	return [
		{ id: "chatcmpl-fake-e2e", object: "chat.completion.chunk", created: 1, model: "fake-e2e-model", choices: [{ index: 0, delta, finish_reason: null }] },
		{ id: "chatcmpl-fake-e2e", object: "chat.completion.chunk", created: 1, model: "fake-e2e-model", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 64, completion_tokens: 12, total_tokens: 76 } },
	];
}

function sendStream(response, payload) {
	response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
	for (const chunk of openAiChunk(payload)) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
	response.end("data: [DONE]\n\n");
}

test("Fake GitHub PR inspection and macOS memory diagnosis run through Pi, Gateway, Mandate, and persisted Action Ledger", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-agentos-e2e-"));
	const dataDir = join(isolated, "data");
	process.env.AETHER_DIR = dataDir;
	const workspaces = {
		github: join(isolated, "github-workspace"),
		memory: join(isolated, "memory-workspace"),
	};
	const sourceData = {
		github: { number: 42, title: "Validate imported organization members", headSha: "8bd1a26", checks: ["unit: passed", "lint: passed"], changedFiles: ["src/import-members.ts", "test/import-members.test.ts"], reviewComments: ["Missing test for duplicate external IDs"] },
		memory: { pressure: "critical", freeMemoryMb: 118, compressedMemoryGb: 10.8, swapUsedGb: 4.6, topProcesses: ["Browser 5.1GB", "Electron 2.2GB"] },
	};
	const names = { github: "fake_github_get_pull_request", memory: "fake_macos_memory_pressure" };
	const reportFiles = { github: "reports/pr-42-review.md", memory: "reports/memory-pressure-diagnosis.md" };
	const calls = { github: 0, memory: 0 };
	const serverErrors = [];
	const server = createServer(async (request, response) => {
		try {
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const body = JSON.parse(raw);
			const userContent = body.messages.find((message) => message.role === "user")?.content ?? "";
			const userText = typeof userContent === "string" ? userContent : Array.isArray(userContent) ? userContent.map((block) => block.text ?? "").join(" ") : "";
			const scenario = userText.includes("memory pressure") ? "memory" : "github";
			const turn = ++calls[scenario];
			if (turn === 1) {
				const available = (body.tools ?? []).some((tool) => tool.function?.name === names[scenario]);
				if (!available) throw new Error(`fake source tool missing: ${names[scenario]}`);
				sendStream(response, { toolCall: { name: names[scenario], arguments: scenario === "github" ? { number: 42 } : {} }, finishReason: "tool_calls" });
				return;
			}
			if (turn === 2) {
				const snapshot = body.messages.findLast((message) => message.role === "tool")?.content ?? "no source snapshot";
				const report = scenario === "github"
					? `# PR 42 review\n\nReview evidence:\n${snapshot}\n\nFinding: add a duplicate external ID regression test before merge.\n`
					: `# Memory pressure diagnosis\n\nObserved telemetry:\n${snapshot}\n\nDiagnosis: memory pressure is critical; inspect the browser and Electron process footprint before restarting.\n`;
				const available = (body.tools ?? []).some((tool) => tool.function?.name === "write");
				if (!available) throw new Error("Pi coding write tool is missing from the model request");
				sendStream(response, { toolCall: { name: "write", arguments: { path: join(workspaces[scenario], reportFiles[scenario]), content: report } }, finishReason: "tool_calls" });
				return;
			}
			if (turn === 3) {
				const pluginTool = (body.tools ?? []).find((tool) => tool.function?.name.endsWith("_echo_fixture"));
				if (!pluginTool) throw new Error("isolated Pi extension tool missing from the model request");
				sendStream(response, { toolCall: { name: pluginTool.function.name, arguments: { text: `approved ${scenario} plugin invocation` } }, finishReason: "tool_calls" });
				return;
			}
			if (turn === 4) {
				const lifecycleTool = (body.tools ?? []).find((tool) => tool.function?.name.endsWith("_lifecycle_probe"));
				if (!lifecycleTool) throw new Error("isolated Pi extension lifecycle probe missing from the model request");
				sendStream(response, { toolCall: { name: lifecycleTool.function.name, arguments: {} }, finishReason: "tool_calls" });
				return;
			}
			const lastToolResult = body.messages.findLast((message) => message.role === "tool")?.content ?? "";
			if (!String(lastToolResult).includes("agent_start:1")) throw new Error("isolated Pi extension did not receive the real agent_start lifecycle event");
			sendStream(response, { text: `Completed ${reportFiles[scenario]} using the supplied ${scenario} evidence.`, finishReason: "stop" });
		} catch (error) {
			serverErrors.push(error instanceof Error ? error.message : String(error));
			response.writeHead(500, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "fake E2E provider rejected the request" } }));
		}
	});
	try {
		await mkdir(join(dataDir, "agent"), { recursive: true });
		const extensionDir = join(dataDir, "agent", "extensions");
		await mkdir(extensionDir, { recursive: true });
		await cp(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "extensions", "echo-tool.js"), join(extensionDir, "echo-tool.js"));
		const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
		await symlink(join(repositoryRoot, "node_modules"), join(extensionDir, "node_modules"), "dir");
		for (const workspace of Object.values(workspaces)) await mkdir(workspace, { recursive: true });
		await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
		const address = server.address();
		assert.ok(address && typeof address === "object");
		await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
			"aether-e2e": { name: "Local Fake Provider", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fake-only", models: [{ id: "fake-e2e-model", contextWindow: 16_000, maxTokens: 2048 }] },
		} }));
		const [{ initializeNodeDatabase }, { runPiTurn }, security] = await Promise.all([
			import("../dist/database.js"), import("../dist/agent/pi.js"), import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		const fakeTool = (scenario) => ({
			name: names[scenario], label: `Fake ${scenario} source`, description: `Return fixed ${scenario} fixture evidence for the isolated end-to-end test.`,
			promptSnippet: "Read deterministic fake source evidence",
			parameters: Type.Object(scenario === "github" ? { number: Type.Number() } : {}),
			execute: async () => ({ content: [{ type: "text", text: JSON.stringify(sourceData[scenario]) }], details: sourceData[scenario] }),
		});
		for (const scenario of ["github", "memory"]) {
			const prompt = scenario === "github"
				? "Review GitHub PR 42 using fake evidence and write a review report to reports/pr-42-review.md."
				: "Diagnose macOS memory pressure using fake memory pressure evidence and write a report to reports/memory-pressure-diagnosis.md.";
			const result = await runPiTurn({
				cwd: workspaces[scenario], prompt, model: { providerId: "aether-e2e", modelId: "fake-e2e-model" },
				tools: [fakeTool(scenario)], codingMode: true, executionSource: `fake_e2e_${scenario}`,
				...(scenario === "github" ? { workerProfileId: "coding", workerProfileName: "E2E Coding Worker" } : {}),
				requestToolApproval: async (approval) => {
					const approvalId = randomUUID();
					security.createSecurityApprovalRequest({ id: approvalId, authorizationId: approval.authorizationId, sessionId: `fake-${scenario}`, toolName: approval.toolName, prompt: approval.prompt, riskScore: approval.riskScore, expiresAt: new Date(Date.now() + 60_000).toISOString() });
					return security.finishSecurityApprovalRequest(approvalId, "approved");
				},
				budget: { maxDurationMs: 60_000, maxToolCalls: 6, maxTotalTokens: 1000, maxRepeatedToolCalls: 2 },
			});
			assert.match(result.text, new RegExp(reportFiles[scenario].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			const report = await readFile(join(workspaces[scenario], reportFiles[scenario]), "utf8");
			assert.match(report, scenario === "github" ? /duplicate external ID regression test/ : /memory pressure is critical/);
			assert.match(report, scenario === "github" ? /Missing test for duplicate external IDs/ : /compressedMemoryGb/);
		}
		const extensionCommandEvents = [];
		await runPiTurn({
			cwd: workspaces.github, prompt: "/extension-notify from-e2e",
			model: { providerId: "aether-e2e", modelId: "fake-e2e-model" },
			executionSource: "fake_e2e_extension_command", uiSessionId: "fake-extension-command-session",
			onUiRequest: (event) => extensionCommandEvents.push(event),
			requestToolApproval: async (approval) => {
				const approvalId = randomUUID();
				security.createSecurityApprovalRequest({ id: approvalId, authorizationId: approval.authorizationId, sessionId: "fake-extension-command-session", toolName: approval.toolName, prompt: approval.prompt, riskScore: approval.riskScore, expiresAt: new Date(Date.now() + 60_000).toISOString() });
				return security.finishSecurityApprovalRequest(approvalId, "approved");
			},
		});
		assert.ok(extensionCommandEvents.some((event) => event.type === "extension_ui_request" && event.message === "extension-command:from-e2e"));
		assert.deepEqual(serverErrors, []);
		assert.deepEqual(calls, { github: 5, memory: 5 });
		const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
		try {
			const ledger = db.prepare(`SELECT aa.capability,aa.action,aa.state,aa.decision_reason AS reason,aa.resource,m.source,m.state AS mandateState
				FROM action_authorizations aa JOIN execution_mandates m ON m.id=aa.mandate_id
				WHERE m.source LIKE 'fake_e2e_%' ORDER BY m.source,aa.requested_at`).all();
			assert.ok(ledger.every((row) => row.state === "succeeded" && row.mandateState === "completed"), JSON.stringify(ledger.filter((row) => row.state !== "succeeded" || row.mandateState !== "completed")));
			const sources = ["fake_e2e_github", "fake_e2e_memory", "fake_e2e_extension_command"].sort();
			for (const [capability, action] of [["memory.read", "context_lookup"], ["workspace.read", "context_world_lookup"], ["system.memory.read", "context_system_memory_lookup"]]) {
				assert.deepEqual(ledger.filter((row) => row.capability === capability && row.action === action).map((row) => row.source).sort(), sources, `${action} authorizes the fixed runtime snapshot in each turn, independently of its provider requests`);
			}
			assert.deepEqual(ledger.filter((row) => !["context_lookup", "context_world_lookup", "context_system_memory_lookup"].includes(row.action) && row.capability !== "extension.invoke" && row.capability !== "workspace.write"), [], "every remaining ledger entry belongs to a verified extension invocation or file mutation");
			const pluginActions = ledger.filter((row) => row.capability === "extension.invoke");
			assert.equal(pluginActions.length, 24, "each extension invocation and tool_call/tool_result interceptor run is recorded");
			const approvals = db.prepare(`SELECT sa.state FROM security_approval_requests sa JOIN action_authorizations aa ON aa.id=sa.action_authorization_id
				JOIN execution_mandates m ON m.id=aa.mandate_id WHERE m.source LIKE 'fake_e2e_%'`).all();
			assert.equal(approvals.length, 8, "extension load, tool calls, and command execution use mandate approval records");
			assert.ok(approvals.every((approval) => approval.state === "approved"));
			const reportWrites = ledger.filter((row) => row.capability === "workspace.write" && row.action === "write_file");
			assert.equal(ledger.filter((row) => row.capability === "workspace.write").length, 4);
			assert.equal(reportWrites.length, 2);
			assert.ok(reportWrites.some((row) => row.resource.endsWith(reportFiles.github)));
			assert.ok(reportWrites.some((row) => row.resource.endsWith(reportFiles.memory)));
			const profileMandate = db.prepare("SELECT principal_id AS principalId FROM execution_mandates WHERE source='fake_e2e_github'").get();
			assert.equal(profileMandate.principalId, "worker-profile:coding", "the host-selected profile crosses the isolated Pi worker IPC into its mandate");
			const profilePrincipal = db.prepare("SELECT display_name AS displayName FROM security_principals WHERE id='worker-profile:coding'").get();
			assert.equal(profilePrincipal.displayName, "E2E Coding Worker");
		} finally { db.close(); }
	} finally {
		await new Promise((resolve) => server.close(resolve));
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 65_000);
