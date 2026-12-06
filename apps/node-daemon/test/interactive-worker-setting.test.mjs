import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

/**
 * The switch lives in `app_settings.json` and is read per turn, so a user can flip it in the agent
 * panel without restarting the daemon. The pure routing decision is covered by
 * turn-execution-routing.test.mjs; this pins the settings side of that contract.
 */
const root = mkdtempSync(join(tmpdir(), "aether-worker-setting-"));
const agentDir = join(root, "data", "agent");
process.env.AETHER_DIR = join(root, "data");
mkdirSync(agentDir, { recursive: true });

const { interactiveWorkerEnabled } = await import("../dist/conversation-config.js");

const writeSettings = (value) => writeFileSync(join(agentDir, "app_settings.json"), JSON.stringify(value), "utf8");

test("the interactive worker setting defaults on and honours an explicit false", async () => {
	assert.equal(await interactiveWorkerEnabled(), true, "a missing file means isolation is on");

	writeSettings({ interactiveWorker: false });
	assert.equal(await interactiveWorkerEnabled(), false, "an explicit false keeps turns in the daemon process");

	writeSettings({ interactiveWorker: true });
	assert.equal(await interactiveWorkerEnabled(), true);

	writeSettings({});
	assert.equal(await interactiveWorkerEnabled(), true, "a missing key falls back to the default");

	writeSettings({ interactiveWorker: "false" });
	assert.equal(await interactiveWorkerEnabled(), true, "only a real boolean false opts out");
});
