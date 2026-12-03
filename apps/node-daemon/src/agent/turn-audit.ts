import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "../paths.js";

/**
 * Opt-in per-turn timing audit.
 *
 * "The agent feels slow" is not actionable on its own: a turn is desktop submit → daemon setup
 * (context, mandate, MCP, session) → N model calls → N tool runs, and the wall clock hides which
 * one owns the seconds. This writes one JSON line per turn with those phases separated.
 *
 * Off by default. Enable with `touch <dataDir>/traces/TURN_AUDIT` (works for a Finder-launched app,
 * which does not inherit shell environment) or `AETHER_TURN_AUDIT=1`.
 */
const TRACE_DIR = () => join(dataDir, "traces");
const markerPath = () => join(TRACE_DIR(), "TURN_AUDIT");
const auditPath = () => join(TRACE_DIR(), "turn-audit.jsonl");

export function turnAuditEnabled(): boolean {
	if (process.env.AETHER_TURN_AUDIT === "1") return true;
	try { return existsSync(markerPath()); } catch { return false; }
}

/** Best-effort append; auditing must never change a turn's outcome or timing. */
export function writeTurnAudit(entry: Record<string, unknown>): void {
	if (!turnAuditEnabled()) return;
	const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
	void mkdir(TRACE_DIR(), { recursive: true, mode: 0o700 })
		.then(() => appendFile(auditPath(), line, { encoding: "utf8", mode: 0o600 }))
		.catch(() => undefined);
}

export type TurnCallAudit = {
	/** Time from the agent turn starting to the provider's first streamed byte. */
	ttftMs: number | null;
	/** Provider-reported total for this call, which includes TTFT. */
	totalMs: number | null;
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	output?: number;
	reasoning?: number;
	stopReason?: string;
};

/**
 * Times the model calls of one turn.
 *
 * `turn_start` is emitted before the request goes out and `message_end` after the answer is fully
 * streamed, so the gap between them is the provider's own consumption, not daemon work.
 */
export function createTurnCallTimer(): {
	observe(event: Record<string, unknown>): void;
	calls(): TurnCallAudit[];
	flags(): Record<string, number>;
	/** Epoch ms of the first model call, or undefined if the turn never reached the provider. */
	firstCallAt(): number | undefined;
} {
	let currentStart: number | undefined;
	let firstByteAt: number | undefined;
	let firstCallAt: number | undefined;
	const collected: TurnCallAudit[] = [];
	const flags = { retries: 0, stalledEvents: 0 };
	return {
		observe(event) {
			switch (event.type) {
				case "turn_start":
					currentStart = Date.now();
					firstCallAt ??= currentStart;
					break;
				case "message_start":
				case "message_update":
					if (currentStart !== undefined) firstByteAt ??= Date.now();
					break;
				case "auto_retry_start":
					flags.retries += 1;
					break;
				case "message_end": {
					const message = event.message as { role?: unknown; usage?: Record<string, number>; durationMs?: number; stopReason?: string } | undefined;
					if (message?.role !== "assistant" || currentStart === undefined) return;
					const usage = message.usage ?? {};
					collected.push({
						ttftMs: firstByteAt === undefined ? null : firstByteAt - currentStart,
						totalMs: typeof message.durationMs === "number" ? message.durationMs : Date.now() - currentStart,
						...(typeof usage.input === "number" ? { input: usage.input } : {}),
						...(typeof usage.cacheRead === "number" ? { cacheRead: usage.cacheRead } : {}),
						...(typeof usage.cacheWrite === "number" ? { cacheWrite: usage.cacheWrite } : {}),
						...(typeof usage.output === "number" ? { output: usage.output } : {}),
						...(typeof usage.reasoning === "number" ? { reasoning: usage.reasoning } : {}),
						...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
					});
					currentStart = undefined;
					firstByteAt = undefined;
					break;
				}
			}
		},
		calls: () => collected,
		flags: () => ({ ...flags }),
		firstCallAt: () => firstCallAt,
	};
}
