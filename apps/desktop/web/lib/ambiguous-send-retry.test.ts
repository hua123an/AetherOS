import { describe, expect, it } from "vitest";
import { reusableSubmissionId } from "./ambiguous-send-retry";

const image = { type: "image" as const, mimeType: "image/png", data: "same-image" };

describe("ambiguous send retry", () => {
	const candidate = { submissionId: "submission-1", prompt: "run this", images: [image], expiresAt: 10_000 };

	it("reuses the ID only for the same unexpired prompt and attachments", () => {
		expect(reusableSubmissionId(candidate, "run this", [image], 9_999)).toBe("submission-1");
		expect(reusableSubmissionId(candidate, "run this", [{ ...image, data: "other" }], 9_999)).toBeUndefined();
		expect(reusableSubmissionId(candidate, "run this again", [image], 9_999)).toBeUndefined();
		expect(reusableSubmissionId(candidate, "run this", [image], 10_000)).toBeUndefined();
	});
});
