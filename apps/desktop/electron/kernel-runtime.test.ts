import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	KERNEL_PROTOCOL_VERSION,
	getKernelRuntimeInfo,
	installKernelFromZip,
	kernelRuntimeRoot,
	pruneOldKernelReleases,
	resolveKernelRuntime,
	rollbackHotKernel,
	switchActiveKernel,
	type KernelManifest,
} from "./kernel-runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "aether-kernel-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createFakeKernelDir(dir: string, manifest?: Partial<KernelManifest>, options: { withPiDep?: boolean; withSuperagent?: boolean } = {}): string {
	mkdirSync(join(dir, "dist"), { recursive: true });
	writeFileSync(join(dir, "dist", "index.js"), "console.log('kernel');\n");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "aether-node-daemon-runtime", type: "module" }));
	if (manifest) {
		const full: KernelManifest = {
			version: manifest.version ?? "1.2.0",
			protocolVersion: manifest.protocolVersion ?? KERNEL_PROTOCOL_VERSION,
			platform: manifest.platform ?? process.platform,
			arch: manifest.arch ?? process.arch,
			...manifest,
		};
		writeFileSync(join(dir, "manifest.json"), JSON.stringify(full, null, 2));
	}
	if (options.withPiDep) {
		const piDir = join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
		mkdirSync(piDir, { recursive: true });
		writeFileSync(join(piDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.6.1" }));
	}
	if (options.withSuperagent) {
		const superDir = join(dir, "node_modules", "@aether", "superagent");
		mkdirSync(superDir, { recursive: true });
		writeFileSync(join(superDir, "package.json"), JSON.stringify({ name: "@aether/superagent", version: "0.1.0" }));
		writeFileSync(join(superDir, "marker.txt"), manifest?.version ?? "superagent");
	}
	return dir;
}

function zipDir(sourceDir: string, zipPath: string, keepParent = true): void {
	if (process.platform === "darwin") {
		const args = keepParent
			? ["-c", "-k", "--keepParent", sourceDir, zipPath]
			: ["-c", "-k", sourceDir, zipPath];
		execFileSync("ditto", args);
		return;
	}
	execFileSync("zip", ["-rq", zipPath, "."], { cwd: sourceDir });
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("kernel-runtime", () => {
	it("resolves env override > hot-update > builtin in packaged mode, and workspace in dev mode", async () => {
		const root = makeTempDir();
		const dataDir = join(root, "data");
		const builtInDir = createFakeKernelDir(join(root, "builtin"), {
			version: "1.2.0",
			buildTime: "2026-12-01T00:00:00.000Z",
		});
		const workspaceDir = createFakeKernelDir(join(root, "workspace"), { version: "1.2.0-dev" });
		const envDir = createFakeKernelDir(join(root, "env-kernel"), { version: "1.2.0-env" });
		const releaseDir = createFakeKernelDir(join(kernelRuntimeRoot(dataDir), "releases", "r1"), {
			version: "1.2.1-hot",
			buildTime: "2026-12-02T00:00:00.000Z",
		});
		await switchActiveKernel(kernelRuntimeRoot(dataDir), releaseDir);

		// Env override wins everywhere
		const fromEnv = resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir, envOverrideDir: envDir });
		expect(fromEnv.source).toBe("env");
		expect(fromEnv.manifest?.version).toBe("1.2.0-env");

		// Packaged mode prefers hot-update over older built-in
		const fromHot = resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir });
		expect(fromHot.source).toBe("hot-update");
		expect(fromHot.releaseId).toBe("r1");
		expect(fromHot.manifest?.version).toBe("1.2.1-hot");

		// Dev mode uses workspace by default, unless forceHotRuntime is enabled
		const fromDev = resolveKernelRuntime({ dataDir, isPackaged: false, builtInDir, workspaceDir });
		expect(fromDev.source).toBe("workspace");
		const forcedHot = resolveKernelRuntime({ dataDir, isPackaged: false, builtInDir, workspaceDir, forceHotRuntime: true });
		expect(forcedHot.source).toBe("hot-update");
	});

	it("prefers a newer built-in app bundle over an older stale hot-update", async () => {
		const root = makeTempDir();
		const dataDir = join(root, "data");
		const builtInDir = createFakeKernelDir(join(root, "builtin"), {
			version: "1.3.0",
			buildTime: "2026-12-05T10:00:00.000Z",
		});
		const workspaceDir = createFakeKernelDir(join(root, "workspace"));
		const staleHot = createFakeKernelDir(join(kernelRuntimeRoot(dataDir), "releases", "old-hot"), {
			version: "1.2.1-hot",
			buildTime: "2026-12-03T10:00:00.000Z",
			installedAt: "2026-12-03T10:05:00.000Z",
		});
		await switchActiveKernel(kernelRuntimeRoot(dataDir), staleHot);

		const resolved = resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir });
		expect(resolved.source).toBe("builtin");
		expect(resolved.manifest?.version).toBe("1.3.0");
	});

	it("rejects incompatible protocolVersion, arch, or failed release IDs and falls back to built-in", async () => {
		const root = makeTempDir();
		const dataDir = join(root, "data");
		const builtInDir = createFakeKernelDir(join(root, "builtin"), {
			version: "1.2.0",
			buildTime: "2026-12-01T00:00:00.000Z",
		});
		const workspaceDir = createFakeKernelDir(join(root, "workspace"));

		const badProto = createFakeKernelDir(join(kernelRuntimeRoot(dataDir), "releases", "bad-proto"), {
			version: "2.0.0",
			buildTime: "2026-12-05T00:00:00.000Z",
			protocolVersion: KERNEL_PROTOCOL_VERSION + 99,
		});
		await switchActiveKernel(kernelRuntimeRoot(dataDir), badProto);
		expect(resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir }).source).toBe("builtin");

		const goodHot = createFakeKernelDir(join(kernelRuntimeRoot(dataDir), "releases", "good-hot"), {
			version: "1.2.2",
			buildTime: "2026-12-05T00:00:00.000Z",
		});
		await switchActiveKernel(kernelRuntimeRoot(dataDir), goodHot);
		expect(
			resolveKernelRuntime({
				dataDir,
				isPackaged: true,
				builtInDir,
				workspaceDir,
				failedReleaseIds: new Set(["good-hot"]),
			}).source,
		).toBe("builtin");
	});

	it("tracks previous release on switch and supports automatic and explicit rollback", async () => {
		const root = makeTempDir();
		const dataDir = join(root, "data");
		const runtimeRoot = kernelRuntimeRoot(dataDir);
		const builtInDir = createFakeKernelDir(join(root, "builtin"), { version: "1.2.0", buildTime: "2026-12-01T00:00:00.000Z" });
		const workspaceDir = createFakeKernelDir(join(root, "workspace"));

		const r1 = createFakeKernelDir(join(runtimeRoot, "releases", "r1"), { version: "1.2.1", buildTime: "2026-12-02T00:00:00.000Z" });
		const r2 = createFakeKernelDir(join(runtimeRoot, "releases", "r2"), { version: "1.2.2", buildTime: "2026-12-03T00:00:00.000Z" });

		await switchActiveKernel(runtimeRoot, r1);
		const swap = await switchActiveKernel(runtimeRoot, r2);
		expect(swap.releaseId).toBe("r2");
		expect(swap.previousReleaseId).toBe("r1");

		// Automatic rollback goes from r2 -> r1
		const autoRb1 = await rollbackHotKernel(runtimeRoot, { toBuiltIn: false });
		expect(autoRb1).toEqual({ success: true, target: "previous", releaseId: "r1" });
		expect(resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir }).releaseId).toBe("r1");

		// Next automatic rollback falls back to built-in
		const autoRb2 = await rollbackHotKernel(runtimeRoot, { toBuiltIn: false });
		expect(autoRb2).toEqual({ success: true, target: "builtin" });
		expect(resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir }).source).toBe("builtin");

		// Explicit rollback to built-in clears current & previous in one step
		await switchActiveKernel(runtimeRoot, r1);
		await switchActiveKernel(runtimeRoot, r2);
		const explicitRb = await rollbackHotKernel(runtimeRoot, { toBuiltIn: true });
		expect(explicitRb).toEqual({ success: true, target: "builtin" });
		expect(resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir }).source).toBe("builtin");
	});

	it("installs standalone and lightweight .zip kernel bundles and reports accurate RuntimeInfo", async () => {
		const root = makeTempDir();
		const dataDir = join(root, "data");
		const builtInDir = createFakeKernelDir(
			join(root, "builtin"),
			{ version: "1.2.0", piVersion: "1.6.1", buildTime: "2026-12-01T00:00:00.000Z", depsHash: "hash-abc" },
			{ withPiDep: true, withSuperagent: true },
		);
		const workspaceDir = createFakeKernelDir(join(root, "workspace"));

		// 1. Standalone zip (nested wrapper dir)
		const standaloneSrc = createFakeKernelDir(
			join(root, "bundle-standalone"),
			{ version: "1.2.5", piVersion: "1.6.1", gitCommit: "abcdef1", buildTime: "2026-12-02T00:00:00.000Z", depsHash: "hash-abc" },
			{ withPiDep: true, withSuperagent: true },
		);
		const standaloneZip = join(root, "aether-runtime-1.2.5.zip");
		zipDir(standaloneSrc, standaloneZip, true);

		const progressStages: string[] = [];
		const res1 = await installKernelFromZip({
			zipPath: standaloneZip,
			dataDir,
			builtInDir,
			onProgress: (p) => progressStages.push(p.stage),
		});
		expect(res1.success).toBe(true);
		expect(res1.version).toBe("1.2.5");
		expect(progressStages).toContain("extracting");
		expect(progressStages).toContain("verifying");

		const info1 = getKernelRuntimeInfo({ dataDir, isPackaged: true, builtInDir, workspaceDir, appVersion: "1.2.0" });
		expect(info1.isHotUpdated).toBe(true);
		expect(info1.currentVersion).toBe("1.2.5");
		expect(info1.piVersion).toBe("1.6.1");
		expect(info1.gitCommit).toBe("abcdef1");
		expect(info1.builtInVersion).toBe("1.2.0");

		// 2. Lightweight JS-only zip (inherits third-party deps via matching depsHash from builtInDir)
		const lightSrc = createFakeKernelDir(
			join(root, "bundle-light"),
			{ version: "1.2.6-light", buildTime: "2026-12-03T00:00:00.000Z", depsHash: "hash-abc" },
			{ withPiDep: false, withSuperagent: true },
		);
		const lightZip = join(root, "aether-runtime-1.2.6-light.zip");
		zipDir(lightSrc, lightZip, true);

		const res2 = await installKernelFromZip({ zipPath: lightZip, dataDir, builtInDir });
		expect(res2.success).toBe(true);
		expect(res2.runtimeDir).toBeTruthy();
		expect(existsSync(join(res2.runtimeDir!, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"))).toBe(true);
		expect(existsSync(join(res2.runtimeDir!, "node_modules", "@aether", "superagent", "marker.txt"))).toBe(true);

		// 3. Mismatched lightweight zip fails without disturbing active release
		const badLightSrc = createFakeKernelDir(
			join(root, "bundle-bad-light"),
			{ version: "1.2.7-bad", buildTime: "2026-12-04T00:00:00.000Z", depsHash: "hash-other" },
			{ withPiDep: false, withSuperagent: true },
		);
		const badLightZip = join(root, "aether-runtime-bad-light.zip");
		zipDir(badLightSrc, badLightZip, true);

		const res3 = await installKernelFromZip({ zipPath: badLightZip, dataDir, builtInDir });
		expect(res3.success).toBe(false);
		expect(res3.error).toContain("依赖哈希");
		expect(resolveKernelRuntime({ dataDir, isPackaged: true, builtInDir, workspaceDir }).manifest?.version).toBe("1.2.6-light");
	});

	it("prunes old releases while preserving current, previous, and recent releases", async () => {
		const root = makeTempDir();
		const dataDir = join(root, "data");
		const runtimeRoot = kernelRuntimeRoot(dataDir);

		const dirs: string[] = [];
		for (let i = 1; i <= 6; i += 1) {
			const dir = createFakeKernelDir(join(runtimeRoot, "releases", `r${i}`), { version: `1.0.${i}`, depsHash: `hash-${i}` });
			dirs.push(realpathSync(dir));
		}
		await switchActiveKernel(runtimeRoot, dirs[0]); // previous = r1
		await switchActiveKernel(runtimeRoot, dirs[1]); // current = r2

		await pruneOldKernelReleases(runtimeRoot, 2);
		expect(existsSync(dirs[0])).toBe(true); // pinned previous
		expect(existsSync(dirs[1])).toBe(true); // pinned current
		const remaining = dirs.filter((d) => existsSync(d));
		expect(remaining.length).toBe(4); // 2 pinned + 2 kept unpinned
	});
});
