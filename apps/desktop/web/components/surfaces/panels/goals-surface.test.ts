import { describe, expect, it } from "vitest";
import { nextUnacceptedGoalProgress } from "./goals-surface.tsx";

describe("goal acceptance progress", () => {
	it("does not let progress increments implicitly accept a goal", () => {
		expect(nextUnacceptedGoalProgress(0.8, 0.1)).toBe(0.9);
		expect(nextUnacceptedGoalProgress(0.9, 0.1)).toBe(0.99);
		expect(nextUnacceptedGoalProgress(0.99, 0.1)).toBe(0.99);
	});

	it("still supports reducing progress", () => {
		expect(nextUnacceptedGoalProgress(0.1, -0.1)).toBe(0);
		expect(nextUnacceptedGoalProgress(0.6, -0.1)).toBe(0.5);
	});
});
