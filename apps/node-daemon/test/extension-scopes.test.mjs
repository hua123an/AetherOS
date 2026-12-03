import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("a mandate runs several extension roots side by side", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-extension-scopes-"));
	const previousDataDir = process.env.AETHER_DIR;
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, security] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		const cwd = await realpath(isolated);
		const looseRoot = join(isolated, "agent", "extensions");
		const packageRoot = join(isolated, "agent", "npm", "node_modules", "pi-mcp-adapter");
		await Promise.all([mkdir(looseRoot, { recursive: true }), mkdir(packageRoot, { recursive: true })]);
		// macOS reaches temporary directories through a /var symlink, and grants store realpaths.
		const loosePath = await realpath(looseRoot);
		const packagePath = await realpath(packageRoot);
		const mandateId = await security.beginExecutionMandate({
			source: "extension-scopes-test",
			cwd,
			objective: "load every installed extension",
			codingMode: false,
		});
		const constraints = { approvalRequired: true, isolatedProcess: true };
		await security.grantMandateCapability({ mandateId, capability: "extension.invoke", scopePath: looseRoot, constraints });
		// The second root used to fail with "Mandate already has a different scope for extension.invoke".
		await security.grantMandateCapability({ mandateId, capability: "extension.invoke", scopePath: packageRoot, constraints });
		// Granting the same root twice stays idempotent.
		await security.grantMandateCapability({ mandateId, capability: "extension.invoke", scopePath: looseRoot, constraints });

		const extensionGrants = security
			.listCapabilitySecurityRecords()
			.grants.filter((grant) => grant.mandateId === mandateId && grant.capability === "extension.invoke");
		assert.deepEqual(
			extensionGrants.map((grant) => grant.scopePath).sort(),
			[loosePath, packagePath].sort(),
			"each loaded extension root keeps its own grant",
		);

		const authorize = (resource) =>
			security.authorizeAction({ mandateId, capability: "extension.invoke", action: "load", resource, argumentsDigest: createHash("sha256").update(resource).digest("hex") });
		assert.equal(authorize(join(loosePath, "wechat-article.ts")).allowed, true);
		assert.equal(authorize(join(packagePath, "index.ts")).allowed, true);
		const foreign = authorize(join(isolated, "unrelated", "other.ts"));
		assert.equal(foreign.allowed, false, "an extension outside every granted root stays denied");
		assert.match(foreign.reason, /No active grant covers/);

		// Every other capability keeps exactly one scope per mandate.
		const narrowDir = join(cwd, "narrow");
		await mkdir(narrowDir, { recursive: true });
		await assert.rejects(
			security.grantMandateCapability({ mandateId, capability: "web.read", scopePath: narrowDir, constraints: {} }),
			/already has a different scope for web.read/,
		);
	} finally {
		if (previousDataDir === undefined) delete process.env.AETHER_DIR;
		else process.env.AETHER_DIR = previousDataDir;
		await rm(isolated, { recursive: true, force: true });
	}
});
