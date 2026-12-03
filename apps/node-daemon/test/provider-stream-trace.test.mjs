import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";

/**
 * The trace exists to answer one question when a provider hands over a broken
 * tool call: did a fragment never arrive, or did it arrive and get dropped?
 * That needs the raw bytes, so this checks the recorder against a stream whose
 * arguments are deliberately missing a fragment.
 */
test("provider stream trace keeps the raw SSE and reports unparseable arguments", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-trace-"));
	const dataDir = join(isolated, "data");
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_TRACE_PROVIDER_STREAM = "1";

	// `{` then straight to `, "path"` — the `"content": "…"` fragment is missing,
	// which is exactly the shape recorded from the real failure.
	const sse = [
		'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"write","arguments":""}}]}}]}',
		'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}',
		'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":", \\"path\\": \\"a.mjs\\"}"}}]}}]}',
		"data: [DONE]",
		"",
	].join("\n");

	const server = createServer((request, response) => {
		if (request.url.includes("/fail")) {
			response.writeHead(400, { "Content-Type": "application/json", "X-Request-Id": "trace-request-1", "Retry-After": "3" });
			response.end(JSON.stringify({ error: { message: "Unrecognized request argument: stream_options", type: "invalid_request_error" } }));
			return;
		}
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(sse);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;

	let workerProtocolStdout;
	try {
		const { installProviderStreamTrace } = await import("../dist/provider-stream-trace.js");
		workerProtocolStdout = vi.spyOn(console, "log").mockImplementation(() => {});
		installProviderStreamTrace();

		const response = await fetch(new Request(`http://127.0.0.1:${port}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer stream-request-secret", "X-Route": "pool-stream" },
			body: JSON.stringify({
				model: "trace-test-model",
				stream: true,
				messages: [{ role: "user", content: "hi" }],
			}),
		}));
		// The recorder flushes when the consumer reaches the end of the body.
		const passthrough = await response.text();
		assert.match(passthrough, /data: \[DONE\]/, "the trace must not swallow the stream");

		const directory = join(dataDir, "traces");
		let files = [];
		for (let attempt = 0; attempt < 100 && files.length < 2; attempt += 1) {
			files = await readdir(directory).catch(() => []);
			if (files.length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const rawFile = files.find((name) => name.endsWith(".sse"));
		const metaFile = files.find((name) => name.endsWith(".json") && name !== "enabled.json");
		assert.ok(rawFile, "the raw stream must be recorded");
		assert.ok(metaFile, "the summary must be recorded");

		const raw = await readFile(join(directory, rawFile), "utf8");
		assert.match(raw, /data: \[DONE\]/);

		const meta = JSON.parse(await readFile(join(directory, metaFile), "utf8"));
		assert.equal(meta.model, "trace-test-model");
		assert.equal(meta.bodyBytes > 0, true);
		assert.equal(meta.requestHeaders.authorization, "[REDACTED]");
		assert.equal(meta.requestHeaders["x-route"], "pool-stream");
		assert.equal(meta.summary.parseable, false, "the missing fragment must be reported as unparseable");
		assert.deepEqual(meta.summary.fragments.map((fragment) => fragment.size), [0, 1, 18]);
		assert.equal(meta.summary.head, '{, "path": "a.mjs"}');

		// The OpenAI SDK cancels the response body as soon as it sees `[DONE]`.
		// A recorder that only listened for the end of the stream wrote nothing,
		// which is exactly how this went unnoticed: the switch was on, no files.
		const before = (await readdir(directory)).filter((name) => name.endsWith(".sse")).length;
		const cancelled = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "cancel-model", stream: true, messages: [] }),
		});
		const reader = cancelled.body.getReader();
		await reader.read();
		await reader.cancel();

		let after = before;
		for (let attempt = 0; attempt < 100 && after <= before; attempt += 1) {
			after = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".sse")).length;
			if (after <= before) await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(after, before + 1, "a cancelled stream must still be recorded");

		// A rejected request records safe request metadata and the provider's
		// explanation, without persisting private prompt contents or credentials.
		const rejected = await fetch(`http://127.0.0.1:${port}/v1/chat/completions/fail`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer trace-secret" },
			body: JSON.stringify({ model: "reject-model", stream: true, stream_options: { include_usage: true }, messages: [] }),
		});
		assert.equal(rejected.status, 400, "the caller must still see the real status");
		assert.match(await rejected.text(), /Unrecognized request argument/, "the caller must still read the body");

		let errorFile = "";
		for (let attempt = 0; attempt < 100 && !errorFile; attempt += 1) {
			errorFile = (await readdir(directory).catch(() => [])).find((name) => name.endsWith(".error.json")) ?? "";
			if (!errorFile) await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.ok(errorFile, "a rejected request must be recorded");
		const failure = JSON.parse(await readFile(join(directory, errorFile), "utf8"));
		assert.equal(failure.status, 400);
		assert.equal(failure.model, "reject-model");
		assert.equal(failure.stream, true);
		assert.deepEqual(failure.requestOptions, { stream_options: "object" });
		assert.equal(typeof failure.bodySha256, "string");
		assert.equal(failure.responseHeaders["x-request-id"], "trace-request-1");
		assert.equal(failure.responseHeaders["retry-after"], "3");
		assert.equal(failure.requestHeaders.authorization, "[REDACTED]");
		assert.equal("requestBody" in failure, false, "private prompt contents must not be persisted");
		assert.match(failure.errorBody, /Unrecognized request argument/);

		// Pi's OpenAI SDK can pass a fully built Request to fetch, which means
		// metadata and credentials live on Request rather than the init argument.
		const requestObject = new Request(`http://127.0.0.1:${port}/v1/chat/completions/fail`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer request-object-secret", "X-Route": "pool-a" },
			body: JSON.stringify({ model: "request-object-model", stream: true, messages: [{ role: "user", content: "private prompt" }] }),
		});
		const requestObjectResponse = await fetch(requestObject);
		assert.equal(requestObjectResponse.status, 400);
		await requestObjectResponse.text();
		let requestObjectFailure;
		for (let attempt = 0; attempt < 100 && !requestObjectFailure; attempt += 1) {
			const traces = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".error.json"));
			for (const name of traces) {
				const parsed = JSON.parse(await readFile(join(directory, name), "utf8"));
				if (parsed.model === "request-object-model") requestObjectFailure = parsed;
			}
			if (!requestObjectFailure) await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.ok(requestObjectFailure, "Request-based failures must include their parsed metadata");
		assert.equal(requestObjectFailure.status, 400);
		assert.equal(requestObjectFailure.model, "request-object-model");
		assert.equal(requestObjectFailure.messageContentChars, "private prompt".length);
		assert.equal(requestObjectFailure.requestHeaders.authorization, "[REDACTED]");
		assert.equal(requestObjectFailure.requestHeaders["x-route"], "pool-a");
		assert.equal(JSON.stringify(requestObjectFailure).includes("private prompt"), false, "trace must not store prompt text");
		assert.equal(workerProtocolStdout.mock.calls.length, 0, "tracer logs must never corrupt the Pi worker stdout protocol");
	} finally {
		workerProtocolStdout?.mockRestore();
		server.close();
		await rm(isolated, { recursive: true, force: true });
	}
});
