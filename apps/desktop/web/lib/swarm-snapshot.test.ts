import { describe, expect, it } from "vitest";

import { isSwarmSettled } from "./swarm-live";
import { mapSwarmSnapshotToWorkflow, type SwarmSnapshot } from "./swarm-types";

function snapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
	return {
		title: "parser rewrite",
		head: 3,
		self: "coordinator",
		members: {
			coordinator: { name: "coordinator", conversationId: "c1", role: "coordinator", phase: "working", wakeMode: "mentions", model: null, channels: null, lastReadSeq: 3 },
			parser: { name: "parser", conversationId: "c2", role: "worker", phase: "waiting", wakeMode: "mentions", model: "sv5", channels: ["parser"], lastReadSeq: 2 },
		},
		posts: [
			{ seq: 1, agent: "coordinator", text: "@parser You own src/parser.rs.\nSecond line", at: "2026-11-21T00:00:01.000Z", kind: "brief" },
			{ seq: 2, agent: "parser", text: "Tests pass: 544 cases", at: "2026-11-21T00:00:02.000Z", kind: "post" },
			{ seq: 3, agent: "coordinator", text: "[channel create] #ui — visuals", at: "2026-11-21T00:00:03.000Z", kind: "control", channel: "ui" },
		],
		...overrides,
	};
}

describe("mapSwarmSnapshotToWorkflow", () => {
	it("returns an empty workflow when no swarm exists yet", () => {
		const workflow = mapSwarmSnapshotToWorkflow(null);
		expect(workflow.members).toEqual([]);
		expect(workflow.steps).toEqual([]);
	});

	it("maps daemon phases onto lane statuses", () => {
		const workflow = mapSwarmSnapshotToWorkflow(snapshot());
		const byName = Object.fromEntries(workflow.members.map((member) => [member.name, member]));
		expect(byName.coordinator.status).toBe("running");
		expect(byName.coordinator.role).toBe("lead");
		expect(byName.parser.status).toBe("waiting");
		expect(byName.parser.role).toBe("coder");
		expect(byName.parser.model).toBe("sv5");
		// A waiting member has no open task and no synthetic step.
		expect(byName.parser.completedTasksCount).toBe(1);
	});

	it("turns every non-control post into a completed step, preserves postKind, and strips leading Markdown hashes", () => {
		const base = snapshot();
		base.posts[1]!.text = "# AetherOS 只读勘察报告\n第二行关键事实";
		const workflow = mapSwarmSnapshotToWorkflow(base);
		const real = workflow.steps.filter((step) => step.id.startsWith("post-"));
		expect(real.map((step) => step.id)).toEqual(["post-1", "post-2"]);
		expect(real[0]!.postKind).toBe("brief");
		expect(real[0]!.title.startsWith("#1 @parser")).toBe(true);
		expect(real[1]!.postKind).toBe("post");
		expect(real[1]!.title).toBe("#2 AetherOS 只读勘察报告");
		expect(real[1]!.description).toContain("第二行关键事实");
		expect(real.every((step) => step.status === "completed")).toBe(true);
	});

	it("adds an open step for a member that is mid-turn", () => {
		const workflow = mapSwarmSnapshotToWorkflow(snapshot());
		const open = workflow.steps.filter((step) => step.id === "open-coordinator");
		expect(open).toHaveLength(1);
		expect(open[0]!.status).toBe("running");
		expect(workflow.activeMemberId).toBe("coordinator");
	});

	it("distinguishes clean ephemeral teardown (completed) from real errors and manual stops", () => {
		// 1. Clean teardown after posting a report -> completed (and coordinator settles to completed too)
		const done = snapshot({ title: "" });
		done.members.coordinator!.phase = "waiting";
		done.members.coordinator!.lastReadSeq = 2;
		done.members.parser!.phase = "killed";
		const doneWorkflow = mapSwarmSnapshotToWorkflow(done);
		expect(doneWorkflow.members.find((m) => m.name === "parser")!.status).toBe("completed");
		expect(doneWorkflow.members.find((m) => m.name === "coordinator")!.status).toBe("completed");
		expect(doneWorkflow.title).toBe("多智能体协同泳道");

		// 2. Killed with failures / lastError -> error
		const failed = snapshot();
		failed.members.parser!.phase = "killed";
		failed.members.parser!.failures = 3;
		failed.members.parser!.lastError = "Pi run exceeded the 80-tool-call budget";
		const failedWorkflow = mapSwarmSnapshotToWorkflow(failed);
		expect(failedWorkflow.members.find((m) => m.name === "parser")!.status).toBe("error");

		// 3. Killed without posting anything and without error -> idle (stopped)
		const stopped = snapshot({ posts: [snapshot().posts[0]!] });
		stopped.members.parser!.phase = "killed";
		const stoppedWorkflow = mapSwarmSnapshotToWorkflow(stopped);
		expect(stoppedWorkflow.members.find((m) => m.name === "parser")!.status).toBe("idle");
	});

	it("reports swarm as settled only when all lanes are done and no waiting member has unread board posts", () => {
		const active = snapshot();
		expect(isSwarmSettled(active, null)).toBe(false);

		const handingOff = snapshot();
		handingOff.members.coordinator!.phase = "waiting";
		handingOff.members.parser!.phase = "waiting";
		expect(
			isSwarmSettled(handingOff, {
				head: 3,
				members: {
					coordinator: { phase: "waiting", unread: 1 },
					parser: { phase: "waiting", unread: 0 },
				},
			}),
		).toBe(false);

		const settled = snapshot();
		settled.members.coordinator!.phase = "waiting";
		settled.members.parser!.phase = "killed";
		expect(
			isSwarmSettled(settled, {
				head: 3,
				members: {
					coordinator: { phase: "waiting", unread: 0 },
					parser: { phase: "killed", unread: 0 },
				},
			}),
		).toBe(true);
	});
	it("stops polling a waiting lane whose unread posts will not wake it", () => {
		const idle = snapshot();
		idle.members.coordinator!.phase = "waiting";
		idle.members.parser!.phase = "waiting";
		const activity = { head: 3, members: {
			coordinator: { phase: "waiting", unread: 0, wakePending: false },
			parser: { phase: "waiting", unread: 2, wakePending: false },
		} };
		expect(isSwarmSettled(idle, activity)).toBe(true);
		activity.members.parser.wakePending = true;
		expect(isSwarmSettled(idle, activity)).toBe(false);
	});

});
