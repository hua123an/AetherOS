import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createTask, listTasks, setTaskPaused, cancelTaskRun } from "../task-ops.js";
import { activeTaskRuns } from "../task-runtime-control.js";

/** Personal reminders share the durable task scheduler and its run history. */
export function createTaskTools(cwd: string): ToolDefinition[] {
	const createSchema = Type.Object({ title: Type.String({ minLength: 1 }), message: Type.String({ minLength: 1 }), runAt: Type.String({ description: "ISO 8601 timestamp including timezone offset" }) });
	const create: ToolDefinition<typeof createSchema> = {
		name: "reminder_create", label: "Create reminder", description: "Create a persistent one-time reminder. AetherOS displays a desktop notification at the requested time while the application is running.",
		parameters: createSchema,
		execute: async (_id, args) => {
			const date = new Date(args.runAt);
			if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) throw new Error("Reminder time must be a future ISO timestamp with a timezone");
			if (!/(Z|[+-]\d{2}:\d{2})$/i.test(args.runAt)) throw new Error("Include the timezone offset in runAt");
			const task = createTask({ title: args.title, prompt: args.message, cwd, schedule: { kind: "once", runAt: date.toISOString(), action: "notify" } });
			return { content: [{ type: "text", text: JSON.stringify(task) }], details: undefined };
		},
	};
	const list: ToolDefinition = {
		name: "task_status", label: "Task status", description: "List persistent scheduled tasks, reminders and their execution status, progress, errors and results.", parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: JSON.stringify(listTasks()) }], details: undefined }),
	};
	const pauseSchema = Type.Object({ taskId: Type.String(), paused: Type.Boolean() });
	const pause: ToolDefinition<typeof pauseSchema> = {
		name: "task_set_paused", label: "Pause or resume schedule", description: "Pause or resume future executions of a scheduled task or reminder. Does not stop an execution already running.", parameters: pauseSchema,
		execute: async (_id, args) => ({ content: [{ type: "text", text: JSON.stringify(setTaskPaused(args.taskId, args.paused)) }], details: undefined }),
	};
	const cancelSchema = Type.Object({ runId: Type.String() });
	const cancel: ToolDefinition<typeof cancelSchema> = {
		name: "task_cancel_run", label: "Cancel task run", description: "Cancel an active scheduled task run by its run ID from task_status.", parameters: cancelSchema,
		execute: async (_id, args) => {
			const run = listTasks().runs.find((candidate) => candidate.id === args.runId);
			if (run?.trigger === "superagent") throw new Error("Use the SuperAgent task inbox to cancel this delegated run");
			activeTaskRuns.get(args.runId)?.abort(new Error("Task run cancelled by user request"));
			return { content: [{ type: "text", text: JSON.stringify(cancelTaskRun(args.runId)) }], details: undefined };
		},
	};
	return [create, list, pause, cancel];
}
