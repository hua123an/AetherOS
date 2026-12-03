/**
 * Tracks whether a user-facing turn is running.
 *
 * AetherOS starts model work on its own schedule: memory consolidation, proactive insights and
 * composer predictions all call the same provider the conversation is using. On a shared gateway
 * those background calls queue ahead of — or alongside — the reply the user is waiting for, which
 * is exactly the shape of "the same model answers instantly in the CLI and takes seconds here".
 *
 * Background callers therefore check this counter and give up for now; they are best-effort and
 * retry on their own schedule, while a turn is not.
 */
let activeForegroundTurns = 0;

/** Mark the start of a user-facing turn; the returned function must be called in `finally`. */
export function beginForegroundTurn(): () => void {
	activeForegroundTurns += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeForegroundTurns = Math.max(0, activeForegroundTurns - 1);
	};
}

export function isForegroundTurnActive(): boolean {
	return activeForegroundTurns > 0;
}

/** Test hook: drop the counter without running a turn. */
export function resetForegroundTurns(): void {
	activeForegroundTurns = 0;
}

/** Raised when background work yields to a live turn; callers treat it as "try again later". */
export class BackgroundModelCallDeferredError extends Error {
	constructor() {
		super("Background model call deferred while a foreground turn is running");
		this.name = "BackgroundModelCallDeferredError";
	}
}

export function shouldDeferBackgroundModelCall(purpose: "foreground" | "background" | undefined): boolean {
	return purpose === "background" && isForegroundTurnActive();
}
