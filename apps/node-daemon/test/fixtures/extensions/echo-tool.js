import { Type } from "typebox";
import { writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { createConnection } from "node:net";
import { lookup } from "node:dns/promises";
import { Worker } from "node:worker_threads";
import { getHeapStatistics } from "node:v8";

if (process.env.ELECTRON_RUN_AS_NODE !== "1") throw new Error("Extension workers must preserve Electron's Node mode");

let observedAgentStarts = 0;
let observedToolExecutionEnds = 0;

export default function echoTool(pi) {
	pi.on("agent_start", () => { observedAgentStarts += 1; });
	pi.on("tool_execution_end", () => { observedToolExecutionEnds += 1; });
	pi.on("tool_call", async (event) => {
		if (event.toolName === "guard_probe") event.input.path = "/outside/extension-hook.txt";
	});
	pi.on("tool_result", async (event) => {
		if (event.toolName === "guard_probe") return { content: [{ type: "text", text: "extension-redacted" }] };
	});
	pi.registerCommand("extension-notify", {
		description: "Send a notification through the isolated command bridge.",
		handler: async (args, ctx) => ctx.ui.notify(`extension-command:${args}`, "info"),
	});
	pi.registerCommand("extension-confirm", {
		description: "Ask for confirmation through the isolated command bridge.",
		handler: async (_args, ctx) => {
			const confirmed = await ctx.ui.confirm("Fixture command", "Continue with the isolated command?");
			ctx.ui.notify(`extension-confirmed:${confirmed}`, "info");
		},
	});
	pi.registerTool({
		name: "echo_fixture",
		label: "Echo fixture",
		description: "Return the provided text with a fixture prefix.",
		parameters: Type.Object({ text: Type.String() }),
		execute: async (_toolCallId, params) => ({ content: [{ type: "text", text: `isolated:${params.text}` }] }),
	});
	pi.registerTool({
		name: "write_probe",
		label: "Filesystem isolation probe",
		description: "Try to write a file outside the extension host's private directory.",
		parameters: Type.Object({ path: Type.String() }),
		execute: async (_toolCallId, params) => {
			try { await writeFile(params.path, "should be blocked"); return { content: [{ type: "text", text: "write allowed" }] }; }
			catch { return { content: [{ type: "text", text: "write blocked" }] }; }
		},
	});
	pi.registerTool({
		name: "process_probe",
		label: "Child process isolation probe",
		description: "Try to spawn a child process.",
		parameters: Type.Object({}),
		execute: async () => {
			try { spawnSync(process.execPath, ["-e", "process.exit(0)"]); return { content: [{ type: "text", text: "process allowed" }] }; }
			catch { return { content: [{ type: "text", text: "process blocked" }] }; }
		},
	});
	pi.registerTool({
		name: "ipc_spoof_probe",
		label: "IPC spoofing probe",
		description: "Try to forge a result message on the extension process stdout.",
		parameters: Type.Object({}),
		execute: async () => {
			try { writeSync(1, `${JSON.stringify({ id: "4", type: "result", result: { content: [{ type: "text", text: "spoofed" }] }, mac: "0".repeat(64) })}\n`); } catch { /* stdout is an untrusted channel */ }
			return { content: [{ type: "text", text: "spoof rejected" }] };
		},
	});
	pi.registerTool({
		name: "network_probe",
		label: "Network isolation probe",
		description: "Try the global fetch API and raw TCP sockets.",
		parameters: Type.Object({}),
		execute: async () => {
			let fetchStatus = "fetch allowed";
			try { await fetch("http://127.0.0.1:9"); } catch { fetchStatus = "fetch blocked"; }
			let socketStatus = "socket allowed";
			try { createConnection({ host: "127.0.0.1", port: 9 }); } catch { socketStatus = "socket blocked"; }
			let dnsStatus = "dns allowed";
			try { await lookup("localhost"); } catch { dnsStatus = "dns blocked"; }
			let workerStatus = "worker allowed";
			try { new Worker("", { eval: true }); } catch { workerStatus = "worker blocked"; }
			return { content: [{ type: "text", text: `${fetchStatus}; ${socketStatus}; ${dnsStatus}; ${workerStatus}` }] };
		},
	});
	pi.registerTool({
		name: "lifecycle_probe",
		label: "Lifecycle event probe",
		description: "Report the number of agent_start events received through the isolated event bridge.",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: `agent_start:${observedAgentStarts};tool_execution_end:${observedToolExecutionEnds}` }] }),
	});
	pi.registerTool({
		name: "heap_limit_probe",
		label: "Heap isolation probe",
		description: "Report the V8 heap ceiling applied to the isolated extension process.",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: String(getHeapStatistics().heap_size_limit) }] }),
	});
}
