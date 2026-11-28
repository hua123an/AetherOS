import type { SwarmMember, SwarmPost } from "./contracts.js";
import { mentions, seesPost } from "./mentions.js";

/**
 * Park / wake.
 *
 * The hard part of a swarm is not starting agents, it is stopping them for free. An agent
 * that finishes a turn parks: nothing runs, nothing is billed, and the only durable trace is
 * a sequence watermark. A post that names it is the doorbell that resumes it.
 *
 * Everything in this module is a pure function of (member, posts), so the decision can be
 * unit tested without a model, a process or a clock.
 */

export type WakeReason = "mention" | "any" | "channel";

export type WakeDecision =
	| { wake: true; reason: WakeReason; seq: number; post: SwarmPost }
	| { wake: false; reason: "killed" | "busy" | "nothing" | "not-mentioned" | "park-guarded" | "own-post" | "workers-active" };

export type DecideInput = {
	member: SwarmMember;
	posts: readonly SwarmPost[];
	/** every roster name, so `@all` can be resolved; defaults to the member alone */
	allNames?: readonly string[];
	/** full roster, so the coordinator can wait for active sibling workers before summarizing */
	members?: readonly SwarmMember[];
};

/** Posts that could concern this member: newer than its watermark, visible, not its own. */
export function concerning(input: DecideInput): SwarmPost[] {
	const { member, posts } = input;
	return posts.filter(
		(post) => post.seq > member.lastReadSeq && post.agent !== member.name && seesPost(member, post),
	);
}

/** True when any non-coordinator worker is still running or holds an unguarded wakeable assignment. */
function hasActiveWorkers(input: DecideInput): boolean {
	if (!input.members || input.members.length === 0) return false;
	const allNames = input.allNames ?? input.members.map((entry) => entry.name);
	for (const peer of input.members) {
		if (peer.role === "coordinator" || peer.name === input.member.name) continue;
		if (peer.killed || peer.phase === "killed") continue;
		if (peer.phase === "working") return true;
		// A waiting worker with an unguarded wake (just spawned, queued handoff, or pending retry)
		// is still about to execute — defer coordinator consolidation until it settles.
		if (decideWake({ member: peer, posts: input.posts, allNames }).wake) return true;
	}
	return false;
}

export function decideWake(input: DecideInput): WakeDecision {
	const { member } = input;
	if (member.killed || member.phase === "killed") return { wake: false, reason: "killed" };
	// Mid-turn: a post is not a doorbell, it is a queued message it reads when the turn ends.
	// Without this the engine would re-wake the same member for the post it is already working on.
	if (member.phase === "working") return { wake: false, reason: "busy" };
	const candidates = concerning(input);
	if (candidates.length === 0) return { wake: false, reason: "nothing" };
	if (member.wakeMode === "anything") {
		if (member.role === "coordinator" && hasActiveWorkers(input)) {
			return { wake: false, reason: "workers-active" };
		}
		// Wake on the latest unread candidate so one consolidation turn receives all accumulated reports.
		const post = candidates[candidates.length - 1]!;
		return { wake: true, reason: "any", seq: post.seq, post };
	}
	const allNames = input.allNames ?? [member.name];
	let guarded = 0;
	for (const post of candidates) {
		if (!mentions(post, member.name, allNames)) continue;
		// Already offered this wake once and the member did not take it: do not spin on it —
		// but a *later* post is new work and must still get through, or one dead post would
		// silence the member for the rest of the run.
		if (post.seq <= member.lastParkBlockedSeq) {
			guarded = Math.max(guarded, post.seq);
			continue;
		}
		return { wake: true, reason: "mention", seq: post.seq, post };
	}
	if (guarded > 0) return { wake: false, reason: "park-guarded" };
	return { wake: false, reason: "not-mentioned" };
}

/**
 * The stop hook's question: may this member park right now?
 *
 * A park is refused while something names it, which is what stops a worker from quietly
 * going to sleep in the middle of an assignment it was just given.
 */
export function parkDecision(input: DecideInput): WakeDecision {
	// The member is trying to leave its turn, so `busy` is the state being left, not a reason
	// to refuse. Everything else (killed, unnamed, already-blocked) still applies.
	return decideWake({ ...input, member: { ...input.member, phase: "waiting" } });
}

/**
 * Fast-forward a member over posts that do not concern it.
 *
 * Called when a member is added or resumed: it starts at the current head instead of
 * replaying a backlog it was never briefed on, but it must not skip past a post that names it.
 */
export function catchUp(input: { member: SwarmMember; posts: readonly SwarmPost[]; allNames?: readonly string[] }): SwarmMember {
	const { member, posts } = input;
	const head = posts.length === 0 ? 0 : posts[posts.length - 1]!.seq;
	let stop = head;
	for (const post of posts) {
		if (post.seq <= member.lastReadSeq) continue;
		if (post.agent === member.name) continue;
		if (!seesPost(member, post)) continue;
		const allNames = input.allNames ?? [member.name];
		if (member.wakeMode === "anything" || mentions(post, member.name, allNames)) {
			stop = post.seq - 1;
			break;
		}
	}
	return { ...member, lastReadSeq: Math.max(member.lastReadSeq, Math.min(head, stop)) };
}

/** The author of a post never waits for its own post; used when posting as a member. */
export function fastForwardAuthor(member: SwarmMember, post: SwarmPost): SwarmMember {
	if (post.agent !== member.name) return member;
	return { ...member, lastReadSeq: Math.max(member.lastReadSeq, post.seq) };
}

export type WakeEngine = {
	/** Re-evaluate every member against the current board. Coalesced per tick. */
	notify(): void;
	/** True while a wake call for this member is in flight. */
	busy(name: string): boolean;
	stop(): void;
	snapshot(): { inFlight: string[]; scheduled: boolean };
};

export type WakeEngineInput = {
	members: () => readonly SwarmMember[];
	posts: () => readonly SwarmPost[];
	/** Record the nudge before the wake is dispatched, so a crash cannot double-nudge. */
	nudge: (name: string, seq: number) => void;
	wake: (member: SwarmMember, decision: Extract<WakeDecision, { wake: true }>) => void | Promise<void>;
	onError?: (name: string, error: unknown) => void;
};

/**
 * Drives wake decisions from board changes.
 *
 * One evaluation per tick, one in-flight wake per member: a burst of posts must not start
 * four turns for the same worker.
 */
export function createWakeEngine(input: WakeEngineInput): WakeEngine {
	const inFlight = new Set<string>();
	let scheduled = false;
	let stopped = false;

	const notify = () => {
		if (stopped || scheduled) return;
		scheduled = true;
		queueMicrotask(evaluate);
	};

	const evaluate = () => {
		scheduled = false;
		if (stopped) return;
		const members = input.members();
		const posts = input.posts();
		const allNames = members.map((member) => member.name);
		for (const member of members) {
			if (inFlight.has(member.name)) continue;
			const decision = decideWake({ member, posts, allNames, members });
			if (!decision.wake) continue;
			inFlight.add(member.name);
			try {
				input.nudge(member.name, decision.seq);
			} catch (error) {
				inFlight.delete(member.name);
				input.onError?.(member.name, error);
				continue;
			}
			void Promise.resolve()
				.then(() => input.wake(member, decision))
				.catch((error) => input.onError?.(member.name, error))
				.finally(() => {
					inFlight.delete(member.name);
					// A post may have arrived while this member was waking.
					notify();
				});
		}
	};

	return {
		notify,
		busy: (name) => inFlight.has(name),
		stop() {
			stopped = true;
			inFlight.clear();
		},
		snapshot: () => ({ inFlight: [...inFlight], scheduled }),
	};
}
