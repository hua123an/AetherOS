import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("detectProjectPreview identifies static HTML, Vite Node dev scripts, and Python web apps", async () => {
	const root = await mkdtemp(join(tmpdir(), "aether-preview-detect-"));
	try {
		const { detectProjectPreview } = await import("../dist/preview-ops.js");

		const staticDir = join(root, "static-site");
		await mkdir(staticDir, { recursive: true });
		await writeFile(join(staticDir, "index.html"), "<h1>Hello</h1>", "utf8");
		const d1 = await detectProjectPreview(staticDir);
		assert.equal(d1.detectedKind, "static-html");
		assert.equal(d1.suggestedMode, "static");
		assert.equal(d1.entryFile, "index.html");

		const nodeDir = join(root, "vite-app");
		await mkdir(nodeDir, { recursive: true });
		await writeFile(
			join(nodeDir, "package.json"),
			JSON.stringify({
				dependencies: { react: "^19.0.0" },
				devDependencies: { vite: "^7.0.0" },
				scripts: { dev: "vite", preview: "vite preview" },
			}),
			"utf8",
		);
		await writeFile(join(nodeDir, "yarn.lock"), "", "utf8");
		const d2 = await detectProjectPreview(nodeDir);
		assert.equal(d2.detectedKind, "node-dev");
		assert.equal(d2.framework, "React + Vite");
		assert.equal(d2.suggestedMode, "command");
		assert.equal(d2.suggestedCommand, "yarn dev");
		assert.equal(d2.packageScripts.length, 2);

		const pyDir = join(root, "py-app");
		await mkdir(pyDir, { recursive: true });
		await writeFile(join(pyDir, "app.py"), "print('ok')", "utf8");
		const d3 = await detectProjectPreview(pyDir);
		assert.equal(d3.detectedKind, "python-web");
		assert.equal(d3.suggestedCommand, "python3 app.py");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("built-in static preview server serves HTML with live-reload bridge, blocks traversal, and stops cleanly", async () => {
	const root = await mkdtemp(join(tmpdir(), "aether-preview-static-"));
	const siteDir = join(root, "site");
	await mkdir(siteDir, { recursive: true });
	await writeFile(join(root, "secret.txt"), "top-secret", "utf8");
	await writeFile(join(siteDir, "index.html"), "<!DOCTYPE html><html><body><h1>Demo</h1></body></html>", "utf8");

	const { startProjectPreview, stopProjectPreview, getProjectPreviewStatus } = await import("../dist/preview-ops.js");
	try {
		const started = await startProjectPreview({ cwd: siteDir, mode: "static", entryFile: "index.html" });
		assert.equal(started.status, "running");
		assert.match(started.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);

		const res = await fetch(started.url);
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.match(body, /<h1>Demo<\/h1>/);
		assert.match(body, /data-aether-preview-bridge/);
		assert.match(body, /__aether_reload/);
		assert.match(body, /AETHER_PREVIEW_ERROR/);
		assert.match(body, /unhandledrejection/);

		// Traversal outside static root must be blocked (URL-encoded .. so fetch doesn't normalize it away)
		const bad = await fetch(`${started.url}/..%2fsecret.txt`);
		assert.equal(bad.status, 403);

		const stopped = await stopProjectPreview(siteDir);
		assert.equal(stopped.status, "stopped");
		assert.equal(getProjectPreviewStatus(siteDir).status, "stopped");
	} finally {
		await stopProjectPreview(siteDir).catch(() => undefined);
		await rm(root, { recursive: true, force: true });
	}
});

test("managed command preview detects listening URL from stdout and stops cleanly", async () => {
	const root = await mkdtemp(join(tmpdir(), "aether-preview-cmd-"));
	const { startProjectPreview, stopProjectPreview } = await import("../dist/preview-ops.js");
	try {
		const cmd = `node -e "const http=require('http');const s=http.createServer((_,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>console.log('Local: http://127.0.0.1:'+s.address().port));"`;
		const started = await startProjectPreview({ cwd: root, mode: "command", command: cmd });
		assert.equal(started.status, "running");
		assert.match(started.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
		const res = await fetch(started.url);
		assert.equal(await res.text(), "ok");

		const stopped = await stopProjectPreview(root);
		assert.equal(stopped.status, "stopped");
	} finally {
		await stopProjectPreview(root).catch(() => undefined);
		await rm(root, { recursive: true, force: true });
	}
});

test("tunnel helpers enforce loopback-only targets and extract cloudflared/localhost.run HTTPS URLs", async () => {
	const { parseLoopbackTarget, extractTunnelPublicUrl, extractLocalServerUrl } = await import("../dist/preview-ops.js");

	assert.deepEqual(parseLoopbackTarget("http://localhost:5173"), {
		host: "127.0.0.1",
		port: 5173,
		normalizedUrl: "http://127.0.0.1:5173",
	});
	assert.throws(() => parseLoopbackTarget("https://example.com:443"), /仅允许转发本机地址/);
	assert.throws(() => parseLoopbackTarget("file:///etc/passwd"), /仅支持/);

	assert.equal(
		extractTunnelPublicUrl("INF |  https://gentle-river-42.trycloudflare.com  |"),
		"https://gentle-river-42.trycloudflare.com",
	);
	assert.equal(
		extractTunnelPublicUrl("ab12cd34.lhr.life tunneled with tls termination, https://ab12cd34.lhr.life"),
		"https://ab12cd34.lhr.life",
	);
	assert.deepEqual(extractLocalServerUrl("  ➜  Local:   http://[::1]:8791/app"), {
		url: "http://127.0.0.1:8791/app",
		port: 8791,
	});
});

test("detectProjectPreview discovers nested subprojects and static preview auto-roots & normalizes duplicated workspace prefix", async () => {
	const parent = await mkdtemp(join(tmpdir(), "aether-ws-nested-"));
	const wsDir = join(parent, "workspace");
	const projectDir = join(wsDir, "pelican-bike");
	await mkdir(projectDir, { recursive: true });
	await writeFile(join(parent, "outside.txt"), "forbidden", "utf8");
	await writeFile(join(projectDir, "index.html"), "<!DOCTYPE html><html><body><script src=\"./app.js\"></script><h1>Pelican</h1></body></html>", "utf8");
	await writeFile(join(projectDir, "app.js"), "console.log('pelican');", "utf8");

	const { detectProjectPreview, startProjectPreview, stopProjectPreview } = await import("../dist/preview-ops.js");
	const { readWorkspaceFile } = await import("../dist/workspace.js");
	try {
		const detected = await detectProjectPreview(wsDir);
		assert.equal(detected.detectedKind, "static-html");
		assert.equal(detected.entryFile, "pelican-bike/index.html");
		assert.ok(detected.htmlFiles.includes("pelican-bike/index.html"));

		// Auto-root nested project AND recover from duplicated `workspace/` prefix
		const started = await startProjectPreview({
			cwd: wsDir,
			mode: "static",
			entryFile: "workspace/pelican-bike/index.html",
		});
		assert.equal(started.status, "running");
		assert.equal(started.entryFile, "pelican-bike/index.html");
		assert.match(started.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);

		const htmlRes = await fetch(started.url);
		assert.equal(htmlRes.status, 200);
		assert.match(await htmlRes.text(), /<h1>Pelican<\/h1>/);

		// Sibling assets resolve directly from auto-rooted project folder
		const jsRes = await fetch(`${started.url}/app.js`);
		assert.equal(jsRes.status, 200);
		assert.match(await jsRes.text(), /pelican/);

		// Missing entry file throws clean error instead of starting a 404 server
		await assert.rejects(
			() => startProjectPreview({ cwd: wsDir, mode: "static", entryFile: "missing/index.html" }),
			/未找到可预览的入口文件/,
		);

		// readWorkspaceFile also safely recovers duplicated `workspace/` prefix and blocks traversal
		const readDup = await readWorkspaceFile(wsDir, "workspace/pelican-bike/index.html");
		assert.equal(readDup.path, "pelican-bike/index.html");
		assert.match(readDup.text, /Pelican/);

		const readAbs = await readWorkspaceFile(wsDir, join(projectDir, "index.html"));
		assert.equal(readAbs.path, "pelican-bike/index.html");

		await assert.rejects(() => readWorkspaceFile(wsDir, "../outside.txt"), /escapes the workspace/);
		await assert.rejects(() => readWorkspaceFile(wsDir, "nope/index.html"), /未找到文件/);
	} finally {
		await stopProjectPreview(wsDir).catch(() => undefined);
		await rm(parent, { recursive: true, force: true });
	}
});

test("pruneStaleRunArtifacts bounds old run folders while keeping newest and recent runs", async () => {
	const root = await mkdtemp(join(tmpdir(), "aether-runs-prune-"));
	const { utimes } = await import("node:fs/promises");
	const { pruneStaleRunArtifacts } = await import("../dist/database.js");
	try {
		const oldTime = new Date(Date.now() - 72 * 3600_000);
		for (let i = 0; i < 25; i += 1) {
			const dir = join(root, `run-old-${String(i).padStart(2, "0")}`);
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "meta.json"), "{}", "utf8");
			await utimes(dir, oldTime, oldTime);
		}
		// 2 brand-new runs should always be kept
		for (let i = 0; i < 2; i += 1) {
			const dir = join(root, `run-fresh-${i}`);
			await mkdir(dir, { recursive: true });
		}
		const report = await pruneStaleRunArtifacts(root, { maxKeep: 20, minAgeHours: 24 });
		assert.equal(report.removedEntries, 7);
		assert.equal(report.keptEntries, 20);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
