import { randomUUID } from "node:crypto";

import { SwarmMemberSchema, SwarmMetaSchema, isReservedName, type SwarmMember, type SwarmPost, type SwarmRole } from "./contracts.js";
import { createSwarmBoard, type SwarmBoard } from "./board.js";
import { defaultChannelsForRole, effectiveChannels, mentions, normalizeChannel, seesPost, subscriberChannels } from "./mentions.js";
import { createWakeEngine, decideWake, fastForwardAuthor, parkDecision, type WakeDecision } from "./wake.js";
import type { SwarmStore } from "./store.js";

/**
 * Swarm application service.
 *
 * The service owns the roster, the board and the park/wake bookkeeping. It owns no agent
 * runtime: spawning a conversation, resuming it and killing it are `SwarmRuntimePort` calls,
 * so the same service drives Pi today and anything else later.
 */

export type SwarmRuntimePort = {
	/** Start a fresh conversation for a member. No model call until the brief is delivered. */
	spawn(input: {
		name: string;
		brief: string;
		model: string | null;
		channels: string[];
		fork?: string;
		workspace?: "inherit" | "share" | "branch";
	}): Promise<{ conversationId: string }>;
	/** Resume a parked member and hand it the posts it was woken for. */
	resume(input: { name: string; conversationId: string; posts: SwarmPost[] }): Promise<void>;
	kill?(input: { name: string; conversationId: string }): Promise<void> | void;
};

export type SwarmServiceOptions = {
	store: SwarmStore;
	runtime: SwarmRuntimePort;
	/** Conversation the coordinator runs in; the swarm is scoped to it. */
	coordinatorConversationId: string;
	title?: string;
	now?: () => string;
	idFactory?: () => string;
	onError?: (name: string, error: unknown) => void;
};

export type MemberStatus = {
	name: string;
	role: SwarmRole;
	phase: string;
	wakeMode: string;
	model: string | null;
	channels: string[];
	conversationId: string;
	lastReadSeq: number;
	unread: number;
	/** why this member last failed to run, null once it runs again */
	lastError?: string | null;
	/** consecutive failures at the same post; three of them stop the automatic retry */
	failures?: number;
};

const TERMINAL = "killed" as const;
/** Turns that die on the same post before the automatic retry stops and waits for a human. */
const MAX_TURN_FAILURES = 3;

export function createSwarmService(options: SwarmServiceOptions) {
	const now = options.now ?? (() => new Date().toISOString());
	const idFactory = options.idFactory ?? (() => randomUUID());
	const { store, runtime } = options;
	const board: SwarmBoard = createSwarmBoard();
	const waiters = new Map<string, Set<{ since: number; mentionsOnly: boolean; settle: (posts: SwarmPost[]) => void; timer?: ReturnType<typeof setTimeout> }>>();
	let roster: { title: string; members: Record<string, SwarmMember> } = { title: options.title ?? "", members: {} };
	let loaded = false;

	const members = () => Object.values(roster.members);
	const names = () => members().map((member) => member.name);

	const engine = createWakeEngine({
		members,
		posts: () => board.posts,
		nudge(name, seq) {
			const member = roster.members[name];
			if (!member) return;
			roster.members[name] = { ...member, lastNudgedSeq: Math.max(member.lastNudgedSeq, seq) };
		},
		async wake(member, decision) {
			const current = roster.members[member.name];
			if (!current) return;
			const posts = board.posts.filter((post) => post.seq <= decision.seq && post.seq > current.lastReadSeq);
			// Waking is not reading: only `acknowledge` moves `lastReadSeq`, so a park guard still
			// sees the assignment it has not finished, and a crash mid-turn replays it.
			roster.members[current.name] = { ...current, phase: "working", lastNudgedSeq: decision.seq };
			await persistRoster();
			try {
				await runtime.resume({ name: current.name, conversationId: current.conversationId, posts });
				const done = roster.members[current.name];
				if (done?.lastError) {
					roster.members[current.name] = { ...done, lastError: null };
					await persistRoster().catch(() => undefined);
				}
			} catch (error) {
				// A failed resume must not leave the member stuck in `working`, or it never wakes again.
				const latest = roster.members[current.name];
				await recordError(current.name, error);
				if (latest?.phase === "working" && !latest.killed) await release(current.name);
				throw error;
			}
		},
		onError: options.onError,
	});

	async function persistRoster(): Promise<void> {
		await store.writeRoster({ title: roster.title, members: roster.members });
	}

	/**
	 * Remember why a member could not run. A worker that fails to start and then sits in `waiting`
	 * looks identical to a worker with nothing to do, so the reason has to survive on the roster.
	 */
	async function recordError(name: string, error: unknown): Promise<void> {
		const current = roster.members[name];
		if (!current) return;
		const message = error instanceof Error ? error.message : String(error);
		roster.members[name] = { ...current, lastError: message.slice(0, 500) };
		await persistRoster().catch(() => undefined);
	}

	function require(name: string): SwarmMember {
		const member = roster.members[name];
		if (!member) throw new Error(`unknown swarm member: ${name}`);
		return member;
	}

	function assertNameAvailable(name: string): void {
		if (isReservedName(name)) throw new Error(`name is reserved: ${name}`);
		if (roster.members[name]) throw new Error(`member already exists: ${name}`);
		// A killed name is never reused, so history stays unambiguous.
		if (Object.values(roster.members).some((member) => member.name === name && member.killed)) {
			throw new Error(`killed names cannot be reused: ${name}`);
		}
	}

	async function initialize(): Promise<void> {
		if (loaded) return;
		await store.ensure();
		const meta = await store.readMeta();
		if (!meta) {
			await store.writeMeta(
				SwarmMetaSchema.parse({
					version: 1,
					swarmId: idFactory(),
					coordinatorConversationId: options.coordinatorConversationId,
					title: options.title ?? "",
					backend: "local",
					createdAt: now(),
				}),
			);
		}
		roster = await store.readRoster();
		board.load(await store.readPosts());
		if (!roster.members.coordinator) {
			roster.members.coordinator = SwarmMemberSchema.parse({
				name: "coordinator",
				conversationId: options.coordinatorConversationId,
				role: "coordinator",
				phase: "working",
				// The coordinator owns the board: it must see every report, including the ones a
				// worker posts without naming anyone. "mentions" left those reports stranded on the
				// board forever, which is what "no unified answer came back to the leader" looked like.
				wakeMode: "anything",
				channels: null,
				model: null,
				lastReadSeq: board.head(),
				waitSince: board.head(),
				lastNudgedSeq: board.head(),
				lastParkBlockedSeq: 0,
				killed: false,
			});
			await persistRoster();
		}
		// A process start cannot inherit a running turn: every `working` member was left mid-turn by
		// the previous process (a quit, a crash, an update). Nothing else ever clears it, so those
		// lanes stayed "busy" forever, never woke again and silently swallowed every dispatch.
		const stranded = members().filter((member) => member.phase === "working");
		if (stranded.length > 0) {
			for (const member of stranded) roster.members[member.name] = { ...member, phase: "waiting" };
			await persistRoster();
			console.warn(`[swarm] revived ${stranded.length} lane(s) left working by the previous process: ${stranded.map((member) => member.name).join(", ")}`);
		}
		// Failure stamps do not survive a restart either: a lane that was paused for three bad turns
		// in the previous process stays silent forever otherwise, because the same post it choked on
		// is the one still waiting for it.
		const stuck = members().filter((member) => (member.failures ?? 0) > 0 || member.lastParkBlockedSeq > 0);
		if (stuck.length > 0) {
			for (const member of stuck) roster.members[member.name] = { ...member, failures: 0, failuresAtSeq: 0, lastParkBlockedSeq: 0 };
			await persistRoster();
			console.warn(`[swarm] cleared stale failure stamps on ${stuck.length} lane(s): ${stuck.map((member) => member.name).join(", ")}`);
		}
		loaded = true;
	}

	/** Append a post, advance its author, wake whoever it concerns, settle waiters. */
	async function post(input: { agent: string; text: string; channel?: string; kind?: SwarmPost["kind"]; control?: SwarmPost["control"]; notify?: boolean }): Promise<SwarmPost> {
		await initialize();
		const author = roster.members[input.agent];
		const appended = board.append({
			agent: input.agent,
			text: input.text,
			kind: input.kind ?? "post",
			...(input.channel ? { channel: normalizeChannel(input.channel) } : {}),
			...(input.control ? { control: input.control } : {}),
			at: now(),
		});
		await store.appendPost(appended);
		if (author) {
			roster.members[author.name] = fastForwardAuthor(author, appended);
			await persistRoster();
		}
		settleWaiters(appended);
		if (input.notify !== false) engine.notify();
		return appended;
	}

	function settleWaiters(post: SwarmPost): void {
		for (const [name, set] of waiters) {
			const member = roster.members[name];
			if (!member) continue;
			for (const waiter of [...set]) {
				if (post.seq <= waiter.since) continue;
				if (!seesPost(member, post)) continue;
				if (waiter.mentionsOnly && !mentions(post, name, names())) continue;
				if (waiter.timer) clearTimeout(waiter.timer);
				set.delete(waiter);
				if (set.size === 0) waiters.delete(name);
				waiter.settle(board.posts.filter((item) => item.seq > waiter.since && seesPost(member, item)));
			}
		}
	}

	async function add(input: {
		name: string;
		brief: string;
		model?: string;
		channels?: string[];
		role?: SwarmRole;
		fork?: string;
		workspace?: "inherit" | "share" | "branch";
	}): Promise<{ name: string; conversationId: string; channels: string[]; briefSeq: number }> {
		await initialize();
		assertNameAvailable(input.name);
		const role = input.role ?? "worker";
		const channels = (input.channels ?? defaultChannelsForRole(role)).map(normalizeChannel);
		const spawned = await runtime.spawn({
			name: input.name,
			brief: input.brief,
			model: input.model ?? null,
			channels,
			...(input.fork ? { fork: input.fork } : {}),
			...(input.workspace ? { workspace: input.workspace } : {}),
		});
		const member = SwarmMemberSchema.parse({
			name: input.name,
			conversationId: spawned.conversationId,
			role,
			phase: "waiting",
			wakeMode: "mentions",
			channels,
			model: input.model ?? null,
			lastReadSeq: board.head(),
			waitSince: board.head(),
			lastNudgedSeq: board.head(),
			lastParkBlockedSeq: 0,
			killed: false,
		});
		roster.members[input.name] = member;
		await persistRoster();
		// Use the same wake path for the initial brief and later assignments. Only
		// acknowledgement advances the read cursor once the turn has completed.
		const brief = await post({
			agent: "coordinator",
			text: `@${input.name} ${input.brief}`,
			channel: channels[0] ?? "main",
			kind: "brief",
			notify: false,
		});
		engine.notify();
		return { name: input.name, conversationId: spawned.conversationId, channels, briefSeq: brief.seq };
	}

	async function kill(name: string): Promise<{ name: string; killed: true }> {
		await initialize();
		const member = require(name);
		if (member.role === "coordinator") throw new Error("cannot kill the coordinator");
		if (member.killed) return { name, killed: true };
		roster.members[name] = { ...member, killed: true, phase: TERMINAL };
		await persistRoster();
		await runtime.kill?.({ name, conversationId: member.conversationId });
		engine.notify();
		return { name, killed: true };
	}

	async function setModel(name: string, model: string): Promise<{ name: string; model: string }> {
		await initialize();
		const member = require(name);
		if (member.phase === "working") throw new Error(`member is working, wait for it to park: ${name}`);
		roster.members[name] = { ...member, model };
		await persistRoster();
		return { name, model };
	}

	async function setTitle(title: string): Promise<{ title: string }> {
		await initialize();
		roster.title = title;
		const meta = await store.readMeta();
		if (meta) await store.writeMeta({ ...meta, title });
		await persistRoster();
		return { title };
	}

	async function channel(input: { op: "create" | "archive" | "subscribe" | "unsubscribe"; channel: string; topic?: string; members?: string[] }): Promise<SwarmPost> {
		await initialize();
		if (normalizeChannel(input.channel) === "main") throw new Error("@#main is not a channel; use @all");
		return post({
			agent: "coordinator",
			text: `[channel ${input.op}] #${normalizeChannel(input.channel)}${input.topic ? ` — ${input.topic}` : ""}`,
			kind: "control",
			control: {
				op: input.op,
				channel: normalizeChannel(input.channel),
				...(input.topic ? { topic: input.topic } : {}),
				...(input.members ? { members: input.members } : {}),
			},
		});
	}

	function status(): { title: string; head: number; members: MemberStatus[] } {
		return {
			title: roster.title,
			head: board.head(),
			members: members().map((member) => ({
				name: member.name,
				role: member.role,
				phase: member.phase,
				wakeMode: member.wakeMode,
				model: member.model,
				channels: effectiveChannels(member),
				conversationId: member.conversationId,
				lastReadSeq: member.lastReadSeq,
				unread: board.unreadFor(member).length,
				lastError: member.lastError ?? null,
				failures: member.failures ?? 0,
			})),
		};
	}

	function read(name: string, input: { since?: number; channel?: string; limit?: number } = {}): { posts: SwarmPost[]; head: number } {
		const member = require(name);
		return board.visibleTo(member, { since: input.since ?? member.lastReadSeq, ...(input.channel ? { channel: input.channel } : {}), ...(input.limit ? { limit: input.limit } : {}) });
	}

	/**
	 * Mark what the member actually read as read. Called when a turn ends.
	 *
	 * The default target is `lastNudgedSeq` — the newest post it was woken for — not the board
	 * head, so a post that arrived mid-turn stays unread and wakes it again.
	 */
	async function acknowledge(name: string, seq?: number): Promise<{ name: string; lastReadSeq: number }> {
		await initialize();
		const member = require(name);
		const delivered = seq ?? (member.lastNudgedSeq > 0 ? member.lastNudgedSeq : board.head());
		const target = Math.min(delivered, board.head());
		roster.members[name] = {
			...member,
			lastReadSeq: Math.max(member.lastReadSeq, target),
			phase: member.phase === "working" ? "waiting" : member.phase,
			failures: 0,
			failuresAtSeq: member.lastNudgedSeq,
		};
		await persistRoster();
		engine.notify();
		return { name, lastReadSeq: roster.members[name]!.lastReadSeq };
	}

	/**
	 * Release a member whose turn failed.
	 *
	 * Unlike `acknowledge` this keeps the cursor, so the work is replayed rather than lost, and
	 * unlike `park` it does not set the blocked marker, so the same post can wake it again — once
	 * it is retried. A post that kills three turns in a row stops waking the member: without that,
	 * a broken turn (bad prompt, missing tool, upstream refusing) replays forever and each attempt
	 * is a full turn of wall-clock and tokens. The reason stays on `lastError` so the lane shows a
	 * stopped worker instead of a busy one, and any new post starts the count over.
	 */
	async function release(name: string, options: { capacity?: boolean; error?: unknown } = {}): Promise<{ name: string; phase: string }> {
		await initialize();
		const member = require(name);
		// A lane that never got to run is not a lane that failed. The daemon refuses a turn when no
		// worker slot is free, and counting that as a failure made a busy machine look like a broken
		// worker — three refusals in a row even paused the lane.
		if (options.capacity) {
			roster.members[name] = { ...member, phase: member.killed ? "killed" : "waiting" };
			await persistRoster();
			engine.notify();
			return { name, phase: roster.members[name]!.phase };
		}
		// The work this failure is about: the newest post it was woken for, or the next unread one
		// when the turn died before the wake engine could nudge it.
		const retrySeq = Math.max(member.lastNudgedSeq, member.lastReadSeq + 1);
		const samePost = member.failuresAtSeq === retrySeq;
		const failures = samePost ? (member.failures ?? 0) + 1 : 1;
		const spent = failures >= MAX_TURN_FAILURES && member.role !== "coordinator";
		const errorText = options.error !== undefined
			? (options.error instanceof Error ? options.error.message : String(options.error)).slice(0, 500)
			: undefined;
		roster.members[name] = {
			...member,
			phase: member.killed ? "killed" : "waiting",
			failures,
			failuresAtSeq: retrySeq,
			...(errorText !== undefined ? { lastError: errorText } : {}),
			...(spent ? { lastParkBlockedSeq: Math.max(member.lastParkBlockedSeq, retrySeq) } : {}),
		};
		if (spent) console.warn(`[swarm] ${name}: ${failures} failed turns on post #${retrySeq}, retry paused`);
		await persistRoster();
		engine.notify();
		return { name, phase: roster.members[name]!.phase };
	}

	/** Mark a member as actively mid-turn (e.g. coordinator running a follow-up dispatch turn). */
	async function markWorking(name: string): Promise<void> {
		await initialize();
		const member = require(name);
		if (member.killed || member.phase === "working") return;
		roster.members[name] = { ...member, phase: "working" };
		await persistRoster();
	}

	/** The stop hook: may this member park now, or is something still naming it? */
	async function park(name: string): Promise<WakeDecision> {
		await initialize();
		const member = require(name);
		const decision = parkDecision({ member, posts: board.posts, allNames: names(), members: members() });
		if (decision.wake) {
			roster.members[name] = { ...member, lastParkBlockedSeq: decision.seq };
			await persistRoster();
			return decision;
		}
		roster.members[name] = { ...member, phase: "waiting", waitSince: board.head() };
		await persistRoster();
		return decision;
	}

	/**
	 * Long-poll for new posts. Resolves on the first post that concerns the member, or on
	 * timeout with an empty list. A parked member costs nothing while this is pending.
	 */
	/**
	 * Long-poll for new posts. Resolves on the first post that concerns the member, or on
	 * timeout with an empty list.
	 */
	async function wait(name: string, input: { since?: number; mentionsOnly?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ posts: SwarmPost[]; head: number; timedOut: boolean }> {
		await initialize();
		const member = require(name);
		const since = input.since ?? member.lastReadSeq;
		const mentionsOnly = input.mentionsOnly ?? true;
		const immediate = board.posts.filter(
			(post) => post.seq > since && seesPost(member, post) && (!mentionsOnly || mentions(post, name, names())),
		);
		await store.writeRoster({ title: roster.title, members: { ...roster.members, [name]: { ...member, wakeMode: mentionsOnly ? "mentions" : "anything", waitSince: since } } });
		if (immediate.length > 0) return { posts: immediate, head: board.head(), timedOut: false };

		const timeoutMs = input.timeoutMs ?? 0;
		return await new Promise((resolve) => {
			const settle = (posts: SwarmPost[]) => {
				input.signal?.removeEventListener("abort", onAbort);
				resolve({ posts, head: board.head(), timedOut: posts.length === 0 });
			};
			const waiter = { since, mentionsOnly, settle } as { since: number; mentionsOnly: boolean; settle: (posts: SwarmPost[]) => void; timer?: ReturnType<typeof setTimeout> };
			const onAbort = () => {
				const set = waiters.get(name);
				set?.delete(waiter);
				if (set && set.size === 0) waiters.delete(name);
				if (waiter.timer) clearTimeout(waiter.timer);
				settle([]);
			};
			if (timeoutMs > 0) waiter.timer = setTimeout(onAbort, timeoutMs);
			input.signal?.addEventListener("abort", onAbort, { once: true });
			const set = waiters.get(name) ?? new Set();
			set.add(waiter);
			waiters.set(name, set);
		});
	}

	return {
		initialize,
		add,
		markWorking,
		park,
		kill,
		setModel,
		setTitle,
		channel,
		post,
		read,
		status,
		acknowledge,
		release,
		wait,
		/** Test/UI seam: the live board and roster. */
		snapshot: () => ({ title: roster.title, head: board.head(), posts: [...board.posts], members: { ...roster.members } }),
		/** Resume every member that a new post concerns; used after a restart. */
		async rehydrate(): Promise<Array<{ name: string; decision: WakeDecision }>> {
			await initialize();
			const allMembers = members();
			const decisions = allMembers.map((member) => ({ name: member.name, decision: decideWake({ member, posts: board.posts, allNames: names(), members: allMembers }) }));
			engine.notify();
			return decisions;
		},
		stop: () => engine.stop(),
		channelsOf: (name: string) => subscriberChannels(board.posts, name),
	};
}

export type SwarmService = ReturnType<typeof createSwarmService>;
