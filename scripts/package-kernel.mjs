#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageKernelRuntime } from "../apps/desktop/scripts/kernel-staging.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, "..");
const desktopDir = join(rootDir, "apps/desktop");

function parseArgs(argv) {
	const opts = {
		skipBuild: false,
		light: false,
		version: undefined,
		outDir: join(rootDir, "release"),
		platform: process.env.AETHER_TARGET_PLATFORM || process.platform,
		arch: process.env.AETHER_TARGET_ARCH || process.arch,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--skip-build") opts.skipBuild = true;
		else if (arg === "--light") opts.light = true;
		else if (arg === "--version" && argv[i + 1]) opts.version = argv[++i];
		else if (arg === "--out-dir" && argv[i + 1]) opts.outDir = resolve(argv[++i]);
		else if (arg === "--platform" && argv[i + 1]) opts.platform = argv[++i];
		else if (arg === "--arch" && argv[i + 1]) opts.arch = argv[++i];
		else if (arg === "-h" || arg === "--help") {
			console.log([
				"Usage: node scripts/package-kernel.mjs [options]",
				"",
				"Options:",
				"  --skip-build       Skip compiling packages/superagent and apps/node-daemon",
				"  --light            Package JS-only lightweight zip (requires matching depsHash on target)",
				"  --version <ver>    Override kernel version label",
				"  --out-dir <dir>    Output directory (default: release/)",
				"  --platform <os>    Target platform (default: host platform)",
				"  --arch <arch>      Target architecture (default: host arch)",
			].join("\n"));
			process.exit(0);
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return opts;
}

function createZipArchive(sourceDir, zipPath) {
	if (process.platform === "darwin") {
		execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", sourceDir, zipPath], { stdio: "inherit" });
		return;
	}
	execFileSync("zip", ["-rq", zipPath, "."], { cwd: sourceDir, stdio: "inherit" });
}

async function main() {
	const startedAt = Date.now();
	const opts = parseArgs(process.argv.slice(2));
	if (!opts.skipBuild) {
		console.log("1/3 Compiling kernel (packages/superagent + apps/node-daemon)...");
		execFileSync("yarn", ["--cwd", "apps/node-daemon", "build"], { cwd: rootDir, stdio: "inherit" });
	} else {
		console.log("1/3 Skipping TypeScript build (--skip-build).");
	}

	const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
	const version = opts.version || rootPkg.version || "0.1.0";
	const safeVersion = version.replace(/[^a-zA-Z0-9._-]+/g, "-");
	const suffix = opts.light ? "-light" : "";
	const bundleName = `aether-runtime-${safeVersion}-${opts.platform}-${opts.arch}${suffix}`;
	const tempRoot = join(opts.outDir, `.kernel-stage-${process.pid}-${randomUUID().slice(0, 8)}`);
	const stageDir = join(tempRoot, bundleName);
	const zipPath = join(opts.outDir, `${bundleName}.zip`);

	try {
		await mkdir(opts.outDir, { recursive: true });
		console.log(`2/3 Staging ${opts.light ? "lightweight" : "standalone"} kernel bundle...`);
		const staged = await stageKernelRuntime({
			rootDir,
			desktopDir,
			outputDir: stageDir,
			mode: opts.light ? "light" : "standalone",
			version,
			targetPlatform: opts.platform,
			targetArch: opts.arch,
		});

		await rm(zipPath, { force: true });
		console.log(`3/3 Creating archive ${zipPath}...`);
		createZipArchive(stageDir, zipPath);

		const info = await stat(zipPath);
		const sizeMb = (info.size / (1024 * 1024)).toFixed(2);
		const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
		console.log(`✅ 内核更新包已生成: ${zipPath}`);
		console.log(`   Version  : v${staged.manifest.version} (pi v${staged.manifest.piVersion || "unknown"}, commit ${staged.manifest.gitCommit || "unknown"})`);
		console.log(`   DepsHash : ${staged.depsHash}`);
		console.log(`   Mode     : ${opts.light ? "lightweight (JS-only)" : "standalone (offline full)"}`);
		console.log(`   Size     : ${sizeMb} MB (${elapsed}s)`);
	} finally {
		await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
	}
}

main().catch((error) => {
	console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
