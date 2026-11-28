/**
 * The follow decision for the message viewport, as pure functions.
 *
 * The hard part is telling "the user scrolled up" apart from "the content got
 * shorter and the browser clamped `scrollTop`". Comparing `scrollTop` against
 * its previous value cannot tell them apart: when a block is removed the
 * viewport clamps the offset downward, which looks exactly like an upward
 * scroll and silently stops auto-follow. After that, every incoming chunk
 * pushes the content up under the user's cursor — which reads as screen shake.
 *
 * So the follow state is driven by explicit user intent, and a scroll event
 * only *confirms* it. The distance from the bottom is used to decide whether
 * the viewport sits at the live edge, never to infer intent on its own.
 */

/** How close to the bottom still counts as "following", in px. */
export const BOTTOM_THRESHOLD = 8;

export type ScrollMetrics = {
	scrollHeight: number;
	clientHeight: number;
	scrollTop: number;
};

/** Distance from the bottom of the content, in px. */
export function distanceFromBottom(metrics: ScrollMetrics): number {
	return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop;
}

/** Is the viewport close enough to the bottom to count as at the live edge? */
export function isAtBottom(metrics: ScrollMetrics): boolean {
	return distanceFromBottom(metrics) <= BOTTOM_THRESHOLD;
}

export type FollowDecision = "follow" | "stop" | "hold";

/**
 * What a scroll event means for the follow state.
 *
 * - At the bottom: follow. The user came back to the live edge.
 * - Away from the bottom while following: stop. The viewport left the edge.
 * - Away from the bottom while already stopped: hold. The user keeps reading.
 */
export function decideFollow(currentlyFollowing: boolean, metrics: ScrollMetrics): FollowDecision {
	if (isAtBottom(metrics)) return "follow";
	return currentlyFollowing ? "stop" : "hold";
}

/**
 * Was this scroll caused by the content changing under the viewport?
 *
 * When a block is removed the content gets shorter, the browser clamps
 * `scrollTop` downward and fires a scroll event — a scroll the user did not
 * ask for. Treating it as one stops the auto-follow, and every later chunk
 * then pushes the thread under the user's cursor.
 *
 * The tell is the content height: a user scroll leaves `scrollHeight` alone,
 * a content-driven clamp changes it. When the height changed and the viewport
 * was following, the follow survives.
 */
export function isContentDrivenScroll(
	previous: Pick<ScrollMetrics, "scrollHeight"> | undefined,
	current: Pick<ScrollMetrics, "scrollHeight">,
): boolean {
	if (!previous) return false;
	return previous.scrollHeight !== current.scrollHeight;
}

/**
 * Should an inner scroll container stay pinned to its bottom?
 *
 * A live output pane grows as text arrives. Pinning it to the bottom is what
 * keeps the newest line visible — but doing that unconditionally overrules a
 * user who scrolled up to read an earlier line, and the pane yanks them back
 * on every update. Only follow when the container was already at the bottom.
 */
export function shouldStickToBottom(element: {
	scrollHeight: number;
	clientHeight: number;
	scrollTop: number;
}): boolean {
	return element.scrollHeight - element.clientHeight - element.scrollTop <= BOTTOM_THRESHOLD;
}
