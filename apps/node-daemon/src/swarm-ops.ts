import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	createFileSwarmStore,
	createSwarmService,
	createSwarmTools,
	parseSwarmCommand,
	renderSwarmBrief,
	type SwarmMember,
	type SwarmPost,
	type SwarmService,
	type SwarmToolDescriptor,
} from "@aether/superagent/swarm";

import { trimLaneHistory } from "./agent/auto-compact.js";
import { createFilesystemCapabilityTools } from "./agent/capability-gateway.js";
import { getAppSettings, updateAppSettings } from "./conversation-config.js";
import { applyMutationGuard, isCoordinatorGuardEnabled, type MutationGuardState } from "./agent/swarm-guard.js";
import { beginActivity, readActivity } from "./agent/activity.js";
import { isPiWorkerCapacityError } from "./safety-ops.js";
import { adoptSwarmWorktree, allocateSwarmWorktree, discardSwarmWorktree, listSwarmAdoptions, listSwarmWorktrees } from "./swarm-worktree.js";
import { loadAetherPiModelConfig, parseModelReference } from "./agent/model-config.js";
import { runPiTurn } from "./agent/pi.js";
import { appendAgentMessage, readAgentHistory } from "./journal.js";
import { dataDir } from "./paths.js";
import { createSession, listSessions } from "./sessions.js";

/**
 * Swarm wiring for the node daemon.
 *
 * The collaboration state machine lives in `@aether/superagent/swarm`; this module supplies the
 * three things only the host can supply: how a member conversation is created, how it is woken
 * with a turn, and how its tools are registered.
 */

const swarmRoot = () => join(dataDir, "swarm");
const memberIndexDir = () => join(swarmRoot(), "members");

type MemberIndex = { coordinator: string; name: string };

const services = new Map<string, Promise<SwarmService>>();

async function writeMemberIndex(conversationId: string, entry: MemberIndex): Promise<void> {
	await mkdir(memberIndexDir(), { recursive: true });
	await writeFile(join(memberIndexDir(), `${conversationId}.json`), `${JSON.stringify(entry)}\n`, "utf8");
}

async function readMemberIndex(conversationId: string): Promise<MemberIndex | null> {
	try {
		const parsed: unknown = JSON.parse(await readFile(join(memberIndexDir(), `${conversationId}.json`), "utf8"));
		if (parsed && typeof parsed === "object") {
			const entry = parsed as Partial<MemberIndex>;
			if (typeof entry.coordinator === "string" && typeof entry.name === "string") return { coordinator: entry.coordinator, name: entry.name };
		}
		return null;
	} catch {
		return null;
	}
}

async function sessionById(sessionId: string) {
	return (await listSessions()).find((session) => session.sessionId === sessionId);
}

/**
 * One worker wake is a scoped assignment, not an open-ended session.
 *
 * A member used to inherit the interactive envelope (six hours, a thousand tool calls), so a
 * worker that wandered kept the whole swarm waiting for it. A wake now has to finish and report;
 * the failure counter in the service stops a member that keeps dying on the same post from
 * replaying a whole turn forever.
 */
const SWARM_MEMBER_BUDGET = { maxDurationMs: 15 * 60_000, maxToolCalls: 80 };
/** A summary turn only reads what the workers have already posted. */
const SWARM_SUMMARY_BUDGET = { maxDurationMs: 60_000, maxToolCalls: 1 };

async function laneModel(model?: string) {
	return model ? parseModelReference(model, (await loadAetherPiModelConfig()).providers) ?? model : undefined;
}
/** Trim restored history while keeping the most recent complete exchanges. */
function prepareLaneHistory(conversationId: string, history: AgentMessage[]): AgentMessage[] {
	const diet = trimLaneHistory(history);
	if (diet.elided > 0) {
		console.warn(`[swarm] ${conversationId}: prompt ${diet.before} → ${diet.after} chars`);
	}
	return diet.history;
}

function renderDigest(posts: readonly SwarmPost[]): string {
	const lines = posts.map((post) => `#${post.seq} ${post.agent}${post.channel ? ` (#${post.channel})` : ""}: ${post.text}`);
	return [
		`[swarm] ${posts.length} new board post(s). This is a shared board: reply with post_message, not with a private answer.`,
		"",
		...lines,
		"",
		"If a post names you, do the work and post the result. Name only the peer who acts next; do not broadcast.",
	].join("\n");
}

/**
 * One turn for one member.
 *
 * Waking is not reading: the board cursor only moves in `acknowledge`, so the engine can replay
 * the same posts if this turn fails.
 */
/**
 * Try this lane again once a worker slot frees up.
 *
 * `runPiTurn` already parks for up to a minute waiting for a slot; when even that is not enough the
 * lane must not be marked broken — it just never ran. Re-releasing after a jittered delay pushes the
 * same unread post back through the wake engine, which is the only way a waiting lane gets picked up
 * again (the engine wakes on board changes, not on a timer).
 */
function scheduleLaneRetry(coordinator: string, name: string): void {
	const delayMs = 4_000 + Math.floor(Math.random() * 5_000);
	const timer = setTimeout(() => {
		void swarmService(coordinator)
			.then((service) => service.release(name, { capacity: true }))
			.catch(() => undefined);
	}, delayMs);
	timer.unref();
}

async function runMemberTurn(input: { coordinator: string; name: string; conversationId: string; posts: SwarmPost[] }): Promise<void> {
	const service = await swarmService(input.coordinator);
	const session = await sessionById(input.conversationId);
	if (!session) throw new Error(`swarm member session is missing: ${input.conversationId}`);
	beginActivity(input.conversationId, `被唤醒：${input.posts.length} 条新板报`);
	const history = prepareLaneHistory(input.conversationId, await readAgentHistory(input.conversationId));
	// Every wake is a new instruction, not a continuation: `continue()` resumes an unfinished turn
	// and demands the transcript end on a user message, which is never true when a worker just
	// finished one. The session history still carries over, so context survives between wakes.
	const tools = [...(await createFilesystemCapabilityTools(session.cwd)), ...(await memberTools(input.conversationId))];
	let outcome: "done" | "failed" | "capacity" = "done";
	try {
		await runPiTurn({
			cwd: session.cwd,
			prompt: renderDigest(input.posts),
			model: await laneModel(session.model),
			// Aether's current swarm topology is flat: every roster member is a child of its
			// coordinator, and workers can only add siblings to that same roster.
			agentDepth: 1,
			history,
			tools,
			budget: SWARM_MEMBER_BUDGET,
			continueFromCheckpoint: false,
			codingMode: true,
			executionSource: "swarm_worker",
			uiSessionId: input.conversationId,
			onCheckpointMessage: async (message) => {
				if (message.role !== "system") await appendAgentMessage(input.conversationId, message);
			},
		});
	} catch (error) {
		if (isPiWorkerCapacityError(error)) {
			// The turn never started. Keep the work, keep the lane healthy, and queue a retry.
			outcome = "capacity";
			return;
		}
		outcome = "failed";
		throw error;
	} finally {
		// Success reads the board up to what was delivered; failure keeps the cursor so the same
		// posts wake it again instead of silently dropping the work.
		if (outcome === "capacity") {
			await service.release(input.name, { capacity: true });
			scheduleLaneRetry(input.coordinator, input.name);
		} else if (outcome === "failed") await service.release(input.name);
		else await service.acknowledge(input.name);
	}
}

/**
 * What the coordinator reads when it is handed the workers' reports.
 *
 * The dispatch turn deliberately ends without waiting, so the reports arrive later and land here:
 * one turn that turns N board posts into the single answer the user asked for.
 */
function renderCoordinatorSummary(posts: readonly SwarmPost[]): string {
	return [
		`[swarm] ${posts.length} 条 worker 回报已经到板上，现在给用户一份统一汇总：`,
		"",
		...posts.map((post) => `#${post.seq} ${post.agent}${post.channel ? ` (#${post.channel})` : ""}: ${post.text}`),
		"",
		"要求：结论先行，逐条说明哪个 worker 报了什么、彼此是否矛盾、还有哪些没做完。",
		"已经完成的工作不要重做。还有待办时在汇总中列出。",
	].join("\n");
}

/**
 * One consolidation turn for the coordinator.
 *
 * Same contract as a worker turn: success reads the board up to what was delivered, failure keeps
 * the cursor so the same reports are tried again instead of being dropped.
 */
async function runCoordinatorSummary(input: {
	coordinator: string;
	conversationId: string;
	posts: readonly SwarmPost[];
	onEvent?: (event: AgentSessionEvent) => void;
}): Promise<string> {
	const service = await swarmService(input.coordinator);
	const session = await sessionById(input.conversationId);
	if (!session) throw new Error(`swarm coordinator session is missing: ${input.conversationId}`);
	beginActivity(input.conversationId, `汇总 ${input.posts.length} 条 worker 回报`);
	const lastSeq = input.posts.at(-1)?.seq;
	let failed = false;
	let text = "";
	try {
		const result = await runPiTurn({
			cwd: session.cwd,
			prompt: renderCoordinatorSummary(input.posts),
			model: await laneModel(session.model),
			agentDepth: 0,
			textOnly: true,
			extensionsEnabled: false,
			budget: SWARM_SUMMARY_BUDGET,
			executionSource: "swarm_worker",
			uiSessionId: input.conversationId,
			onCheckpointMessage: async (message) => {
				if (message.role !== "system") await appendAgentMessage(input.conversationId, message);
			},
			...(input.onEvent ? { onEvent: input.onEvent } : {}),
		});
		text = result.text;
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		if (failed) await service.release("coordinator");
		else await service.acknowledge("coordinator", lastSeq);
	}
	return text;
}

/**
 * Close out a coordinator turn that the daemon ran on the user's behalf.
 *
 * A member's turn ends in `acknowledge`, which is what moves it out of `working`. The coordinator
 * runs its own turn in the chat, so nothing performed that step: it stayed `working` (= busy), the
 * scheduler treated every later `@coordinator` report as "busy, not now", and the workers' answers
 * never reached the user. Parking here restores the normal flow, and if the board already holds
 * reports, one consolidation turn produces the merged answer.
 */
export async function settleCoordinatorTurn(
	sessionId: string,
	options: { onEvent?: (event: AgentSessionEvent) => void; rounds?: number } = {},
): Promise<string | null> {
	const { coordinator, self } = await identify(sessionId);
	if (self !== "coordinator" || !swarmExists(coordinator)) return null;
	const service = await ready(coordinator);
	let summary: string | null = null;
	for (let round = 0; round < (options.rounds ?? 2); round += 1) {
		const decision = await service.park("coordinator");
		if (!decision.wake) return summary;
		const member = service.status().members.find((entry) => entry.name === "coordinator");
		const { posts } = service.read("coordinator", { since: member?.lastReadSeq ?? 0 });
		if (posts.length === 0) return summary;
		summary = await runCoordinatorSummary({
			coordinator,
			conversationId: sessionId,
			posts,
			...(options.onEvent ? { onEvent: options.onEvent } : {}),
		});
	}
	return summary;
}

export function swarmService(coordinatorSessionId: string): Promise<SwarmService> {
	const existing = services.get(coordinatorSessionId);
	if (existing) return existing;
	const created = (async () => {
		const coordinator = await sessionById(coordinatorSessionId);
		if (!coordinator) throw new Error(`unknown coordinator session: ${coordinatorSessionId}`);
		return createSwarmService({
			store: createFileSwarmStore(join(swarmRoot(), coordinatorSessionId)),
			coordinatorConversationId: coordinatorSessionId,
			runtime: {
				async spawn({ name, model: requestedModel }) {
					const model = requestedModel ?? coordinator.model;
					// Every lane works in its own worktree, so "who changed what" has one answer per
					// member and the result can be adopted or discarded as a unit. A workspace that
					// is not a Git repository falls back to the shared checkout.
					const isolation = await allocateSwarmWorktree({
						coordinator: coordinatorSessionId,
						name,
						baseCwd: coordinator.cwd,
					}).catch((error: unknown) => {
						console.warn(`[swarm] worktree isolation unavailable for ${name}: ${error instanceof Error ? error.message : String(error)}`);
						return { path: coordinator.cwd, branch: "", shared: true };
					});
					if (isolation.shared) console.warn(`[swarm] lane ${name} shares ${isolation.path}`);
					const session = await createSession({
						cwd: isolation.path,
						mode: "code",
						name: `swarm · ${name}`,
						...(model ? { model } : {}),
					});
					await writeMemberIndex(session.sessionId, { coordinator: coordinatorSessionId, name });
					return { conversationId: session.sessionId };
				},
				async resume({ name, conversationId, posts }) {
					await runMemberTurn({ coordinator: coordinatorSessionId, name, conversationId, posts });
				},
			},
		});
	})();
	services.set(coordinatorSessionId, created);
	created.catch(() => services.delete(coordinatorSessionId));
	return created;
}

/** A service whose durable state is loaded; read-only RPCs need this too. */
async function ready(coordinator: string): Promise<SwarmService> {
	const service = await swarmService(coordinator);
	await service.initialize();
	return service;
}

/** Resolve who a conversation is in its swarm, defaulting to "this session is a coordinator". */
async function identify(sessionId: string): Promise<{ coordinator: string; self: string }> {
	const member = await readMemberIndex(sessionId);
	return member ? { coordinator: member.coordinator, self: member.name } : { coordinator: sessionId, self: "coordinator" };
}

function toToolDefinition(descriptor: SwarmToolDescriptor): ToolDefinition {
	return {
		name: descriptor.name,
		label: descriptor.label,
		description: descriptor.description,
		parameters: Type.Unsafe(descriptor.parameters),
		execute: async (_id: string, args: unknown) => {
			const result = await descriptor.execute(args);
			return { content: result.content, details: undefined };
		},
	} as ToolDefinition;
}

/** Swarm tools for a conversation: a member gets its own identity, a chat session is a coordinator. */
export async function memberTools(sessionId: string): Promise<ToolDefinition[]> {
	const { coordinator, self } = await identify(sessionId);
	const service = await swarmService(coordinator);
	return createSwarmTools({ service, self }).map(toToolDefinition);
}

/**
 * Is the read-only coordinator guard on for this conversation?
 *
 * Off by default (`swarmCoordinatorReadOnly` in app_settings.json). It only bites when there is
 * something to delegate to: a coordinator with no live workers may edit freely.
 */
async function coordinatorGuardState(sessionId: string): Promise<MutationGuardState> {
	const { coordinator, self } = await identify(sessionId);
	if (self !== "coordinator") return { active: false, workers: 0 };
	if (!swarmExists(coordinator)) return { active: false, workers: 0 };
	const settings = await getAppSettings();
	if (!isCoordinatorGuardEnabled(settings)) return { active: false, workers: 0 };
	const members = (await ready(coordinator)).status().members;
	const workers = members.filter((member) => member.role !== "coordinator" && member.phase !== "killed").length;
	return { active: workers > 0, workers };
}

/** Append swarm tools to a session's tool set. Sessions without a swarm still get `swarm` to start one. */
export async function withSwarmTools(sessionId: string, tools: ToolDefinition[]): Promise<ToolDefinition[]> {
	try {
		const guarded = applyMutationGuard(tools, await coordinatorGuardState(sessionId));
		return [...guarded, ...(await memberTools(sessionId))];
	} catch (error) {
		// Swarm tooling must never make a normal conversation fail to start.
		console.warn(`[swarm] tools unavailable for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
		return tools;
	}
}

/* ------------------------------------------------------------------ */
/* RPC surface                                                         */
/* ------------------------------------------------------------------ */

/** Reading the pane must not create a swarm: state exists only once somebody starts one. */
function swarmExists(coordinator: string): boolean {
	return existsSync(join(swarmRoot(), coordinator, "swarm.json"));
}

async function memberStatus(coordinator: string, self: string) {
	if (!swarmExists(coordinator)) return { title: "", head: 0, self, members: [] };
	const service = await ready(coordinator);
	const status = service.status();
	return {
		title: status.title,
		head: status.head,
		self,
		members: status.members,
	};
}

export async function swarmStatus(sessionId: string) {
	const { coordinator, self } = await identify(sessionId);
	return await memberStatus(coordinator, self);
}

export async function swarmAdd(sessionId: string, input: { name: string; brief: string; model?: string; channels?: string[] }) {
	const { coordinator } = await identify(sessionId);
	const service = await ready(coordinator);
	return await service.add(input);
}

export async function swarmKill(sessionId: string, name: string) {
	const { coordinator } = await identify(sessionId);
	const service = await ready(coordinator);
	return await service.kill(name);
}

export async function swarmPost(sessionId: string, text: string, channel?: string) {
	const { coordinator, self } = await identify(sessionId);
	const service = await ready(coordinator);
	const post = await service.post({ agent: self, text, ...(channel ? { channel } : {}) });
	return { seq: post.seq, agent: post.agent, channel: post.channel ?? "main" };
}

export async function swarmRead(sessionId: string, input: { since?: number; channel?: string; limit?: number } = {}) {
	const { coordinator, self } = await identify(sessionId);
	const service = await ready(coordinator);
	return service.read(self, input);
}

export async function swarmWait(sessionId: string, input: { since?: number; mentionsOnly?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}) {
	const { coordinator, self } = await identify(sessionId);
	const service = await ready(coordinator);
	return await service.wait(self, input);
}

export async function swarmRelease(sessionId: string) {
	const { coordinator, self } = await identify(sessionId);
	const service = await ready(coordinator);
	return await service.release(self);
}

export async function swarmAcknowledge(sessionId: string, seq?: number) {
	const { coordinator, self } = await identify(sessionId);
	const service = await ready(coordinator);
	return await service.acknowledge(self, seq);
}

/** The stop hook: `{wake:true}` means something still names this member, so do not park it. */
export async function swarmPark(sessionId: string) {
	const { coordinator, self } = await identify(sessionId);
	const service = await ready(coordinator);
	return await service.park(self);
}

export async function swarmSnapshot(sessionId: string) {
	const { coordinator, self } = await identify(sessionId);
	if (!swarmExists(coordinator)) return { title: "", head: 0, self, posts: [], members: {} };
	const service = await ready(coordinator);
	const snapshot = service.snapshot();
	return { ...snapshot, self };
}

/**
 * Live "what is each member doing" for the lane pane.
 *
 * The board answers *what was reported*; this answers *what is running right now* — current tool
 * call, streaming text, and the last few events. Read-only and free: it never starts a turn.
 */
export async function swarmActivity(sessionId: string): Promise<{
	head: number;
	members: Record<string, {
		phase: string;
		unread: number;
		conversationId?: string;
		lastError?: string | null;
		failures: number;
		activity?: ReturnType<typeof readActivity>;
	}>;
}> {
	const { coordinator } = await identify(sessionId);
	if (!swarmExists(coordinator)) return { head: 0, members: {} };
	const service = await ready(coordinator);
	const status = service.status();
	const members: Record<string, {
		phase: string;
		unread: number;
		conversationId?: string;
		lastError?: string | null;
		failures: number;
		activity?: ReturnType<typeof readActivity>;
	}> = {};
	for (const member of status.members) {
		members[member.name] = {
			phase: member.phase,
			unread: member.unread,
			...(member.conversationId ? { conversationId: member.conversationId } : {}),
			lastError: member.lastError ?? null,
			failures: member.failures ?? 0,
			...(member.conversationId ? { activity: readActivity(member.conversationId) } : {}),
		};
	}
	return { head: status.head, members };
}

/** Member rows for the desktop pane, without exposing the whole board twice. */
export async function swarmMembers(sessionId: string): Promise<SwarmMember[]> {	const { coordinator } = await identify(sessionId);
	if (!swarmExists(coordinator)) return [];
	const service = await ready(coordinator);
	return Object.values(service.snapshot().members);
}


/**
 * Per-lane isolation state for the pane: branch, changed files, diff size, commits ahead.
 *
 * Polled separately from the board because it shells out to `git status`; a short cache keeps a
 * 2.5s refresh from spawning a process per member per tick.
 */
const worktreeCache = new Map<string, { at: number; data: Record<string, import("./swarm-worktree.js").SwarmWorktreeInfo> }>();

export async function swarmWorktrees(sessionId: string) {
	const { coordinator } = await identify(sessionId);
	if (!swarmExists(coordinator)) return { worktrees: {} };
	const cached = worktreeCache.get(coordinator);
	if (cached && Date.now() - cached.at < 2000) return { worktrees: cached.data };
	const data = await listSwarmWorktrees(coordinator);
	worktreeCache.set(coordinator, { at: Date.now(), data });
	return { worktrees: data };
}

export async function swarmAdopt(sessionId: string, name: string) {
	const { coordinator } = await identify(sessionId);
	const result = await adoptSwarmWorktree(coordinator, name);
	worktreeCache.delete(coordinator);
	return result;
}

/** Adoption receipts are global: the inbox shows every lane that was merged in, not per-swarm. */
export async function swarmAdoptions(limit?: number) {
	return await listSwarmAdoptions(typeof limit === "number" && limit > 0 ? Math.min(limit, 50) : 20);
}

export async function swarmDiscard(sessionId: string, name: string) {
	const { coordinator } = await identify(sessionId);
	const result = await discardSwarmWorktree(coordinator, name);
	worktreeCache.delete(coordinator);
	return result;
}

/**
 * `/swarm <requirement>` from the composer.
 *
 * The operator states a requirement; the coordinator decides composition. So this does not post
 * anything itself when a requirement is given: it names the swarm and returns the brief that the
 * coordinator's turn runs with. `/swarm` alone answers with the current roster and costs no turn.
 */
export async function routeSwarmCommand(
	sessionId: string,
	text: string,
): Promise<{ kind: "none" } | { kind: "status"; text: string } | { kind: "guard"; text: string } | { kind: "requirement"; brief: string }> {
	const { coordinator, self } = await identify(sessionId);
	if (self !== "coordinator") return { kind: "none" };
	const command = parseSwarmCommand(text);
	if (!command) return { kind: "none" };

	if (command.kind === "guard") {
		await updateAppSettings({ swarmCoordinatorReadOnly: command.enabled });
		return {
			kind: "guard",
			text: command.enabled
				? "协调者只读守卫：已开启。有活跃 worker 时，协调者的 write/edit 会被拒绝，逼它派活（bash 不受限，跑测试仍可用）。"
				: "协调者只读守卫：已关闭。协调者可以自己改文件。",
		};
	}

	if (command.kind === "requirement") {
		const service = await ready(coordinator);
		if (!service.status().title) {
			await service.setTitle(command.body.split(/\r?\n/, 1)[0]!.slice(0, 80));
		}
		return { kind: "requirement", brief: renderSwarmBrief(command.body) };
	}

	if (!swarmExists(coordinator)) {
		return { kind: "status", text: "还没有 swarm：直接说「/swarm <你的需求>」，我会自己决定拆几个 agent。" };
	}
	const status = (await ready(coordinator)).status();
	const lines = [
		`swarm「${status.title || coordinator}」 head=#${status.head}`,
		...status.members.map((member) => `· ${member.name} ${member.phase}${member.unread ? ` (未读 ${member.unread})` : ""}${member.model ? ` · ${member.model}` : ""}${member.lastError ? `\n  ⚠ ${member.lastError}` : ""}`),
	];
	return { kind: "status", text: lines.join("\n") };
}
