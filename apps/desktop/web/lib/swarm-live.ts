import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { desktopApi } from "../api";
import { mapSwarmSnapshotToWorkflow, type SwarmActivitySnapshot, type SwarmSnapshot, type SwarmWorkflow, type SwarmWorktreeInfo } from "./swarm-types";

/**
 * Live swarm state for the lane canvas.
 *
 * The daemon owns the board and the roster; this only projects them for display. Polling is
 * deliberate while lanes are running, but stops once the swarm has settled (every lane parked,
 * stopped or torn down) unless the conversation itself is active again, and pauses while the
 * window is hidden. Identical poll results never re-render the workspace tree.
 */

const EMPTY: SwarmWorkflow = Object.freeze({
	id: "swarm-live",
	title: "多智能体协同泳道",
	members: [],
	steps: [],
}) as SwarmWorkflow;

export type SwarmLiveState = {
	workflow: SwarmWorkflow;
	worktrees: Record<string, SwarmWorktreeInfo>;
	error?: string;
	loaded: boolean;
	/** True while at least one lane (or the coordinator) still has an open turn. */
	active: boolean;
	refresh(): void;
};

/** A swarm is settled when nothing on its roster is working, running, or waiting on a scheduled wake. */
export function isSwarmSettled(snapshot: SwarmSnapshot | null, activity: SwarmActivitySnapshot | null): boolean {
	if (!snapshot) return false;
	const members = Object.values(snapshot.members ?? {});
	if (members.length === 0) return true;
	if (members.some((member) => member.phase === "working")) return false;
	const live = Object.values(activity?.members ?? {});
	if (
		live.some(
			(member) =>
				member.phase === "working"
				|| member.activity?.phase === "running"
				|| (member.phase === "waiting" && (member.wakePending ?? member.unread > 0)),
		)
	) {
		return false;
	}
	return true;
}

function signature(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

function documentHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function useSwarmWorkflow(
	sessionId: string | undefined,
	enabled: boolean,
	options: { intervalMs?: number; conversationActive?: boolean } = {},
): SwarmLiveState {
	const intervalMs = options.intervalMs ?? 2500;
	const conversationActive = options.conversationActive === true;
	const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(null);
	const [activity, setActivity] = useState<SwarmActivitySnapshot | null>(null);
	const [worktrees, setWorktrees] = useState<Record<string, SwarmWorktreeInfo>>({});
	const [error, setError] = useState<string | undefined>(undefined);
	const [loaded, setLoaded] = useState(false);
	const [hidden, setHidden] = useState(documentHidden);
	const alive = useRef(true);
	const inFlight = useRef(false);
	const signatures = useRef({ snapshot: "", activity: "", worktrees: "" });

	const load = useCallback(async () => {
		if (!sessionId || inFlight.current) return;
		inFlight.current = true;
		try {
			// Both reads are cheap and independent: the board says what was reported, the activity
			// ring says what is running. Polling only the board leaves every lane looking idle.
			const [next, live, trees] = await Promise.all([
				desktopApi.swarmSnapshot(sessionId),
				desktopApi.swarmActivity(sessionId).catch(() => null),
				desktopApi.swarmWorktrees(sessionId).catch(() => null),
			]);
			if (!alive.current) return;
			// Only commit changed payloads so an unchanged poll does not re-render the workspace.
			const nextSnapshotSig = signature(next);
			if (nextSnapshotSig !== signatures.current.snapshot) {
				signatures.current.snapshot = nextSnapshotSig;
				setSnapshot(next);
			}
			const nextActivitySig = signature(live);
			if (nextActivitySig !== signatures.current.activity) {
				signatures.current.activity = nextActivitySig;
				setActivity(live);
			}
			if (trees) {
				const nextTreesSig = signature(trees.worktrees);
				if (nextTreesSig !== signatures.current.worktrees) {
					signatures.current.worktrees = nextTreesSig;
					setWorktrees(trees.worktrees);
				}
			}
			setError((current) => (current === undefined ? current : undefined));
		} catch (cause) {
			if (!alive.current) return;
			// Keep the last good board: a daemon restart must not blank the pane.
			const message = cause instanceof Error ? cause.message : String(cause);
			setError((current) => (current === message ? current : message));
		} finally {
			inFlight.current = false;
			if (alive.current) setLoaded((current) => current || true);
		}
	}, [sessionId]);

	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVisibility = () => setHidden(documentHidden());
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);

	useEffect(() => {
		signatures.current = { snapshot: "", activity: "", worktrees: "" };
		setSnapshot(null);
		setActivity(null);
		setWorktrees({});
		setLoaded(false);
		setError(undefined);
	}, [sessionId]);

	const settled = isSwarmSettled(snapshot, activity);
	// Keep polling only while lanes run or the conversation is active (a new dispatch may start lanes).
	const shouldPoll = Boolean(enabled && sessionId && !hidden && (!loaded || !settled || conversationActive));

	// Initial / resumed read whenever the pane opens, the window becomes visible, or the turn state flips.
	useEffect(() => {
		if (enabled && sessionId && !hidden) void load();
	}, [enabled, hidden, load, sessionId, conversationActive]);

	useEffect(() => {
		if (!shouldPoll) return;
		const timer = setInterval(() => void load(), intervalMs);
		return () => clearInterval(timer);
	}, [shouldPoll, intervalMs, load]);

	const workflow = useMemo(
		() => (snapshot ? mapSwarmSnapshotToWorkflow(snapshot, activity) : EMPTY),
		[snapshot, activity],
	);
	const refresh = useCallback(() => void load(), [load]);

	return {
		workflow,
		worktrees,
		...(error ? { error } : {}),
		loaded,
		active: Boolean(snapshot) && !settled,
		refresh,
	};
}
