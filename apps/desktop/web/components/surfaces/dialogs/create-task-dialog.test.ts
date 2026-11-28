import { describe, expect, it } from "vitest";
import { buildGoalTaskSteps } from "./create-task-dialog.tsx";

describe("buildGoalTaskSteps", () => {
	it("keeps the requested order and appends a criteria-based review", () => {
		const steps = buildGoalTaskSteps("Inspect current behavior\n Implement fix\n\n Verify", "Make the project reliable", ["No regressions", "Build succeeds"]);
		expect(steps?.map((step) => step.id)).toEqual(["phase-1", "phase-2", "phase-3", "goal-review"]);
		expect(steps?.[1].dependsOn).toEqual(["phase-1"]);
		expect(steps?.[2].dependsOn).toEqual(["phase-2"]);
		expect(steps?.[3].dependsOn).toEqual(["phase-3"]);
		expect(steps?.[3].prompt).toContain("No regressions");
		expect(steps?.[3].prompt).toContain("Build succeeds");
		expect(steps?.every((step) => step.prompt.includes("Make the project reliable"))).toBe(true);
	});

	it("leaves a one-shot task unchanged when no phases were entered", () => {
		expect(buildGoalTaskSteps("\n  \n", "")).toBeUndefined();
	});
});
