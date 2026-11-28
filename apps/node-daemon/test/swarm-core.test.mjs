import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import {
	createFileSwarmStore,
	createSwarmBoard,
	createSwarmService,
	createSwarmTools,
	parseSwarmCommand,
	renderSwarmBrief,
	decideWake,
	mentions,
	parseMentions,
	seesPost,
	swarmStorePaths,
} from "@aether/superagent/swarm";

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/**
 * Remove a test swarm directory.
 *
 * A service may still be finishing a roster write when the test tears down (the wake engine
 * persists from a microtask), which used to surface as a random ENOTEMPTY on macOS. Retrying the
 * unlink is what the filesystem needs; nothing in the test depends on the directory being gone
 * on the first attempt.
 */
const cleanup = (root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });

function member(overrides = {}) {
	return {
		name: "parser",
		conversationId: "conv-parser",
		role: "worker",
		phase: "waiting",
		wakeMode: "mentions",
		channels: null,
		model: null,
		lastReadSeq: 0,
		waitSince: 0,
		lastNudgedSeq: 0,
		lastParkBlockedSeq: 0,
		killed: false,
		...overrides,
	};
}

function post(seq, agent, text, extra = {}) {
	return { seq, agent, text, at: "2026-11-21T00:00:00.000Z", kind: "post", ...extra };
}

test("mentions parse at word start only, with group prefixes and @all", () => {
	assert.equal(mentions(post(1, "coordinator", "@parser take the lexer"), "parser", ["parser"]), true);
	assert.equal(mentions(post(1, "coordinator", "mail: a@parser.test"), "parser", ["parser"]), false);
	assert.equal(mentions(post(1, "coordinator", "hey @parser-3 go"), "parser", ["parser"]), true);
	assert.equal(mentions(post(1, "coordinator", "hey @parser3 go"), "parser", ["parser"]), false);
	assert.equal(mentions(post(1, "coordinator", "@all standup"), "parser", ["parser"]), true);
	// A member never wakes itself through its own post.
	assert.equal(mentions(post(1, "parser", "@parser note"), "parser", ["parser"]), false);

	const parsed = parseMentions("@#ui please look at @parser and @all", ["parser", "ui"]);
	assert.deepEqual(parsed.names, ["parser"]);
	assert.deepEqual(parsed.channels, ["ui"]);
	assert.equal(parsed.all, true);
});

test("@#main is refused as a channel target", () => {
	assert.deepEqual(parseMentions("@#main everyone", []).channels, []);
});

test("channel visibility: worker sees main plus its channels, coordinator sees everything", () => {
	const worker = member({ channels: ["parser"] });
	assert.equal(seesPost(worker, post(1, "x", "hi", { channel: "" })), true);
	assert.equal(seesPost(worker, post(1, "x", "hi", { channel: "parser" })), true);
	assert.equal(seesPost(worker, post(1, "x", "hi", { channel: "ui" })), false);
	const lead = member({ name: "coordinator", role: "coordinator" });
	assert.equal(seesPost(lead, post(1, "x", "hi", { channel: "ui" })), true);
});

test("board keeps a monotonic seq and answers per-member views", () => {
	const board = createSwarmBoard();
	const first = board.append({ agent: "coordinator", text: "@parser start", kind: "brief" });
	const second = board.append({ agent: "parser", text: "done", channel: "#ui" });
	assert.equal(first.seq, 1);
	assert.equal(second.seq, 2);
	// channel is normalized on write
	assert.equal(board.posts[1].channel, "ui");
	assert.equal(board.head(), 2);
	assert.equal(board.since(1).length, 1);

	const worker = member({ lastReadSeq: 0, channels: ["ui"] });
	assert.equal(board.visibleTo(worker, { since: 0 }).posts.length, 2);
	assert.equal(board.unreadFor(worker).length, 2);
	assert.equal(board.unreadFor(member({ lastReadSeq: 2 })).length, 0);
});

test("wake decisions: mention, anything-mode, killed and park guard", () => {
	const posts = [post(1, "coordinator", "@parser go"), post(2, "coordinator", "nobody in particular")];

	const woke = decideWake({ member: member(), posts });
	assert.equal(woke.wake, true);
	assert.equal(woke.reason, "mention");
	assert.equal(woke.seq, 1);

	const asleep = decideWake({ member: member(), posts: [posts[1]] });
	assert.deepEqual(asleep, { wake: false, reason: "not-mentioned" });

	const anything = decideWake({ member: member({ wakeMode: "anything", lastReadSeq: 1 }), posts });
	assert.equal(anything.wake, true);
	assert.equal(anything.reason, "any");

	const dead = decideWake({ member: member({ killed: true }), posts });
	assert.deepEqual(dead, { wake: false, reason: "killed" });

	// A wake that was already refused once must not spin on the same post.
	const guarded = decideWake({ member: member({ lastParkBlockedSeq: 1 }), posts });
	assert.deepEqual(guarded, { wake: false, reason: "park-guarded" });

	const caughtUp = decideWake({ member: member({ lastReadSeq: 1 }), posts });
	assert.deepEqual(caughtUp, { wake: false, reason: "not-mentioned" });

	// Mid-turn is a queue, not a doorbell: no second wake for the post it is already on.
	const busy = decideWake({ member: member({ phase: "working" }), posts });
	assert.deepEqual(busy, { wake: false, reason: "busy" });
});

test("store round-trips the log, tolerates a truncated tail and keeps the roster atomic", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-store-"));
	try {
		const store = createFileSwarmStore(root);
		await store.ensure();
		const paths = swarmStorePaths(root);
		assert.equal(paths.board, join(root, "board.jsonl"));

		await store.appendPost(post(1, "coordinator", "@parser go"));
		await store.appendPost(post(2, "parser", "done"));
		await writeFile(paths.board, `${await readFile(paths.board, "utf8")}{"seq":3,"agent":"par`, "utf8");

		const reloaded = await store.readPosts();
		assert.deepEqual(reloaded.map((item) => item.seq), [1, 2]);

		await store.writeRoster({ title: "t", members: { parser: member() } });
		const roster = await store.readRoster();
		assert.equal(roster.members.parser.name, "parser");

		assert.equal(await store.readMeta(), null);
	} finally {
		await cleanup(root);
	}
});

test("service: a worker that cannot start keeps the reason on the roster", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-start-fail-"));
	try {
		const service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			runtime: {
				async spawn(input) {
					return { conversationId: `conv-${input.name}` };
				},
				async resume() {
					throw new Error("provider refused the first turn");
				},
			},
		});
		await service.initialize();
		await service.add({ name: "parser", brief: "You own src/parser.rs." });
		const deadline = Date.now() + 2_000;
		while ((service.snapshot().members.parser.failures ?? 0) < 3 && Date.now() < deadline) await settle();
		// The member must not look idle: a worker whose first turn never ran is silent work loss.
		const member = service.snapshot().members.parser;
		assert.equal(member.phase, "waiting");
		assert.equal(member.lastError, "provider refused the first turn");
		assert.equal(service.status().members.find((entry) => entry.name === "parser").lastError, "provider refused the first turn");
		service.stop();
	} finally {
		await cleanup(root);
	}
});

test("service: a failed first turn replays the brief before acknowledging it", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-first-brief-retry-"));
	const deliveries = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			runtime: {
				spawn: async ({ name }) => ({ conversationId: `conv-${name}` }),
				resume: async ({ name, posts }) => {
					deliveries.push(posts.map((post) => post.seq));
					assert.equal(service.snapshot().members[name].lastReadSeq, 0);
					if (deliveries.length === 1) throw new Error("temporary startup failure");
					await service.acknowledge(name);
				},
			},
		});
		const { briefSeq } = await service.add({ name: "parser", brief: "Read the parser fixture." });
		const deadline = Date.now() + 2_000;
		while (service.snapshot().members.parser.lastReadSeq !== briefSeq && Date.now() < deadline) await settle();
		assert.deepEqual(deliveries, [[briefSeq], [briefSeq]]);
		assert.equal(service.snapshot().members.parser.lastReadSeq, briefSeq);
	} finally {
		service?.stop();
		await cleanup(root);
	}
});

test("service: the coordinator wakes on reports that name nobody", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-coord-"));
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			runtime: {
				async spawn(input) { return { conversationId: `conv-${input.name}` }; },
				async resume() {},
			},
		});
		await service.initialize();
		await service.park("coordinator");
		await service.add({ name: "auditor", brief: "Report what you find." });
		await settle();
		// A worker report that names nobody. Under "mentions" it sat on the board forever and the
		// user never got the unified answer; the coordinator owns the board, so it has to see it.
		await service.post({ agent: "auditor", text: "found three issues" });
		const coordinator = service.status().members.find((member) => member.name === "coordinator");
		assert.equal(coordinator.wakeMode, "anything");
		assert.ok(coordinator.unread > 0, "the coordinator has an unread report");
		service.stop();
	} finally {
		await cleanup(root);
	}
});

test("service: add briefs publicly, parks the worker, and wakes it only when named", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-service-"));
	const resumed = [];
	const spawned = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			title: "parser rewrite",
			now: () => "2026-11-21T00:00:00.000Z",
			runtime: {
				async spawn(input) {
					spawned.push(input);
					return { conversationId: `conv-${input.name}` };
				},
				async resume(input) {
					resumed.push(input);
				},
			},
		});
		await service.initialize();

		const added = await service.add({ name: "parser", brief: "You own src/parser.rs. Post the test output." });
		assert.equal(added.briefSeq, 1);
		assert.equal(spawned.length, 1);
		assert.equal(spawned[0].brief.includes("You own src/parser.rs"), true);

		// The brief is public on the board and addressed to the worker.
		const board = service.snapshot();
		assert.equal(board.posts[0].text.startsWith("@parser "), true);
		assert.equal(board.posts[0].kind, "brief");

		// The brief stays unread until its turn acknowledges it.
		assert.equal(service.snapshot().members.parser.lastReadSeq, 0);
		await settle();
		assert.equal(resumed.length, 1);
		assert.equal(resumed[0].name, "parser");
		assert.deepEqual(resumed[0].posts.map((item) => item.seq), [1]);
		assert.equal(resumed[0].posts[0].kind, "brief");
		assert.equal(service.snapshot().members.parser.phase, "working");

		// The worker reports back and parks itself; nothing else is pending.
		await service.acknowledge("parser");
		await settle();
		assert.equal(service.snapshot().members.parser.phase, "waiting");
		assert.equal(resumed.length, 1);

		// An unnamed post is read later, not a doorbell.
		await service.post({ agent: "coordinator", text: "the API moved to src/api.rs:40" });
		await settle();
		assert.equal(resumed.length, 1);

		// Naming it wakes it exactly once, with the post attached.
		await service.post({ agent: "coordinator", text: "@parser take the lexer tests" });
		await settle();
		assert.equal(resumed.length, 2);
		assert.equal(resumed[1].name, "parser");
		// The resume carries every unread visible post, so the worker sees the context too.
		assert.deepEqual(resumed[1].posts.map((item) => item.seq), [2, 3]);
		assert.equal(service.snapshot().members.parser.phase, "working");
		assert.equal(service.snapshot().members.parser.lastNudgedSeq, 3);

		// A post while the member is mid-turn queues up instead of starting a second turn.
		await service.post({ agent: "coordinator", text: "@parser also check #2" });
		await settle();
		assert.equal(resumed.length, 2);

		// Finishing the turn parks it, and the queued post wakes it again.
		await service.acknowledge("parser");
		await settle();
		assert.equal(resumed.length, 3);
		assert.deepEqual(resumed[2].posts.map((item) => item.seq), [4]);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("service: kill is terminal, killed names cannot be reused, and park reports the block", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-kill-"));
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-21T00:00:00.000Z",
			runtime: { spawn: async (input) => ({ conversationId: `conv-${input.name}` }), resume: async () => {} },
		});
		await service.initialize();
		await service.add({ name: "docs", brief: "Write the README." });

		// A post that names it must refuse the park.
		await service.post({ agent: "coordinator", text: "@docs one more section" });
		const blocked = await service.park("docs");
		assert.equal(blocked.wake, true);

		await service.kill("docs");
		assert.equal(service.snapshot().members.docs.phase, "killed");
		await assert.rejects(() => service.add({ name: "docs", brief: "again" }), /already exists|killed/);
		await assert.rejects(() => service.kill("coordinator"), /cannot kill/);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("service: wait resolves on the first post that concerns the member, and times out empty", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-wait-"));
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-21T00:00:00.000Z",
			runtime: { spawn: async (input) => ({ conversationId: `conv-${input.name}` }), resume: async () => {} },
		});
		await service.initialize();
		await service.add({ name: "parser", brief: "wait for work" });

		const timedOut = await service.wait("parser", { since: 1, mentionsOnly: true, timeoutMs: 10 });
		assert.equal(timedOut.timedOut, true);
		assert.deepEqual(timedOut.posts, []);

		const pending = service.wait("parser", { since: 1, mentionsOnly: true, timeoutMs: 5000 });
		await service.post({ agent: "coordinator", text: "unrelated update" });
		await service.post({ agent: "coordinator", text: "@parser now you can start" });
		const woke = await pending;
		assert.equal(woke.timedOut, false);
		// The wake carries every unread post in view, not only the one that rang the bell.
		assert.deepEqual(woke.posts.map((item) => item.seq), [2, 3]);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});


test("tools: four descriptors with JSON Schema parameters, wired to the service", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-tools-"));
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-21T00:00:00.000Z",
			runtime: { spawn: async (input) => ({ conversationId: `conv-${input.name}` }), resume: async () => {} },
		});
		await service.initialize();
		await service.add({ name: "parser", brief: "own src/parser.rs" });

		const tools = createSwarmTools({ service, self: "coordinator" });
		assert.deepEqual(tools.map((tool) => tool.name), ["swarm", "post_message", "read_board", "swarm_wait"]);
		const postTool = tools.find((tool) => tool.name === "post_message");
		assert.equal(postTool.parameters.type, "object");
		assert.equal(typeof postTool.parameters.properties.text, "object");

		const posted = JSON.parse((await postTool.execute({ text: "@parser go" })).content[0].text);
		assert.equal(posted.agent, "coordinator");
		assert.equal(posted.seq, 2);

		const readTool = tools.find((tool) => tool.name === "read_board");
		const view = JSON.parse((await readTool.execute({ since: 0 })).content[0].text);
		assert.deepEqual(view.posts.map((item) => item.seq), [1, 2]);

		const statusTool = tools.find((tool) => tool.name === "swarm");
		const status = JSON.parse((await statusTool.execute({ action: "status" })).content[0].text);
		assert.ok(status.members.some((member) => member.name === "parser"));
		await assert.rejects(async () => await statusTool.execute({ action: "kill" }), /requires name/);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("release keeps the cursor, so the same post can wake the member again", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-release-"));
	const resumed = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-21T00:00:00.000Z",
			runtime: {
				spawn: async (input) => ({ conversationId: `conv-${input.name}` }),
				resume: async (input) => { resumed.push(input); },
			},
		});
		await service.initialize();
		await service.add({ name: "docs", brief: "write the README" });
		await settle();
		await service.acknowledge("docs");
		await service.post({ agent: "coordinator", text: "@docs start now" });
		await settle();
		assert.equal(service.snapshot().members.docs.lastReadSeq, 1);

		// A failed turn must not consume the assignment.
		await service.release("docs");
		assert.equal(service.snapshot().members.docs.phase, "waiting");
		assert.equal(service.snapshot().members.docs.lastReadSeq, 1);
		await settle();
		assert.deepEqual(resumed.map(({ posts }) => posts.map(({ seq }) => seq)), [[1], [2], [2]]);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});


test("同一帖烧掉三次回合就停止自动重试，而不是无限重放", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-retry-cap-"));
	const resumed = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-21T00:00:00.000Z",
			runtime: {
				spawn: async (input) => ({ conversationId: `conv-${input.name}` }),
				resume: async (input) => { resumed.push(input); },
			},
		});
		await service.initialize();
		await service.add({ name: "docs", brief: "write the README" });
		await settle();
		await service.acknowledge("docs");
		await service.post({ agent: "coordinator", text: "@docs start now" });
		await settle();
		const before = resumed.length; // the brief and first delivery

		// Each failed turn replays the same post: the first two retries still run ...
		await service.release("docs");
		await settle();
		assert.equal(resumed.length, before + 1);
		await service.release("docs");
		await settle();
		assert.equal(resumed.length, before + 2);

		// ... the third failure pauses the retry instead of burning a fourth turn.
		await service.release("docs");
		await settle();
		assert.equal(resumed.length, before + 2);
		const paused = service.status().members.find((member) => member.name === "docs");
		assert.equal(paused.failures, 3);
		assert.equal(paused.lastReadSeq, 1, "the assignment is not consumed by the pause");

		// A new post is new work: the count starts over and the member wakes again.
		await service.post({ agent: "coordinator", text: "@docs try again with the new outline" });
		await settle();
		assert.equal(resumed.length, before + 3);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("重启后残留的 working 会被复位，否则这些泳道永远不再被唤醒", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-revive-"));
	const resumed = [];
	let service;
	try {
		const store = createFileSwarmStore(root);
		await store.ensure();
		// A roster left behind by a process that quit mid-turn.
		await store.writeRoster({
			title: "stale",
			members: {
				coordinator: { name: "coordinator", conversationId: "conv-coordinator", role: "coordinator", phase: "waiting", wakeMode: "anything", channels: null, model: null, lastReadSeq: 0, waitSince: 0, lastNudgedSeq: 0, lastParkBlockedSeq: 0, killed: false },
				stranded: { name: "stranded", conversationId: "conv-stranded", role: "worker", phase: "working", wakeMode: "mentions", channels: null, model: null, lastReadSeq: 0, waitSince: 0, lastNudgedSeq: 0, lastParkBlockedSeq: 0, killed: false },
			},
		});
		service = createSwarmService({
			store,
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-23T00:00:00.000Z",
			runtime: { spawn: async (input) => ({ conversationId: `conv-${input.name}` }), resume: async (input) => { resumed.push(input.name); } },
		});
		await service.initialize();
		assert.equal(service.snapshot().members.stranded.phase, "waiting");
		// And it can be woken again, which is the whole point of clearing the flag.
		await service.post({ agent: "coordinator", text: "@stranded pick this up" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(resumed, ["stranded"]);
	} finally {
		service?.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		await cleanup(root);
	}
});

test("没抢到 worker 槽位不算失败：不记熔断次数，也不暂停泳道", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-capacity-"));
	const resumed = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-23T00:00:00.000Z",
			runtime: {
				spawn: async (input) => ({ conversationId: `conv-${input.name}` }),
				resume: async (input) => { resumed.push(input.name); },
			},
		});
		await service.initialize();
		await service.add({ name: "docs", brief: "write the README" });
		await settle();
		await service.post({ agent: "coordinator", text: "@docs start now" });
		await settle();
		for (let round = 0; round < 3; round += 1) {
			await service.release("docs", { capacity: true });
			await settle();
		}
		const member = service.status().members.find((entry) => entry.name === "docs");
		assert.equal(member.failures, 0, "capacity waits never count as failures");
		assert.notEqual(member.phase, "killed");
		// The work is still pending, so the lane is still wakeable — the point of the whole fix.
		const before = resumed.length;
		await service.release("docs", { capacity: true });
		await settle();
		assert.ok(resumed.length > before, "a capacity release puts the same post back in the queue");
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("/swarm 是需求，不是点名：谁来干、几个，由协调者决定", () => {
	assert.deepEqual(parseSwarmCommand("/swarm"), { kind: "status" });
	assert.deepEqual(parseSwarmCommand("/swarm status"), { kind: "status" });

	// 整段需求原样带上，不当成员名解析
	assert.deepEqual(parseSwarmCommand("/swarm 修一下 lexer 测试"), { kind: "requirement", body: "修一下 lexer 测试" });
	assert.deepEqual(parseSwarmCommand("  /swarm   把 parser 的三个用例修掉  "), { kind: "requirement", body: "把 parser 的三个用例修掉" });
	assert.equal(parseSwarmCommand("/swarm 第一行\n第二行").body, "第一行\n第二行");

	// `@` 属于文件引用，不参与派活；也不是 swarm 命令
	assert.equal(parseSwarmCommand("@parser fix it"), null);
	assert.equal(parseSwarmCommand("/swarmer fix it"), null);
	assert.equal(parseSwarmCommand("请 swarm 一下"), null);

	// 只读守卫开关本身就是一条命令
	assert.deepEqual(parseSwarmCommand("/swarm guard on"), { kind: "guard", enabled: true });
	assert.deepEqual(parseSwarmCommand("/swarm guard off"), { kind: "guard", enabled: false });
	assert.deepEqual(parseSwarmCommand("/swarm guard"), { kind: "requirement", body: "guard" });

	const brief = renderSwarmBrief("修一下 lexer");
	assert.ok(brief.includes("自己决定要几个 worker"), brief);
	assert.ok(brief.includes("修一下 lexer"));
	assert.ok(brief.includes("brief"));
});

test("service: coordinator waits for all active workers before waking once with every accumulated report", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-coord-wait-"));
	const coordinatorWakes = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-27T01:00:00.000Z",
			runtime: {
				async spawn(input) { return { conversationId: `conv-${input.name}` }; },
				async resume(input) {
					if (input.name === "coordinator") {
						coordinatorWakes.push(input.posts.map((item) => item.seq));
						await service.acknowledge("coordinator");
					}
				},
			},
		});
		await service.initialize();
		await service.park("coordinator");
		await service.add({ name: "recon", brief: "Recon target" });
		await service.add({ name: "binscan", brief: "Inspect binary" });
		await service.add({ name: "config", brief: "Inspect config" });
		await settle();

		// First worker reports and finishes while two siblings are still working -> no premature summary.
		await service.post({ agent: "recon", text: "recon complete" });
		await service.acknowledge("recon");
		await settle();
		assert.deepEqual(coordinatorWakes, [], "coordinator must stay parked while binscan and config are working");

		// Second worker reports and finishes while config is still working -> still wait.
		await service.post({ agent: "binscan", text: "binscan complete" });
		await service.acknowledge("binscan");
		await settle();
		assert.deepEqual(coordinatorWakes, [], "coordinator must stay parked while config is working");

		// Last worker reports and finishes -> coordinator wakes ONCE with all 3 reports together.
		await service.post({ agent: "config", text: "config complete" });
		await service.acknowledge("config");
		await settle();
		assert.equal(coordinatorWakes.length, 1, "coordinator must wake exactly once after all workers settle");
		assert.deepEqual(coordinatorWakes[0], [4, 5, 6], "single coordinator wake carries every accumulated worker report");
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("service: coordinator wakes cleanly when the last remaining worker is killed or pauses after 3 failures", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-coord-kill-"));
	const coordinatorWakes = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-27T01:05:00.000Z",
			runtime: {
				async spawn(input) { return { conversationId: `conv-${input.name}` }; },
				async resume(input) {
					if (input.name === "coordinator") {
						coordinatorWakes.push(input.posts.map((item) => item.seq));
						await service.acknowledge("coordinator");
					}
				},
			},
		});
		await service.initialize();
		await service.park("coordinator");
		await service.add({ name: "fast", brief: "Fast scan" });
		await service.add({ name: "broken", brief: "Failing scan" });
		await service.add({ name: "hung", brief: "Killed scan" });
		await settle();

		await service.post({ agent: "fast", text: "fast done" });
		await service.acknowledge("fast");
		await settle();
		assert.equal(coordinatorWakes.length, 0);

		// `broken` fails 3 times and pauses with atomic lastError recording; `hung` is still working.
		await service.release("broken", { error: new Error("Pi run exceeded the 80-tool-call budget") });
		await settle();
		await service.release("broken", { error: new Error("Pi run exceeded the 80-tool-call budget") });
		await settle();
		await service.release("broken", { error: new Error("Pi run exceeded the 80-tool-call budget") });
		await settle();
		const broken = service.status().members.find((entry) => entry.name === "broken");
		assert.equal(broken.failures, 3);
		assert.equal(broken.lastError, "Pi run exceeded the 80-tool-call budget");
		assert.equal(coordinatorWakes.length, 0, "hung worker is still active");

		// Killing the last active worker triggers coordinator consolidation immediately.
		await service.kill("hung");
		await settle();
		assert.equal(coordinatorWakes.length, 1, "killing last active worker wakes coordinator");
		assert.deepEqual(coordinatorWakes[0], [4]);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("swarm-ops: budget exhaustion escalates worker retries into soft and hard wrap-up convergence modes", async () => {
	const { isSwarmBudgetError, resolveSwarmWrapUpMode, renderSwarmMemberDigest } = await import("../dist/swarm-ops.js");
	assert.equal(isSwarmBudgetError("Pi run exceeded the 80-tool-call budget"), true);
	assert.equal(isSwarmBudgetError("Pi run exceeded the 900000ms time budget"), true);
	assert.equal(isSwarmBudgetError("Pi run exceeded the 64000-token budget"), true);
	assert.equal(isSwarmBudgetError("network ECONNRESET"), false);
	assert.equal(isSwarmBudgetError(null), false);

	assert.equal(resolveSwarmWrapUpMode(0, "Pi run exceeded the 80-tool-call budget"), "none");
	assert.equal(resolveSwarmWrapUpMode(1, "network ECONNRESET"), "none");
	assert.equal(resolveSwarmWrapUpMode(1, "Pi run exceeded the 80-tool-call budget"), "soft");
	assert.equal(resolveSwarmWrapUpMode(2, "Pi run exceeded the 80-tool-call budget"), "hard");

	const posts = [post(1, "coordinator", "@config-surface inspect zed settings", { kind: "brief" })];
	const initial = renderSwarmMemberDigest("config-surface", posts);
	assert.match(initial, /Execution budget: 80 tool calls max/);
	assert.doesNotMatch(initial, /WRAP-UP MODE/);

	const soft = renderSwarmMemberDigest("config-surface", posts, {
		wrapUpMode: "soft",
		failures: 1,
		lastError: "Pi run exceeded the 80-tool-call budget",
	});
	assert.match(soft, /\[WRAP-UP MODE — RETRY #1\]/);
	assert.match(soft, /80-tool-call budget/);
	assert.match(soft, /post_message/);

	const hard = renderSwarmMemberDigest("config-surface", posts, {
		wrapUpMode: "hard",
		failures: 2,
		lastError: "Pi run exceeded the 80-tool-call budget",
	});
	assert.match(hard, /\[URGENT WRAP-UP MODE — FINAL ATTEMPT\]/);
	assert.match(hard, /exploration tools are intentionally disabled/);
	assert.match(hard, /post_message/);
});

test("tools: swarm add with tasks shards into <name>-1..n and renderSwarmBrief states dispatch tool boundaries", async () => {
	const brief = renderSwarmBrief("梳理项目路线图");
	assert.match(brief, /没有本地读写或 bash 工具/);
	assert.match(brief, /至少派 1 个 worker/);

	const root = await mkdtemp(join(tmpdir(), "swarm-tasks-shard-"));
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-27T01:50:00.000Z",
			runtime: {
				async spawn(input) { return { conversationId: `conv-${input.name}` }; },
				async resume() {},
			},
		});
		await service.initialize();
		const tools = createSwarmTools({ service, self: "coordinator" });
		const swarmTool = tools.find((tool) => tool.name === "swarm");
		const out = JSON.parse((await swarmTool.execute({
			action: "add",
			name: "audit",
			brief: "Check module invariants",
			tasks: ["packages/superagent", "apps/node-daemon"],
		})).content[0].text);
		assert.deepEqual(out.members.map((m) => m.name), ["audit-1", "audit-2"]);
		const board = service.snapshot().posts;
		assert.equal(board.length, 2);
		assert.match(board[0].text, /^@audit-1 .*Assigned slice \(1\/2\): packages\/superagent/s);
		assert.match(board[1].text, /^@audit-2 .*Assigned slice \(2\/2\): apps\/node-daemon/s);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});

test("service: markWorking prevents coordinator summary from racing a follow-up dispatch turn", async () => {
	const root = await mkdtemp(join(tmpdir(), "swarm-coord-round2-"));
	const coordinatorWakes = [];
	let service;
	try {
		service = createSwarmService({
			store: createFileSwarmStore(root),
			coordinatorConversationId: "conv-coordinator",
			now: () => "2026-11-27T01:52:00.000Z",
			runtime: {
				async spawn(input) { return { conversationId: `conv-${input.name}` }; },
				async resume(input) {
					if (input.name === "coordinator") {
						coordinatorWakes.push(input.posts.map((p) => p.seq));
						await service.acknowledge("coordinator");
					}
				},
			},
		});
		await service.initialize();
		await service.park("coordinator");
		assert.equal(service.snapshot().members.coordinator.phase, "waiting");

		// Round 2 dispatch begins: coordinator is marked working while spawning workers.
		await service.markWorking("coordinator");
		await service.add({ name: "fast", brief: "Quick check" });
		await settle();
		await service.post({ agent: "fast", text: "quick check done" });
		await service.acknowledge("fast");
		await settle();
		// Coordinator is still mid-dispatch, so async wake must NOT fire concurrently.
		assert.deepEqual(coordinatorWakes, []);

		// Once dispatch finishes and coordinator parks, parkDecision surfaces the ready report.
		const decision = await service.park("coordinator");
		assert.equal(decision.wake, true);
		assert.equal(decision.seq, 2);
	} finally {
		service?.stop();
		await settle();
		await cleanup(root);
	}
});
