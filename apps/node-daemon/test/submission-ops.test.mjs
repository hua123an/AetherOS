import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { test } from "vitest";

test("conversation submissions are idempotent, reject payload changes, and recover as interrupted without replay", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-submission-test-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, submissions] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/submission-ops.js"),
		]);
		await initializeNodeDatabase();
		const payloadDigest = createHash("sha256").update(JSON.stringify({ message: "hello", images: [] })).digest("hex");
		const admitted = submissions.admitConversationSubmission({ sessionId: "session-1", submissionId: "submission-1", payloadDigest });
		assert.equal(admitted.duplicate, false);
		assert.equal(admitted.submission.status, "admitted");
		const replay = submissions.admitConversationSubmission({ sessionId: "session-1", submissionId: "submission-1", payloadDigest });
		assert.equal(replay.duplicate, true);
		assert.equal(replay.submission.status, "admitted");
		assert.throws(() => submissions.admitConversationSubmission({ sessionId: "session-1", submissionId: "submission-1", payloadDigest: "a".repeat(64) }), /reused with different content/);
		assert.equal(submissions.setConversationSubmissionStatus("session-1", "submission-1", "running"), true);
		assert.equal(submissions.recoverInterruptedConversationSubmissions(), 1);
		const recovered = submissions.getConversationSubmission("session-1", "submission-1");
		assert.equal(recovered.status, "interrupted");
		assert.match(recovered.error, /restarted/);
		assert.equal(submissions.admitConversationSubmission({ sessionId: "session-1", submissionId: "submission-1", payloadDigest }).submission.status, "interrupted", "replay returns the durable interruption instead of executing the prompt twice");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
