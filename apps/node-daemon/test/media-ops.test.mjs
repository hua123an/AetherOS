import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, test } from "vitest";

const tempRoot = await mkdtemp(join(tmpdir(), "aether-media-ops-"));
process.env.AETHER_DIR = tempRoot;

const mediaOps = await import("../dist/media-ops.js");

let server;
let baseUrl = "";
let nextStatus = 200;
const requests = [];

async function writeModelsConfig(providers) {
	const agentDir = join(tempRoot, "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers }, null, 2), "utf8");
}

beforeAll(async () => {
	server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		const body = rawBody ? JSON.parse(rawBody) : undefined;
		requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });

		res.setHeader("Content-Type", "application/json");
		if (nextStatus !== 200) {
			const status = nextStatus;
			nextStatus = 200;
			res.statusCode = status;
			res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
			return;
		}

		if (req.method === "POST" && req.url === "/v1/images/generations") {
			res.end(JSON.stringify({
				created: 1700000000,
				data: [{ b64_json: "aGVsbG8=", revised_prompt: "A crisp test image" }],
			}));
			return;
		}

		if (req.method === "POST" && req.url === "/v1/videos") {
			res.end(JSON.stringify({
				id: "vid_123",
				model: body?.model ?? "sora-2",
				status: "queued",
				progress: 0,
				created_at: 1700000001,
				seconds: body?.seconds ?? "5",
				size: body?.size ?? "1280x720",
			}));
			return;
		}

		if (req.method === "GET" && req.url === "/v1/videos/vid_123") {
			res.end(JSON.stringify({
				id: "vid_123",
				model: "sora-2",
				status: "completed",
				progress: 100,
				created_at: 1700000001,
				completed_at: 1700000020,
				seconds: "5",
				size: "1280x720",
				url: `${baseUrl}/v1/videos/vid_123/content`,
			}));
			return;
		}

		res.statusCode = 404;
		res.end(JSON.stringify({ error: { message: `Unhandled route: ${req.method} ${req.url}` } }));
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
	await new Promise((resolve) => server.close(resolve));
	await rm(tempRoot, { recursive: true, force: true });
});

describe("media-ops", () => {
	test("reports unconfigured when no media-capable provider is present", async () => {
		await writeModelsConfig({});
		const caps = await mediaOps.getMediaCapabilities();
		assert.equal(caps.configured, false);
		assert.equal(caps.imageModel, "");
		assert.equal(caps.videoModel, "");
		assert.ok(caps.reason && caps.reason.length > 0);

		await assert.rejects(
			() => mediaOps.generateImage({ prompt: "a cat", size: "1K", ratio: "1:1" }),
			/Image generation is not configured/,
		);
		await assert.rejects(
			() => mediaOps.createVideo({ prompt: "a cat", width: 1280, height: 720, numFrames: 120, frameRate: 24 }),
			/Video generation is not configured/,
		);
		await assert.rejects(
			() => mediaOps.getVideo({ videoId: "vid_123" }),
			/Video generation is not configured/,
		);
	});

	test("treats chat-only providers without media models as unconfigured", async () => {
		await writeModelsConfig({
			deepseek: {
				name: "DeepSeek",
				baseUrl,
				apiKey: "ds-key",
				models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
			},
		});
		const caps = await mediaOps.getMediaCapabilities();
		assert.equal(caps.configured, false);
		assert.equal(caps.imageModel, "");
		assert.equal(caps.videoModel, "");
	});

	test("detects configured media models and executes image/video operations against mock server", async () => {
		requests.length = 0;
		await writeModelsConfig({
			"custom-media": {
				name: "Custom Media",
				baseUrl,
				apiKey: "sk-test-media",
				models: [
					{ id: "gpt-image-1", name: "GPT Image 1" },
					{ id: "sora-2", name: "Sora 2" },
				],
			},
		});

		const caps = await mediaOps.getMediaCapabilities();
		assert.deepEqual(caps, {
			configured: true,
			imageModel: "gpt-image-1",
			videoModel: "sora-2",
		});

		const img = await mediaOps.generateImage({
			prompt: "A futuristic skyline",
			size: "2K",
			ratio: "16:9",
			returnBase64: true,
		});
		assert.equal(img.model, "gpt-image-1");
		assert.equal(img.created, 1700000000);
		assert.deepEqual(img.images, [
			{ data: "aGVsbG8=", mimeType: "image/png", revisedPrompt: "A crisp test image" },
		]);

		const created = await mediaOps.createVideo({
			prompt: "Waves on a beach",
			width: 1280,
			height: 720,
			numFrames: 120,
			frameRate: 24,
		});
		assert.equal(created.videoId, "vid_123");
		assert.equal(created.status, "queued");
		assert.equal(created.seconds, "5");
		assert.equal(created.size, "1280x720");

		const polled = await mediaOps.getVideo({ videoId: "vid_123" });
		assert.equal(polled.videoId, "vid_123");
		assert.equal(polled.status, "completed");
		assert.equal(polled.progress, 100);
		assert.equal(polled.url, `${baseUrl}/v1/videos/vid_123/content`);

		assert.equal(requests.length, 3);
		assert.equal(requests[0].authorization, "Bearer sk-test-media");
		assert.equal(requests[0].body.size, "1536x1024");
	});

	test("surfaces HTTP errors from the media provider", async () => {
		nextStatus = 401;
		await assert.rejects(
			() => mediaOps.generateImage({ prompt: "test", size: "1K", ratio: "1:1" }),
			/HTTP 401.*Invalid API key/,
		);
	});
});
