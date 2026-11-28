import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
const electronMainSource = readFileSync(new URL("../../electron/main.ts", import.meta.url), "utf8");

describe("send message idempotency wiring", () => {
	it("reuses the optimistic submission ID through the desktop API", () => {
		expect(appSource).toContain("reusableSubmissionId(retryCandidate, prompt, images) ?? crypto.randomUUID()");
		expect(appSource).toContain("pending.submissionId,");
		expect(apiSource).toContain('"send_message", {');
		expect(apiSource).toContain("submissionId,");
		expect(apiSource).toContain("\t\t}, 1),");
		expect(electronMainSource).toContain('case "send_message":');
		expect(electronMainSource).toContain("...(typeof input.submissionId === \"string\" ? { submissionId: input.submissionId } : {})");
	});
});
