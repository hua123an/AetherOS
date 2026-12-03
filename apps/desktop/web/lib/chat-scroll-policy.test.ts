import { describe, expect, it } from "vitest";
import {
	BOTTOM_THRESHOLD,
	decideFollow,
	distanceFromBottom,
	isAtBottom,
	isContentDrivenScroll,
} from "./chat-scroll-policy";

function metrics(scrollHeight: number, clientHeight: number, scrollTop: number) {
	return { scrollHeight, clientHeight, scrollTop };
}

describe("distanceFromBottom", () => {
	it("is zero at the bottom", () => {
		expect(distanceFromBottom(metrics(1000, 400, 600))).toBe(0);
	});

	it("grows as the viewport moves away from the bottom", () => {
		expect(distanceFromBottom(metrics(1000, 400, 500))).toBe(100);
	});
});

describe("decideFollow", () => {
	it("follows when the viewport is at the bottom", () => {
		expect(decideFollow(false, metrics(1000, 400, 600))).toBe("follow");
	});

	it("stops following when the user scrolls away from the bottom", () => {
		expect(decideFollow(true, metrics(1000, 400, 400))).toBe("stop");
	});

	it("keeps holding when the user keeps reading further up", () => {
		expect(decideFollow(false, metrics(1000, 400, 200))).toBe("hold");
	});

	it("does not mistake a clamped offset for an upward scroll", () => {
		// The scenario that made the thread shake: a block was removed, so the
		// content got shorter and the browser clamped `scrollTop` downward
		// (1000 → 900 tall, 600 → 500 offset) even though nobody scrolled.
		//
		// Under the old rule ("scrollTop decreased → the user scrolled up")
		// that stopped the follow, and every later chunk pushed the thread
		// under the cursor.
		//
		// The distance from the bottom is unchanged by the clamp, so the
		// viewport still counts as being at the bottom and the follow survives.
		expect(distanceFromBottom(metrics(900, 400, 500))).toBe(0);
		expect(decideFollow(true, metrics(900, 400, 500))).toBe("follow");
	});

	it("stops following only when the viewport really leaves the bottom", () => {
		expect(decideFollow(true, metrics(1000, 400, 400))).toBe("stop");
	});

	it("treats a small gap as still at the bottom", () => {
		expect(isAtBottom(metrics(1000, 400, 600 - BOTTOM_THRESHOLD))).toBe(true);
		expect(isAtBottom(metrics(1000, 400, 600 - BOTTOM_THRESHOLD - 1))).toBe(false);
	});
});

describe("isContentDrivenScroll", () => {
	it("spots a scroll caused by the content shrinking", () => {
		// The content got shorter, so the browser clamped the offset. The height
		// changed, which is the tell that nobody scrolled.
		expect(isContentDrivenScroll({ scrollHeight: 1000 }, { scrollHeight: 900 })).toBe(true);
	});

	it("does not flag a user scroll as content-driven", () => {
		// A user scrolled; the content did not change height.
		expect(isContentDrivenScroll({ scrollHeight: 1000 }, { scrollHeight: 1000 })).toBe(false);
	});

	it("does not flag the very first scroll", () => {
		expect(isContentDrivenScroll(undefined, { scrollHeight: 1000 })).toBe(false);
	});
});
