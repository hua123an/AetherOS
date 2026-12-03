import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { test } from "vitest";

/**
 * The gated bash tool used to clamp every command to 60 seconds, even when the
 * model asked for longer. A cargo/tauri build therefore died at the minute mark
 * and the agent fell back to backgrounding it and polling with `sleep`, which is
 * the shape of a "slow" turn: many extra steps, none of them progress.
 */
test("gated bash honours the requested timeout up to a build-sized ceiling", async () => {
	const gateway = await import("../dist/agent/capability-gateway.js");
	assert.equal(gateway.DEFAULT_BASH_TIMEOUT_SECONDS, 120);
	assert.equal(gateway.MAX_BASH_TIMEOUT_SECONDS, 600);
	assert.equal(gateway.clampBashTimeout(undefined), 120, "no request means the documented default");
	assert.equal(gateway.clampBashTimeout(300), 300, "a five minute build is not silently cut to one minute");
	assert.equal(gateway.clampBashTimeout(1), 1);
	assert.equal(gateway.clampBashTimeout(0), 120, "a zero or negative timeout is meaningless; use the default");
	assert.equal(gateway.clampBashTimeout(Number.NaN), 120);
	assert.equal(gateway.clampBashTimeout(Number.POSITIVE_INFINITY), 120);
	assert.equal(gateway.clampBashTimeout(99_999), 600, "and still stops at the ceiling");
});

test("the bash tool description states the timeout the daemon actually enforces", async () => {
	const gateway = await import("../dist/agent/capability-gateway.js");
	const tools = await gateway.createPiCodingCapabilityTools(await realpath(process.cwd()), "test-mandate");
	const bash = tools.find((tool) => tool.name === "bash");
	assert.ok(bash, "the coding toolset exposes bash");
	assert.match(bash.description, /Default timeout: 120 seconds/);
	assert.match(bash.description, /maximum: 600 seconds/);
	assert.doesNotMatch(bash.description, /no default timeout/, "the SDK default text would invite an unbounded command");
});
