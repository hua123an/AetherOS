import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("personal calendar and reminders persist through the task scheduler", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-personal-capabilities-"));
	process.env.AETHER_DIR = join(isolated, "data");
	const cwd = join(isolated, "workspace");
	try {
		await mkdir(cwd);
		const [{ initializeNodeDatabase }, { createTaskTools }, { createCalendarTools }] = await Promise.all([
			import("../dist/database.js"), import("../dist/agent/task-tools.js"), import("../dist/agent/calendar-tools.js"),
		]);
		await initializeNodeDatabase();
		const tasks = createTaskTools(cwd);
		const calendar = createCalendarTools(cwd)[0];
		const start = new Date(Date.now() + 3_600_000).toISOString();
		const event = JSON.parse((await calendar.execute("create", { action: "create", title: "Isolated meeting", start, remindMinutesBefore: 5 })).content[0].text);
		assert.ok(event.reminderId);
		const status = JSON.parse((await tasks.find((tool) => tool.name === "task_status").execute("status", {})).content[0].text);
		assert.equal(status.tasks.find((task) => task.id === event.reminderId).schedule.action, "notify");
		await tasks.find((tool) => tool.name === "task_set_paused").execute("pause", { taskId: event.reminderId, paused: true });
		await calendar.execute("delete", { action: "delete", id: event.id });
		assert.deepEqual(JSON.parse((await calendar.execute("list", { action: "list" })).content[0].text), []);
		await assert.rejects(tasks[0].execute("past", { title: "Past", message: "expired", runAt: "2000-01-01T00:00:00Z" }), /future/);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
