import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * D4b regression guard: the daemon answers `follow_up` honestly
 * (`status: "started"` / `status: "queued"` + `position`, and an explicit error
 * when the per-session queue is full), and the Tauri wrapper used to throw that
 * answer away and return `Ok(json!(true))`. From the user's seat a parked
 * message then looked exactly like a sent one.
 *
 * A pure TS test cannot observe a Rust handler, so this pins the wrapper's shape
 * at the source level — the same approach the repo already uses for UI
 * invariants that a unit test cannot reach.
 */
function readRepoFile(relativeFromTestDir: string): string {
	return readFileSync(new URL(relativeFromTestDir, import.meta.url), "utf8");
}

/** The arm of `handle_invoke` that serves `follow_up_conversation`. */
function followUpArm(source: string): string {
	const start = source.indexOf('"follow_up_conversation" => {');
	expect(start).toBeGreaterThan(-1);
	const end = source.indexOf('"abort_conversation" => {', start);
	expect(end).toBeGreaterThan(start);
	return source.slice(start, end);
}

describe("follow_up_conversation reply passthrough", () => {
	const handlers = readRepoFile("../src-tauri/src/ipc_handlers.rs");

	it("returns the daemon's reply instead of a hardcoded true", () => {
		const arm = followUpArm(handlers);

		expect(arm).not.toContain("Ok(json!(true))");
		// The daemon's answer is bound and handed back untouched, so `status`,
		// `position` and `images` reach the frontend.
		expect(arm).toMatch(/let reply = client\s*\.request\(/);
		expect(arm).toContain("Ok(reply)");
	});

	it("keeps the queue-full error a real error", () => {
		const arm = followUpArm(handlers);

		// `?` on the request: a full queue (the daemon rejects it) must surface as
		// a rejected invoke, never as a successful-looking true.
		expect(arm).toMatch(/\.await\?;/);
	});
});

describe("queued follow-up reaches the composer", () => {
	it("types the invoke result as the daemon reply", () => {
		const api = readRepoFile("../web/api.ts");

		expect(api).toContain("call<FollowUpReply | boolean>(\"follow_up_conversation\"");
	});

	it("parses the reply and shows a queued position", () => {
		const app = readRepoFile("../web/App.tsx");
		const workspace = readRepoFile("../web/components/surfaces/workspace/workspace-preview.tsx");

		// followUpMessage → parser → queued state → composer notice prop.
		expect(app).toContain("parseFollowUpReply(reply)");
		expect(app).toContain('outcome.status === "queued"');
		expect(app).toMatch(/setQueuedFollowUps\(/);
		expect(app).toMatch(/queuedFollowUp=\{selectedInstanceId \? queuedFollowUps\[selectedInstanceId\] : undefined\}/);
		expect(workspace).toContain("<QueuedFollowUpNotice position={queuedFollowUp?.position} />");
	});
});
