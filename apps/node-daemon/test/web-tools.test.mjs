import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, vi } from "vitest";

vi.mock("undici", async (importOriginal) => ({ ...await importOriginal(), fetch: (...args) => globalThis.fetch(...args) }));

test("Pi sends web tools and current capability guidance to the provider", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-web-provider-"));
	const cwd = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	let received;
	const server = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += chunk;
		received = JSON.parse(raw);
		response.writeHead(200, { "content-type": "text/event-stream" });
		const base = { id: "web-provider", object: "chat.completion.chunk", created: 1, model: "test-model" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	try {
		await mkdir(cwd);
		await mkdir(join(process.env.AETHER_DIR, "agent"), { recursive: true });
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { writeFile } = await import("node:fs/promises");
		await writeFile(join(process.env.AETHER_DIR, "agent", "models.json"), JSON.stringify({ providers: { mock: { name: "Mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test-only", models: [{ id: "test-model" }] } } }));
		const [{ initializeNodeDatabase }, { runPiTurn }] = await Promise.all([import("../dist/database.js"), import("../dist/agent/pi.js")]);
		await initializeNodeDatabase();
		await runPiTurn({ cwd, prompt: "Search the web", model: { providerId: "mock", modelId: "test-model" }, extensionsEnabled: false });
		assert.ok(received.tools.some((tool) => tool.function.name === "web_search"));
		assert.ok(received.tools.some((tool) => tool.function.name === "web_fetch"));
		for (const name of ["browser", "calendar", "reminder_create", "task_status", "task_set_paused", "task_cancel_run"]) {
			assert.ok(received.tools.some((tool) => tool.function.name === name), `${name} must reach the provider`);
		}
		assert.match(JSON.stringify(received.messages), /Previous conversation claims that web search/);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("Pi web tools search, fetch, and reject local URLs through a read mandate", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-web-tools-"));
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await mkdir(workspace);
		const [{ initializeNodeDatabase }, { beginExecutionMandate }, { createWebTools }] = await Promise.all([
			import("../dist/database.js"), import("../dist/authorization-ops.js"), import("../dist/agent/web-tools.js"),
		]);
		await initializeNodeDatabase();
		const mandateId = await beginExecutionMandate({ source: "web-tool-test", cwd: workspace, objective: "Look up a public page", codingMode: false });
		const tools = createWebTools(workspace, mandateId);
		assert.deepEqual(tools.map((tool) => tool.name), ["web_search", "web_fetch"]);
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			if (String(url).includes("bing.com")) return new Response('<rss><channel><item><title>Example &amp; Test</title><link>https://example.com/</link><description>Public result</description></item></channel></rss>');
			return new Response("<html><body><h1>Example Domain</h1></body></html>");
		});
		try {
			const searched = await tools[0].execute("search", { query: "example" });
			assert.match(searched.content[0].text, /Example & Test/);
			assert.match(searched.content[0].text, /https:\/\/example.com\//);
			const fetched = await tools[1].execute("fetch", { url: "https://example.com/" });
			assert.match(fetched.content[0].text, /Example Domain/);
			const rejected = await tools[1].execute("local", { url: "https://127.0.0.1/" });
			assert.equal(rejected.isError, true);
			assert.equal(fetchMock.mock.calls.length, 2);
		} finally { fetchMock.mockRestore(); }
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
