import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "vitest";

test("process RSS monitor terminates supervision after crossing the configured bound", async () => {
	const { enforceProcessRssLimit } = await import("../dist/agent/process-memory.js");
	let rss = 100;
	let observed = 0;
	const samples = [];
	const stop = enforceProcessRssLimit({
		pid: 1,
		limitBytes: 512,
		intervalMs: 50,
		readRss: async () => rss,
		onSample: (value) => samples.push(value),
		onLimit: (value) => { observed = value; },
	});
	try {
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal(observed, 0);
		assert.ok(samples.includes(100));
		rss = 513;
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal(observed, 513);
		assert.ok(samples.includes(513));
	} finally { stop(); }
});

test("Windows and ps process-table snapshots parse and aggregate a complete worker tree", async () => {
	const { parseProcessMemoryTable, sumProcessTreeRssBytes } = await import("../dist/agent/process-memory.js");
	const psRows = parseProcessMemoryTable(" 10  1  100\n 11 10 50\n 12 11 25\n", 1024);
	assert.equal(sumProcessTreeRssBytes(10, psRows), 175 * 1024);
	const windowsRows = parseProcessMemoryTable("\uFEFF10,1,104857600\r\n11,10,52428800\r\n12,11,26214400\r\n", 1);
	assert.equal(sumProcessTreeRssBytes(10, windowsRows), 175 * 1024 * 1024);
	assert.equal(sumProcessTreeRssBytes(99, windowsRows), null);
});

test("RSS monitoring fails closed after repeated OS sampling failures", async () => {
	const { enforceProcessRssLimit } = await import("../dist/agent/process-memory.js");
	let reason = "";
	const stop = enforceProcessRssLimit({
		pid: 1, limitBytes: 512, intervalMs: 50, maxReadFailures: 2,
		readRss: async () => null,
		onLimit: () => assert.fail("a failed sample cannot count as an under-limit measurement"),
		onMonitorError: (error) => { reason = error.message; },
	});
	try {
		await new Promise((resolve) => setTimeout(resolve, 140));
		assert.equal(reason, "Could not sample isolated process RSS");
	} finally { stop(); }
});

test("process RSS reader returns a positive resident size for the current process", async () => {
	const { readProcessRssBytes } = await import("../dist/agent/process-memory.js");
	assert.ok((await readProcessRssBytes(process.pid)) > 0);
	assert.equal(await readProcessRssBytes(-1), null);
});

test("worker process tree RSS reader includes descendants and rejects an absent root", async () => {
	const { readProcessRssBytes, readProcessTreeRssBytes } = await import("../dist/agent/process-memory.js");
	const processRss = await readProcessRssBytes(process.pid);
	const treeRss = await readProcessTreeRssBytes(process.pid);
	assert.ok(processRss > 0);
	assert.ok(treeRss >= processRss);
	assert.equal(await readProcessTreeRssBytes(-1), null);
});

test("worker process tree RSS includes a live child process", async () => {
	const { readProcessTreeRssBytes } = await import("../dist/agent/process-memory.js");
	const child = spawn(process.execPath, ["-e", "const block = Buffer.alloc(48 * 1024 * 1024, 1); process.stdout.write('ready\\n'); setInterval(() => block[0]++, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
	try {
		await new Promise((resolve, reject) => {
			child.stdout.once("data", resolve);
			child.once("error", reject);
			child.once("exit", (code) => { if (code !== null && code !== 0) reject(new Error(`RSS fixture exited ${code}`)); });
		});
		const processRss = await (await import("../dist/agent/process-memory.js")).readProcessRssBytes(process.pid);
		const treeRss = await readProcessTreeRssBytes(process.pid);
		assert.ok(processRss > 0);
		assert.ok(treeRss >= processRss + 16 * 1024 * 1024, `expected live child RSS in tree (${treeRss} vs ${processRss})`);
	} finally {
		child.kill("SIGKILL");
	}
});

test("worker process tree monitor trips on the aggregate tree budget", async () => {
	const { enforceProcessTreeRssLimit } = await import("../dist/agent/process-memory.js");
	let observed = 0;
	const stop = enforceProcessTreeRssLimit({ pid: 1, limitBytes: 512, intervalMs: 50, readRss: async () => 513, onLimit: (rss) => { observed = rss; } });
	try {
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal(observed, 513);
	} finally { stop(); }
});

test("Pi worker RSS limit is disabled by default and respects explicit AETHER_PI_WORKER_RSS_MIB", async () => {
	const { workerRssLimitBytes } = await import("../dist/agent/pi-worker-host.js");
	const mib = 1024 * 1024;
	const previous = process.env.AETHER_PI_WORKER_RSS_MIB;
	try {
		delete process.env.AETHER_PI_WORKER_RSS_MIB;
		assert.equal(workerRssLimitBytes(), 0);
		assert.equal(workerRssLimitBytes(2048), 0);
		process.env.AETHER_PI_WORKER_RSS_MIB = "128";
		assert.equal(workerRssLimitBytes(), 128 * mib);
		process.env.AETHER_PI_WORKER_RSS_MIB = "4096";
		assert.equal(workerRssLimitBytes(), 4096 * mib);
	} finally {
		if (previous === undefined) delete process.env.AETHER_PI_WORKER_RSS_MIB;
		else process.env.AETHER_PI_WORKER_RSS_MIB = previous;
	}
});

test("CPU process snapshots parse POSIX and Windows counters and retain exited descendants", async () => {
	const { parseProcessUsageTable, ProcessTreeCpuTracker } = await import("../dist/agent/process-memory.js");
	const posix = parseProcessUsageTable("10 1 10 1024 0:00.50\n11 10 10 2048 0:01.25\n");
	assert.equal(posix[0].cpuSeconds, 0.5);
	assert.equal(posix[1].cpuSeconds, 1.25);
	const tracker = new ProcessTreeCpuTracker();
	assert.equal(tracker.sample(10, posix), 1.75);
	const afterChildExit = parseProcessUsageTable("10 1 10 1536 0:01.00\n");
	assert.equal(tracker.sample(10, afterChildExit), 2.25);
	const windows = parseProcessUsageTable("10,1,1048576,10000000,5000000\r\n", 1);
	assert.equal(windows[0].cpuSeconds, 1.5);
});

test("CPU monitor samples cumulatively and kills a worker after crossing its budget", async () => {
	const { enforceProcessTreeCpuLimit } = await import("../dist/agent/process-memory.js");
	let cpu = 0.5;
	let limited = 0;
	const samples = [];
	const stop = enforceProcessTreeCpuLimit({ pid: 1, maxCpuSeconds: 1, intervalMs: 250, readCpu: async () => cpu, onSample: (value) => samples.push(value), onLimit: (value) => { limited = value; } });
	try {
		await new Promise((resolve) => setTimeout(resolve, 280));
		assert.equal(limited, 0);
		cpu = 1.1;
		await new Promise((resolve) => setTimeout(resolve, 280));
		assert.equal(limited, 1.1);
		assert.ok(samples.includes(0.5));
	} finally { stop(); }
});
