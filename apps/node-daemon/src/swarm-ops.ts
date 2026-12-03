import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	createFileSwarmStore,
	createSwarmService,
	createSwarmTools,
	decideWake,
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
import { appendAgentMessage, deleteAgentHistory, readAgentHistory } from "./journal.js";
import { dataDir } from "./paths.js";
import { createSession, deleteSession, listSessions, touchSession } from "./sessions.js";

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

type SwarmSessionEventEmitter = (sessionId: string, event: unknown) => void;
let sessionEventEmitter: SwarmSessionEventEmitter | undefined;

/** Wire daemon session event broadcast so asynchronous coordinator summaries stream live into the chat UI. */
export function setSwarmSessionEventEmitter(emitter: SwarmSessionEventEmitter | undefined): void {
	sessionEventEmitter = emitter;
}

function forwardCoordinatorEvent(
	sessionId: string,
	event: AgentSessionEvent,
	explicitOnEvent?: (event: AgentSessionEvent) => void,
): void {
	// Never expose the internal `[swarm]` summary prompt as a fake user bubble in the chat transcript.
	if (
		(event.type === "message_start" || event.type === "message_end")
		&& event.message
		&& typeof event.message === "object"
		&& (event.message as { role?: unknown }).role === "user"
	) {
		return;
	}
	if (explicitOnEvent) explicitOnEvent(event);
	else sessionEventEmitter?.(sessionId, event);
}

async function writeMemberIndex(conversationId: string, entry: MemberIndex): Promise<void> {
	await mkdir(memberIndexDir(), { recursive: true });
	await writeFile(join(memberIndexDir(), `${conversationId}.json`), `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Destroy an ephemeral swarm worker's persisted session, history, and clean worktree.
 * Workers are temporary subagents ("用完即销毁"), never permanent projects or conversations.
 */
async function cleanupEphemeralWorker(
	coordinator: string,
	name: string,
	conversationId: string,
	options: { keepDirtyWorktree?: boolean } = {},
): Promise<void> {
	await deleteSession(conversationId).catch(() => undefined);
	await deleteAgentHistory(conversationId).catch(() => undefined);
	await rm(join(memberIndexDir(), `${conversationId}.json`), { force: true }).catch(() => undefined);
	try {
		const worktrees = await listSwarmWorktrees(coordinator);
		const info = worktrees[name];
		if (!info) return;
		const hasChanges = info.dirty > 0 || info.ahead > 0;
		if (!options.keepDirtyWorktree || !hasChanges) {
			await discardSwarmWorktree(coordinator, name);
		}
	} catch {
		// Best-effort cleanup; never fail coordinator delivery over worktree removal.
	}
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
/** First retry after budget exhaustion: tight verification headroom + forced convergence. */
const SWARM_WRAPUP_SOFT_BUDGET = { maxDurationMs: 5 * 60_000, maxToolCalls: 15 };
/** Final retry after repeated budget exhaustion: board tools only, synthesize existing history and post. */
const SWARM_WRAPUP_HARD_BUDGET = { maxDurationMs: 3 * 60_000, maxToolCalls: 6 };
/** A summary turn only reads what the workers have already posted. */
const SWARM_SUMMARY_BUDGET = { maxDurationMs: 60_000, maxToolCalls: 1, maxTotalTokens: 64_000 };

export type SwarmWrapUpMode = "none" | "soft" | "hard";

/** Detect run-governance budget exhaustion errors so retries converge instead of restarting broad scans. */
export function isSwarmBudgetError(lastError?: string | null): boolean {
	if (!lastError) return false;
	return /exceeded the .*(tool-call|time|token) budget|tool-call budget|time budget|token budget/i.test(lastError);
}

/**
 * Escalate budget-exhausted worker retries into convergence mode:
 * - retry #1 (`soft`): keep tools with a tight 15-call cap and instruct immediate wrap-up
 * - retry #2+ (`hard`): strip exploration tools (board tools only, 6-call cap) so accumulated
 *   findings in history are guaranteed to be synthesized and posted instead of lost on failure #3.
 */
export function resolveSwarmWrapUpMode(failures: number, lastError?: string | null): SwarmWrapUpMode {
	if (failures <= 0 || !isSwarmBudgetError(lastError)) return "none";
	return failures >= 2 ? "hard" : "soft";
}

async function laneModel(model?: string) {
	return model ? parseModelReference(model, (await loadAetherPiModelConfig()).providers) ?? model : undefined;
}
/** Resolve a coordinator model for this phase without changing the conversation model. */
export async function swarmCoordinatorModel(phase: "dispatch" | "review") {
	const settings = await getAppSettings();
	const configured = phase === "dispatch" ? settings.swarmDispatchModel : settings.swarmReviewModel;
	if (typeof configured !== "string" || !configured.trim()) return undefined;
	return laneModel(configured.trim());
}

/** Trim restored history while keeping the most recent complete exchanges. */
function prepareLaneHistory(conversationId: string, history: AgentMessage[]): AgentMessage[] {
	const diet = trimLaneHistory(history);
	if (diet.elided > 0) {
		console.warn(`[swarm] ${conversationId}: prompt ${diet.before} → ${diet.after} chars`);
	}
	return diet.history;
}

export function renderSwarmMemberDigest(
	name: string,
	posts: readonly SwarmPost[],
	options: { wrapUpMode?: SwarmWrapUpMode; failures?: number; lastError?: string | null } = {},
): string {
	const wrapUpMode = options.wrapUpMode ?? "none";
	const lines = posts.map((post) => `#${post.seq} ${post.agent}${post.channel ? ` (#${post.channel})` : ""}: ${post.text}`);
	const header: string[] = [
		`[swarm] Your member name is ${name}. A board post addressed to @${name} is your assignment. Reply to the shared board using post_message before ending your turn.`,
	];
	if (wrapUpMode === "hard") {
		header.push(
			"",
			`[URGENT WRAP-UP MODE — FINAL ATTEMPT] Your previous turns hit the execution budget (${options.lastError ?? "budget exceeded"}). All evidence you already gathered is preserved in your conversation history, and exploration tools are intentionally disabled for this final wrap-up turn. Do NOT attempt further scanning. Immediately synthesize everything you have confirmed so far (explicitly listing any unverified gaps) and call post_message to deliver your report to the shared board now, then end your turn.`,
		);
	} else if (wrapUpMode === "soft") {
		header.push(
			"",
			`[WRAP-UP MODE — RETRY #${Math.max(1, options.failures ?? 1)}] Your previous turn hit the execution budget (${options.lastError ?? "budget exceeded"}). All findings from your prior tool calls are already in conversation history. Do NOT restart broad scanning or repeat earlier commands. Make at most 1–3 targeted checks only if strictly necessary (preferably 0), then immediately summarize your verified findings and call post_message to deliver your report to the shared board before ending your turn.`,
		);
	}
	const footer: string[] = [
		"If a post names you, do the work and post the result. Report results without @mentions and then finish. Use an @mention only for a genuinely new handoff requested by the coordinator.",
	];
	if (wrapUpMode === "none") {
		footer.push(
			`Execution budget: ${SWARM_MEMBER_BUDGET.maxToolCalls} tool calls max per wake. Combine related shell/file checks into concise batched commands rather than many tiny calls, and reserve headroom to call post_message with your structured findings well before hitting the limit.`,
		);
	}
	return [...header, "", ...lines, "", ...footer].join("\n");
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
	const memberState = service.status().members.find((entry) => entry.name === input.name);
	const failures = memberState?.failures ?? 0;
	const lastError = memberState?.lastError ?? null;
	const wrapUpMode = resolveSwarmWrapUpMode(failures, lastError);
	beginActivity(
		input.conversationId,
		wrapUpMode === "hard"
			? "预算耗尽：进入强制收尾交付"
			: wrapUpMode === "soft"
				? "预算触顶重试：收敛并交付报告"
				: `被唤醒：${input.posts.length} 条新板报`,
	);
	const history = prepareLaneHistory(input.conversationId, await readAgentHistory(input.conversationId));
	// Every wake is a new instruction, not a continuation: `continue()` resumes an unfinished turn
	// and demands the transcript end on a user message, which is never true when a worker just
	// finished one. The session history still carries over, so context survives between wakes.
	const boardTools = await memberTools(input.conversationId);
	const tools = wrapUpMode === "hard"
		? boardTools
		: [...(await createFilesystemCapabilityTools(session.cwd)), ...boardTools];
	const budget = wrapUpMode === "hard"
		? SWARM_WRAPUP_HARD_BUDGET
		: wrapUpMode === "soft"
			? SWARM_WRAPUP_SOFT_BUDGET
			: SWARM_MEMBER_BUDGET;
	const headBefore = service.snapshot().head;
	let outcome: "done" | "failed" | "capacity" = "done";
	let failureError: unknown;
	try {
		const result = await runPiTurn({
			cwd: session.cwd,
			prompt: renderSwarmMemberDigest(input.name, input.posts, { wrapUpMode, failures, lastError }),
			model: await laneModel(session.model),
			// Aether's current swarm topology is flat: every roster member is a child of its
			// coordinator, and workers can only add siblings to that same roster.
			agentDepth: 1,
			history,
			tools,
			budget,
			continueFromCheckpoint: false,
			codingMode: wrapUpMode !== "hard",
			...(wrapUpMode === "hard" ? { providedToolsOnly: true, extensionsEnabled: false } : {}),
			executionSource: "swarm_worker",
			uiSessionId: input.conversationId,
			onCheckpointMessage: async (message) => {
				if (message.role !== "system") await appendAgentMessage(input.conversationId, message);
			},
		});
		// Guard against silent work loss: if the worker completed a turn with text output but
		// forgot to call `post_message`, publish its final text to the board before parking.
		const postedByMember = service.snapshot().posts.some(
			(post) => post.seq > headBefore && post.agent === input.name,
		);
		const fallbackText = result.text.trim();
		if (!postedByMember && fallbackText) {
			await service.post({
				agent: input.name,
				text: fallbackText.slice(0, 28_000),
				notify: false,
			});
		}
	} catch (error) {
		if (isPiWorkerCapacityError(error)) {
			// The turn never started. Keep the work, keep the lane healthy, and queue a retry.
			outcome = "capacity";
			return;
		}
		outcome = "failed";
		failureError = error;
		throw error;
	} finally {
		// Success reads the board up to what was delivered; failure keeps the cursor so the same
		// posts wake it again instead of silently dropping the work.
		if (outcome === "capacity") {
			scheduleLaneRetry(input.coordinator, input.name);
		} else if (outcome === "failed") await service.release(input.name, { error: failureError });
		else await service.acknowledge(input.name);
	}
}

/**
 * What the coordinator reads when it is handed the workers' reports.
 *
 * The dispatch turn deliberately ends without waiting, so the reports arrive later and land here:
 * one turn that turns N board posts into the single answer the user asked for.
 */
function renderCoordinatorSummary(
	posts: readonly SwarmPost[],
	request: string,
	failedWorkers: ReadonlyArray<{ name: string; failures: number; lastError: string }> = [],
): string {
	return [
		"[swarm] 根据本轮派单和已收到的回报，直接交付用户要求的结果。",
		request ? `用户请求：${request}` : "",
		"",
		...posts.map((post) => `#${post.seq} ${post.agent}${post.channel ? ` (#${post.channel})` : ""}: ${post.text}`),
		...(failedWorkers.length > 0
			? [
				"",
				"未完成成员状态：",
				...failedWorkers.map((worker) => `- ${worker.name}: 失败 ${worker.failures} 次（${worker.lastError}）`),
			]
			: []),
		"",
		"遵循用户要求的输出格式。已有足够证据时直接给出结论，不必等待额外复核。",
		"已经完成的工作不要重做。还有待办或未完成成员时在汇总中明确说明。",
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
	const asyncWake = !input.onEvent;
	let lastSeq: number | undefined;
	let outcome: "done" | "failed" | "capacity" = "done";
	let failureError: unknown;
	let text = "";
	const startedAt = Date.now();
	let modelStartedAt: number | undefined;
	let firstOutputAt: number | undefined;
	try {
		// Coordinator wakes are gated until active workers settle; keep a brief merge window
		// in case a sibling starts a follow-up right as we wake.
		const mergeDeadline = startedAt + 3_000;
		while (Date.now() < mergeDeadline && service.status().members.some(
			(member) => member.role !== "coordinator" && member.phase === "working",
		)) {
			await delay(Math.min(200, Math.max(0, mergeDeadline - Date.now())));
		}
		const history = await readAgentHistory(input.conversationId);
		const request = history.reverse().find((message) => message.role === "user");
		const requestText = request?.role === "user"
			? typeof request.content === "string" ? request.content : request.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
			: "";
		const { posts } = service.read("coordinator", { since: 0 });
		const currentPosts = request
			? posts.filter((post) => Date.parse(post.at) >= request.timestamp && post.kind !== "control")
			: input.posts;
		const batch = currentPosts.length > 0 ? currentPosts : input.posts;
		const failedWorkers = service.status().members
			.filter((member) => member.role !== "coordinator" && member.phase !== "working" && (member.failures ?? 0) > 0 && Boolean(member.lastError))
			.map((member) => ({ name: member.name, failures: member.failures ?? 0, lastError: member.lastError! }));
		beginActivity(input.conversationId, `汇总 ${batch.length} 条板报`);
		if (asyncWake) {
			sessionEventEmitter?.(input.conversationId, { type: "agent_start" });
		}
		lastSeq = batch.at(-1)?.seq;
		const snapshotAt = Date.now();
		const result = await runPiTurn({
			cwd: session.cwd,
			prompt: renderCoordinatorSummary(batch, requestText, failedWorkers),
			model: (await swarmCoordinatorModel("review")) ?? (await laneModel(session.model)),
			agentDepth: 0,
			textOnly: true,
			extensionsEnabled: false,
			budget: SWARM_SUMMARY_BUDGET,
			executionSource: "swarm_worker",
			uiSessionId: input.conversationId,
			onCheckpointMessage: async (message) => {
				if (message.role !== "system") await appendAgentMessage(input.conversationId, message);
			},
			onEvent: (event) => {
				if (event.type === "turn_start") modelStartedAt ??= Date.now();
				if (event.type === "message_update") firstOutputAt ??= Date.now();
				forwardCoordinatorEvent(input.conversationId, event, input.onEvent);
			},
		});
		console.info("[swarm-summary-timing]", JSON.stringify({
			sessionId: input.conversationId,
			collectionMs: snapshotAt - startedAt,
			startupMs: modelStartedAt === undefined ? null : modelStartedAt - snapshotAt,
			firstUpdateMs: modelStartedAt === undefined || firstOutputAt === undefined ? null : firstOutputAt - modelStartedAt,
			totalMs: Date.now() - startedAt,
		}));
		text = result.text;
	} catch (error) {
		if (isPiWorkerCapacityError(error)) {
			outcome = "capacity";
			return "";
		}
		outcome = "failed";
		failureError = error;
		throw error;
	} finally {
		if (outcome === "capacity") {
			scheduleLaneRetry(input.coordinator, "coordinator");
		} else if (outcome === "failed") {
			await service.release("coordinator", { error: failureError });
			if (asyncWake) {
				const reason = failureError instanceof Error ? failureError.message : String(failureError);
				sessionEventEmitter?.(input.conversationId, { type: "pi_error", message: reason });
				sessionEventEmitter?.(input.conversationId, { type: "agent_settled", status: "failed", reason });
			}
		} else {
			await service.acknowledge("coordinator", lastSeq);
			const swarmTitle = service.status().title?.trim() || undefined;
			await touchSession(input.conversationId, {
				...(swarmTitle ? { name: swarmTitle } : {}),
				onlyIfUnnamed: true,
			})
				.then(({ session: touched, renamed }) => {
					if (renamed && touched.name) {
						sessionEventEmitter?.(input.conversationId, {
							type: "session_renamed",
							sessionId: input.conversationId,
							name: touched.name,
						});
					}
				})
				.catch(() => undefined);
			if (asyncWake) {
				sessionEventEmitter?.(input.conversationId, { type: "pi_turn_complete", text });
				sessionEventEmitter?.(input.conversationId, { type: "agent_settled", status: "succeeded" });
			}
			// Ephemeral subagent lifecycle: once the coordinator finishes summarizing and workers are
			// truly settled (no pending wakeable work), tear down completed sessions & clean worktrees ("用完即销毁").
			const boardSnapshot = service.snapshot();
			const allNames = Object.keys(boardSnapshot.members);
			const idleWorkers = service.status().members.filter((member) => {
				if (member.role === "coordinator" || member.phase !== "waiting") return false;
				const raw = boardSnapshot.members[member.name];
				if (raw && decideWake({ member: raw, posts: boardSnapshot.posts, allNames }).wake) return false;
				return true;
			});
			for (const worker of idleWorkers) {
				await service.kill(worker.name).catch(() => undefined);
				await cleanupEphemeralWorker(input.coordinator, worker.name, worker.conversationId, {
					keepDirtyWorktree: true,
				});
			}
		}
	}
	return text;
}

/**
 * Mark an existing swarm's coordinator as `working` while an interactive chat turn is running,
 * preventing an asynchronous summary wake from racing a follow-up dispatch turn.
 */
export async function beginCoordinatorTurn(sessionId: string): Promise<void> {
	const { coordinator, self } = await identify(sessionId);
	if (self !== "coordinator" || !swarmExists(coordinator)) return;
	const service = await ready(coordinator);
	await service.markWorking("coordinator");
}

/** Park an existing swarm's coordinator if its chat turn was aborted or failed before settling. */
export async function parkCoordinatorIfSwarmExists(sessionId: string): Promise<void> {
	const { coordinator, self } = await identify(sessionId);
	if (self !== "coordinator" || !swarmExists(coordinator)) return;
	const service = await ready(coordinator);
	await service.park("coordinator");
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
						ephemeral: true,
						...(model ? { model } : {}),
					});
					await writeMemberIndex(session.sessionId, { coordinator: coordinatorSessionId, name });
					return { conversationId: session.sessionId };
				},
				async resume({ name, conversationId, posts }) {
					if (name === "coordinator") {
						await runCoordinatorSummary({ coordinator: coordinatorSessionId, conversationId, posts });
						return;
					}
					await runMemberTurn({ coordinator: coordinatorSessionId, name, conversationId, posts });
				},
			},
		});
	})();
	services.set(coordinatorSessionId, created);
	created.catch(() => services.delete(coordinatorSessionId));
	return created;
}

/**
 * Remove stale swarm board directories and legacy `members/*.json` markers whose coordinator
 * session no longer exists on disk (neither in instances.json nor in sessions/*.jsonl).
 * Leaves `worktrees/` untouched so un-adopted git diffs and adoption receipts are never lost.
 */
export async function pruneOrphanSwarmArtifacts(
	options: { minAgeMs?: number } = {},
): Promise<{ removedSwarms: number; removedMemberMarkers: number }> {
	const root = swarmRoot();
	if (!existsSync(root)) return { removedSwarms: 0, removedMemberMarkers: 0 };
	const minAgeMs = Math.max(0, options.minAgeMs ?? 60 * 60 * 1000);
	const cutoffMs = Date.now() - minAgeMs;

	const liveSessionIds = new Set<string>();
	for (const session of await listSessions().catch(() => [])) {
		liveSessionIds.add(session.sessionId);
	}
	const sessionsDir = join(dataDir, "sessions");
	for (const file of await readdir(sessionsDir).catch(() => [] as string[])) {
		if (file.endsWith(".jsonl")) liveSessionIds.add(file.slice(0, -6));
	}

	let removedSwarms = 0;
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (entry.name === "members" || entry.name === "worktrees") continue;
		if (liveSessionIds.has(entry.name) || services.has(entry.name)) continue;
		const dirPath = join(root, entry.name);
		try {
			const dirStat = await stat(dirPath);
			const boardStat = await stat(join(dirPath, "board.jsonl")).catch(() => null);
			const latestMtime = Math.max(dirStat.mtimeMs, boardStat?.mtimeMs ?? 0);
			if (minAgeMs > 0 && latestMtime > cutoffMs) continue;
			await rm(dirPath, { recursive: true, force: true });
			removedSwarms += 1;
		} catch {
			// Skip unreadable entries
		}
	}

	let removedMemberMarkers = 0;
	const mDir = memberIndexDir();
	const memberFiles = await readdir(mDir).catch(() => [] as string[]);
	for (const file of memberFiles) {
		if (!file.endsWith(".json")) continue;
		const workerId = file.slice(0, -5);
		if (liveSessionIds.has(workerId)) continue;
		const markerPath = join(mDir, file);
		try {
			const info = await stat(markerPath);
			if (minAgeMs > 0 && info.mtimeMs > cutoffMs) continue;
			const parsed = JSON.parse(await readFile(markerPath, "utf8")) as Partial<MemberIndex>;
			const coordId = typeof parsed?.coordinator === "string" ? parsed.coordinator : "";
			// Remove if coordinator session is also gone OR worker session itself no longer exists on disk.
			if (!coordId || !liveSessionIds.has(coordId) || !existsSync(join(sessionsDir, `${workerId}.jsonl`))) {
				await rm(markerPath, { force: true });
				removedMemberMarkers += 1;
			}
		} catch {
			// Skip malformed or transient markers
		}
	}

	return { removedSwarms, removedMemberMarkers };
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
	const target = service.status().members.find((member) => member.name === name);
	const result = await service.kill(name);
	if (target && target.role !== "coordinator") {
		await cleanupEphemeralWorker(coordinator, name, target.conversationId, { keepDirtyWorktree: false });
	}
	return result;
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
		wakePending: boolean;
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
	const snapshot = service.snapshot();
	const allNames = Object.keys(snapshot.members);
	const members: Record<string, {
		phase: string;
		unread: number;
		wakePending: boolean;
		conversationId?: string;
		lastError?: string | null;
		failures: number;
		activity?: ReturnType<typeof readActivity>;
	}> = {};
	for (const member of status.members) {
		members[member.name] = {
			phase: member.phase,
			unread: member.unread,
			wakePending: decideWake({ member: snapshot.members[member.name]!, posts: snapshot.posts, allNames }).wake,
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
		await service.markWorking("coordinator");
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
