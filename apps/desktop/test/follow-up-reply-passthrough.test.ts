import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * D4b regression guard: the daemon answers `follow_up` honestly
 * (`status: "started"` / `status: "queued"` + `position`, and an explicit error
 * when the per-session queue is full). The desktop UI surfaces those values to
 * distinguish a started message from a queued one.
 */
function readRepoFile(relativeFromTestDir: string): string {
	return readFileSync(new URL(relativeFromTestDir, import.meta.url), "utf8");
}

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
		// Collapse whitespace before matching: the JSX may be formatted across
		// several lines, and a formatter run must not turn this guard red.
		const compact = workspace.replace(/\s+/g, " ");
		for (const prop of ["position", "durable", "uncertain"]) {
			// The prop may be read as `queuedFollowUp.position` (inside the
			// `queuedFollowUp &&` guard) or `queuedFollowUp?.position`.
			expect(compact).toMatch(
				new RegExp(`<QueuedFollowUpNotice[^>]*${prop}=\\{queuedFollowUp\\??\\.${prop}\\}`),
			);
		}
	});
});
