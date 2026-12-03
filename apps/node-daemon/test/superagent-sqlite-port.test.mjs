import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "vitest";

test("SuperAgent SQLite repository owns ticket input, follow-up, stop, and close persistence", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-superagent-port-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const database = await import("../dist/database.js");
		const { createSuperagentSqliteRepository } = await import("../dist/superagent-sqlite-repository.js");
		const tasks = await import("../dist/task-ops.js");
		await database.initializeNodeDatabase();
		const repository = createSuperagentSqliteRepository();
		const now = new Date().toISOString();
		const createTicket = (id) => {
			const threadId = randomUUID();
			return { threadId, admission: repository.admitTicket({
				ticketId: id, assignmentId: randomUUID(), threadId, text: "port test task", cwd: isolated,
				title: "port test task", profileId: "coding", createdAt: now,
			}) };
		};

		const stoppedTicket = randomUUID();
		const stopped = createTicket(stoppedTicket);
		const db = new (await import("node:sqlite")).DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		let stoppedRuntime;
		try {
			stoppedRuntime = db.prepare(`SELECT a.task_id AS taskId,a.task_run_id AS taskRunId,t.status AS taskStatus,r.status AS runStatus
				FROM work_assignments a JOIN tasks t ON t.id=a.task_id JOIN task_runs r ON r.id=a.task_run_id WHERE a.ticket_id=?`).get(stoppedTicket);
		} finally { db.close(); }
		assert.equal(stoppedRuntime.taskStatus, "active");
		assert.equal(stoppedRuntime.runStatus, "queued");
		assert.match(stoppedRuntime.taskId, new RegExp(`^ticket-${stoppedTicket}$`));
		const inputId = randomUUID();
		assert.deepEqual(repository.manageInput({ ticketId: stoppedTicket, inputId, body: "input", createdAt: now }), { accepted: true, duplicate: false });
		assert.deepEqual(repository.manageInput({ ticketId: stoppedTicket, inputId, body: "input", createdAt: now }), { accepted: true, duplicate: true });
		const followUpId = randomUUID();
		const admitted = repository.admitFollowUp({ ticketId: stoppedTicket, conversationId: stopped.threadId, inputId: followUpId, body: "follow up", createdAt: now });
		assert.equal(admitted.duplicate, false);
		assert.equal(admitted.input.state, "pending");
		assert.equal(repository.stopTicket(stoppedTicket, now), true);
		assert.equal(repository.isTicketStopped(stoppedTicket), true);
		assert.equal(repository.getInput(inputId).state, "stopped");
		assert.equal(repository.getInput(followUpId).state, "stopped");
		const stoppedRun = tasks.listTasks().runs.find((run) => run.id === stoppedRuntime.taskRunId);
		assert.equal(stoppedRun.status, "cancelled", "stopping a queued Ticket cancels its linked Task Runtime Run");
		assert.equal(tasks.getTask(stoppedRuntime.taskId).status, "completed");

		const runningTicket = randomUUID();
		createTicket(runningTicket);
		const runningLink = repository.listTickets().find(({ ticket }) => ticket.id === runningTicket).assignment;
		const claimed = tasks.claimTaskRun(runningLink.taskId, "superagent");
		assert.equal(claimed.isNew, true);
		assert.equal(claimed.run.id, runningLink.taskRunId);
		assert.equal(tasks.listTasks().runs.find((run) => run.id === runningLink.taskRunId).pid, process.pid,
			"an active in-process Pi task exposes the hosting daemon PID");
		const stepRunId = tasks.createStepRun(runningLink.taskRunId, "superagent-worker");
		tasks.finishStepRun(stepRunId, "succeeded");
		tasks.finishTicketTaskRuntime({ taskId: runningLink.taskId, runId: runningLink.taskRunId, outcome: { status: "succeeded", result: "worker done", exitCode: 0 } });
		const runningAssignment = repository.listQueuedTickets().find((row) => row.ticketId === runningTicket);
		repository.finishTicket({ ticketId: runningTicket, assignmentId: runningAssignment.assignmentId, status: "ended", message: "worker done", updatedAt: now });
		assert.equal(tasks.listTasks().runs.find((run) => run.id === runningLink.taskRunId).status, "succeeded");
		assert.equal(tasks.listTasks().runs.find((run) => run.id === runningLink.taskRunId).trigger, "superagent");
		assert.equal(tasks.listTasks().runs.find((run) => run.id === runningLink.taskRunId).pid, undefined,
			"completed task history does not report a live process PID");
		assert.equal(tasks.listStepRuns(runningLink.taskRunId).stepRuns[0].status, "succeeded");

		const closedTicket = randomUUID();
		const { admission, threadId: closedThreadId } = createTicket(closedTicket);
		const assignment = repository.listQueuedTickets().find((row) => row.ticketId === closedTicket);
		repository.finishTicket({ ticketId: closedTicket, assignmentId: assignment.assignmentId, status: "ended", message: "done", updatedAt: now });
		const closedAssignment = repository.listTickets().find(({ ticket }) => ticket.id === closedTicket).assignment;
		const closedTaskId = `ticket-${closedTicket}`;
		assert.equal(tasks.getTask(closedTaskId).status, "completed");
		assert.equal(tasks.listTasks().runs.find((run) => run.id === closedAssignment.taskRunId).status, "succeeded", "Ticket completion closes the shared Task Runtime Run");
		const followUpInputId = randomUUID();
		assert.equal(repository.admitFollowUp({ ticketId: closedTicket, conversationId: closedThreadId, inputId: followUpInputId, body: "continue after review", createdAt: now }).duplicate, false);
		const followUpAssignmentId = repository.markFollowUpDispatched({ ticketId: closedTicket, inputId: followUpInputId, queued: true, updatedAt: now });
		const followUpAssignment = repository.listTickets().find(({ ticket }) => ticket.id === closedTicket).assignment;
		assert.equal(followUpAssignment.id, followUpAssignmentId);
		assert.equal(tasks.getTask(closedTaskId).status, "active", "Ticket follow-up reopens the linked Task Runtime Task");
		assert.equal(tasks.listTasks().runs.find((run) => run.id === followUpAssignment.taskRunId).status, "queued", "Ticket follow-up creates another Task Runtime Run");
		repository.completeInputs([{ inputId: followUpInputId, result: "follow-up done" }]);
		repository.finishTicket({ ticketId: closedTicket, assignmentId: followUpAssignmentId, status: "ended", message: "follow-up done", updatedAt: now });
		assert.equal(repository.closeTicket(closedTicket, now), true);
		assert.equal(repository.closeTicket(closedTicket, now), true);
		assert.equal(admission.ticket.id, closedTicket);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
