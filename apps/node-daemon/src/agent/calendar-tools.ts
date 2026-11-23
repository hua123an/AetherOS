import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { databasePath } from "../paths.js";
import { createTask, deleteTask } from "../task-ops.js";

/** Local calendar entries persist with the daemon database and optional reminders. */
export function createCalendarTools(cwd: string): ToolDefinition[] {
	const schema = Type.Object({ action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("delete")]), id: Type.Optional(Type.String()), title: Type.Optional(Type.String()), start: Type.Optional(Type.String()), end: Type.Optional(Type.String()), notes: Type.Optional(Type.String()), remindMinutesBefore: Type.Optional(Type.Integer({ minimum: 0 })) });
	const tool: ToolDefinition<typeof schema> = { name: "calendar", label: "Local calendar", description: "List, create or delete events in the local AetherOS calendar. Times must include timezone offsets. Optional reminders use the durable task scheduler. This calendar is stored locally.", parameters: schema,
		execute: async (_id, args) => {
			const db = new DatabaseSync(databasePath);
			db.exec("PRAGMA busy_timeout=5000");
			try {
				let result: unknown;
				if (args.action === "list") result = db.prepare("SELECT * FROM calendar_events ORDER BY start_at LIMIT 200").all();
				if (args.action === "create") {
					const start = new Date(args.start ?? "");
					const end = new Date(args.end ?? args.start ?? "");
					if (!args.title?.trim() || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start || !/(Z|[+-]\d{2}:\d{2})$/i.test(args.start ?? "")) throw new Error("Provide title and valid start/end ISO timestamps with timezone");
					const id = randomUUID();
					let reminderId: string | null = null;
					if (args.remindMinutesBefore !== undefined) {
						const runAt = new Date(start.getTime() - args.remindMinutesBefore * 60_000);
						if (runAt.getTime() <= Date.now()) throw new Error("Reminder time must be in the future");
						reminderId = String(createTask({ title: args.title, prompt: `${args.title}\n${start.toISOString()}\n${args.notes ?? ""}`, cwd, schedule: { kind: "once", runAt: runAt.toISOString(), action: "notify" } }).id);
					}
					try { db.prepare("INSERT INTO calendar_events(id,title,start_at,end_at,notes,reminder_task_id) VALUES(?,?,?,?,?,?)").run(id, args.title, start.toISOString(), end.toISOString(), args.notes ?? "", reminderId); }
					catch (error) { if (reminderId) deleteTask(reminderId); throw error; }
					result = { id, title: args.title, start: start.toISOString(), end: end.toISOString(), reminderId };
				}
				if (args.action === "delete") {
					const row = db.prepare("SELECT reminder_task_id FROM calendar_events WHERE id=?").get(args.id ?? "") as { reminder_task_id: string | null } | undefined;
					if (row?.reminder_task_id) deleteTask(row.reminder_task_id);
					result = { deleted: db.prepare("DELETE FROM calendar_events WHERE id=?").run(args.id ?? "").changes > 0 };
				}
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
			} finally { db.close(); }
		},
	};
	return [tool];
}
