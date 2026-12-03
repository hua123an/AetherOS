import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCallback);

/** Keep in sync with `PROTOCOL_VERSION` in `apps/node-daemon/src/protocol.ts`. */
export const KERNEL_PROTOCOL_VERSION = 1;

export interface KernelManifest {
	version: string;
	piVersion?: string;
	buildTime?: string;
	installedAt?: string;
	gitCommit?: string;
	depsHash?: string;
	protocolVersion?: number;
	platform?: string;
	arch?: string;
}

export type KernelSource = "env" | "hot-update" | "builtin" | "workspace";

export interface ResolvedKernel {
	source: KernelSource;
	runtimeDir: string;
	entryPath: string;
	manifest?: KernelManifest;
	releaseId?: string;
}

export interface KernelRuntimeInfo {
	currentVersion: string;
	piVersion?: string;
	buildTime?: string;
	gitCommit?: string;
	isHotUpdated: boolean;
	runtimePath: string;
	builtInVersion?: string;
	builtInPath: string;
}

export interface KernelUpdateProgress {
	stage: "downloading" | "extracting" | "verifying" | "restarting" | "completed" | "error";
	percent: number;
	message?: string;
}

export interface InstallKernelResult {
	success: boolean;
	version?: string;
	releaseId?: string;
	runtimeDir?: string;
	manifest?: KernelManifest;
	error?: string;
}

export interface RollbackKernelResult {
	success: boolean;
	target?: "previous" | "builtin";
	releaseId?: string;
	error?: string;
}

export interface ActiveDaemonRecord {
	pid?: number;
	socketPath: string;
	runtimePath: string;
	version: string;
	source: KernelSource;
	releaseId?: string;
	updatedAt: string;
}

export function kernelRuntimeRoot(dataDir: string): string {
	return join(dataDir, "runtime");
}

export function readKernelManifest(runtimeDir: string): KernelManifest | undefined {
	const manifestPath = join(runtimeDir, "manifest.json");
	if (!existsSync(manifestPath)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || typeof raw.version !== "string" || !raw.version.trim()) {
			return undefined;
		}
		const buildTime = typeof raw.buildTime === "string"
			? raw.buildTime
			: typeof raw.builtAt === "string"
				? raw.builtAt
				: undefined;
		return {
			version: raw.version.trim(),
			piVersion: typeof raw.piVersion === "string" ? raw.piVersion : undefined,
			buildTime,
			installedAt: typeof raw.installedAt === "string" ? raw.installedAt : undefined,
			gitCommit: typeof raw.gitCommit === "string" ? raw.gitCommit : undefined,
			depsHash: typeof raw.depsHash === "string" ? raw.depsHash : undefined,
			protocolVersion: typeof raw.protocolVersion === "number" ? raw.protocolVersion : undefined,
			platform: typeof raw.platform === "string" ? raw.platform : undefined,
			arch: typeof raw.arch === "string" ? raw.arch : undefined,
		};
	} catch {
		return undefined;
	}
}

export function validateKernelDir(
	runtimeDir: string,
	options: { expectedPlatform?: string; expectedArch?: string } = {},
): { ok: true; entryPath: string; manifest?: KernelManifest } | { ok: false; reason: string } {
	const entryPath = join(runtimeDir, "dist", "index.js");
	if (!existsSync(entryPath)) {
		return { ok: false, reason: `缺少内核入口文件: ${entryPath}` };
	}
	const manifest = readKernelManifest(runtimeDir);
	if (manifest) {
		if (manifest.protocolVersion !== undefined && manifest.protocolVersion !== KERNEL_PROTOCOL_VERSION) {
			return {
				ok: false,
				reason: `内核协议版本不兼容 (kernel=${manifest.protocolVersion}, desktop=${KERNEL_PROTOCOL_VERSION})`,
			};
		}
		const expectedPlatform = options.expectedPlatform ?? process.platform;
		if (manifest.platform && expectedPlatform && manifest.platform !== expectedPlatform) {
			return { ok: false, reason: `内核平台不匹配 (kernel=${manifest.platform}, host=${expectedPlatform})` };
		}
		const expectedArch = options.expectedArch ?? process.arch;
		if (manifest.arch && expectedArch && manifest.arch !== expectedArch) {
			return { ok: false, reason: `内核架构不匹配 (kernel=${manifest.arch}, host=${expectedArch})` };
		}
	}
	return { ok: true, entryPath, manifest };
}

function parseTimestampMs(value?: string): number | undefined {
	if (!value) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

export function resolveKernelRuntime(options: {
	dataDir: string;
	isPackaged: boolean;
	builtInDir: string;
	workspaceDir: string;
	envOverrideDir?: string;
	forceHotRuntime?: boolean;
	failedReleaseIds?: ReadonlySet<string>;
	expectedPlatform?: string;
	expectedArch?: string;
}): ResolvedKernel {
	const expectedPlatform = options.expectedPlatform ?? process.platform;
	const expectedArch = options.expectedArch ?? process.arch;

	if (options.envOverrideDir?.trim()) {
		const overrideDir = resolve(options.envOverrideDir.trim());
		const validated = validateKernelDir(overrideDir, { expectedPlatform, expectedArch });
		if (!validated.ok) {
			throw new Error(`AETHER_DAEMON_RUNTIME_DIR 无效 (${overrideDir}): ${validated.reason}`);
		}
		return {
			source: "env",
			runtimeDir: overrideDir,
			entryPath: validated.entryPath,
			manifest: validated.manifest,
		};
	}

	const builtInManifest = readKernelManifest(options.builtInDir);
	if (options.isPackaged || options.forceHotRuntime) {
		const runtimeRoot = kernelRuntimeRoot(options.dataDir);
		const currentLink = join(runtimeRoot, "current");
		if (existsSync(currentLink)) {
			try {
				const realDir = realpathSync(currentLink);
				const releaseId = basename(realDir);
				if (!options.failedReleaseIds?.has(releaseId)) {
					const validated = validateKernelDir(realDir, { expectedPlatform, expectedArch });
					if (validated.ok) {
						const hotTimestamp = parseTimestampMs(validated.manifest?.installedAt ?? validated.manifest?.buildTime);
						const builtInTimestamp = parseTimestampMs(builtInManifest?.buildTime);
						// When a newer AetherOS.app is installed over an older hot-updated kernel,
						// prefer the newer built-in bundle automatically unless the hot kernel was
						// installed/built more recently.
						const supersededByNewerBuiltIn =
							options.isPackaged
							&& builtInTimestamp !== undefined
							&& hotTimestamp !== undefined
							&& builtInTimestamp > hotTimestamp;
						if (!supersededByNewerBuiltIn) {
							return {
								source: "hot-update",
								runtimeDir: realDir,
								entryPath: validated.entryPath,
								manifest: validated.manifest,
								releaseId,
							};
						}
					}
				}
			} catch {
				// Broken symlink or unreadable hot-update dir: fall back cleanly to built-in/workspace.
			}
		}
	}

	if (options.isPackaged) {
		const entryPath = join(options.builtInDir, "dist", "index.js");
		return {
			source: "builtin",
			runtimeDir: options.builtInDir,
			entryPath,
			manifest: builtInManifest,
		};
	}

	const workspaceEntry = join(options.workspaceDir, "dist", "index.js");
	return {
		source: "workspace",
		runtimeDir: options.workspaceDir,
		entryPath: workspaceEntry,
		manifest: readKernelManifest(options.workspaceDir),
	};
}

export function getKernelRuntimeInfo(options: {
	dataDir: string;
	isPackaged: boolean;
	builtInDir: string;
	workspaceDir: string;
	appVersion: string;
	envOverrideDir?: string;
	forceHotRuntime?: boolean;
	activeKernel?: ResolvedKernel;
	liveHealth?: Record<string, unknown>;
}): KernelRuntimeInfo {
	const resolved = options.activeKernel ?? resolveKernelRuntime({
		dataDir: options.dataDir,
		isPackaged: options.isPackaged,
		builtInDir: options.builtInDir,
		workspaceDir: options.workspaceDir,
		envOverrideDir: options.envOverrideDir,
		forceHotRuntime: options.forceHotRuntime,
	});
	const builtInManifest = readKernelManifest(options.builtInDir);
	const manifest = resolved.manifest ?? readKernelManifest(resolved.runtimeDir);
	const liveVersion = typeof options.liveHealth?.version === "string" && options.liveHealth.version !== "0.1.0-node-preview"
		? options.liveHealth.version
		: undefined;
	const livePiVersion = typeof options.liveHealth?.piVersion === "string" ? options.liveHealth.piVersion : undefined;
	const liveBuildTime = typeof options.liveHealth?.buildTime === "string" ? options.liveHealth.buildTime : undefined;
	const liveGitCommit = typeof options.liveHealth?.gitCommit === "string" ? options.liveHealth.gitCommit : undefined;

	return {
		currentVersion: manifest?.version ?? liveVersion ?? options.appVersion,
		piVersion: manifest?.piVersion ?? livePiVersion,
		buildTime: manifest?.buildTime ?? liveBuildTime,
		gitCommit: manifest?.gitCommit ?? liveGitCommit,
		isHotUpdated: resolved.source === "hot-update",
		runtimePath: resolved.runtimeDir,
		builtInVersion: builtInManifest?.version ?? options.appVersion,
		builtInPath: options.isPackaged ? options.builtInDir : options.workspaceDir,
	};
}

async function atomicSymlink(linkPath: string, targetPath: string): Promise<void> {
	await mkdir(dirname(linkPath), { recursive: true });
	const realParent = await realpath(dirname(linkPath));
	const realTarget = await realpath(targetPath);
	const tmpLink = `${linkPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	const relTarget = relative(realParent, realTarget);
	await rm(tmpLink, { force: true });
	await symlink(relTarget, tmpLink, "dir");
	await rename(tmpLink, linkPath);
}

async function safeRealpath(targetPath: string): Promise<string | undefined> {
	try {
		return await realpath(targetPath);
	} catch {
		return undefined;
	}
}

export async function switchActiveKernel(
	runtimeRoot: string,
	targetReleaseDir: string,
): Promise<{ releaseId: string; previousReleaseId?: string }> {
	await mkdir(runtimeRoot, { recursive: true });
	const resolvedTarget = await realpath(targetReleaseDir);
	const currentLink = join(runtimeRoot, "current");
	const previousLink = join(runtimeRoot, "previous");
	const oldCurrent = await safeRealpath(currentLink);
	let previousReleaseId: string | undefined;

	if (oldCurrent && oldCurrent !== resolvedTarget) {
		await atomicSymlink(previousLink, oldCurrent);
		previousReleaseId = basename(oldCurrent);
	}
	await atomicSymlink(currentLink, resolvedTarget);
	return { releaseId: basename(resolvedTarget), previousReleaseId };
}

export async function rollbackHotKernel(
	runtimeRoot: string,
	options: { toBuiltIn?: boolean; expectedPlatform?: string; expectedArch?: string } = {},
): Promise<RollbackKernelResult> {
	const currentLink = join(runtimeRoot, "current");
	const previousLink = join(runtimeRoot, "previous");

	if (options.toBuiltIn) {
		await rm(currentLink, { force: true });
		await rm(previousLink, { force: true });
		return { success: true, target: "builtin" };
	}

	const currentReal = await safeRealpath(currentLink);
	const previousReal = await safeRealpath(previousLink);
	if (previousReal && previousReal !== currentReal) {
		const validated = validateKernelDir(previousReal, {
			expectedPlatform: options.expectedPlatform,
			expectedArch: options.expectedArch,
		});
		if (validated.ok) {
			await atomicSymlink(currentLink, previousReal);
			await rm(previousLink, { force: true });
			return { success: true, target: "previous", releaseId: basename(previousReal) };
		}
	}

	await rm(currentLink, { force: true });
	await rm(previousLink, { force: true });
	return { success: true, target: "builtin" };
}

async function extractZipArchive(zipPath: string, destinationDir: string): Promise<void> {
	await mkdir(destinationDir, { recursive: true });
	if (process.platform === "darwin") {
		await execFileAsync("ditto", ["-x", "-k", zipPath, destinationDir], { maxBuffer: 10 * 1024 * 1024 });
		return;
	}
	if (process.platform === "win32") {
		await execFileAsync("tar", ["-xf", zipPath, "-C", destinationDir], { maxBuffer: 10 * 1024 * 1024 });
		return;
	}
	await execFileAsync("unzip", ["-q", "-o", zipPath, "-d", destinationDir], { maxBuffer: 10 * 1024 * 1024 });
}

async function findExtractedKernelRoot(stagingDir: string): Promise<string | undefined> {
	if (existsSync(join(stagingDir, "dist", "index.js"))) {
		return stagingDir;
	}
	const entries = await readdir(stagingDir, { withFileTypes: true });
	const subDirs = entries.filter((entry) => entry.isDirectory() && entry.name !== "__MACOSX" && !entry.name.startsWith("."));
	if (subDirs.length === 1) {
		const nested = join(stagingDir, subDirs[0].name);
		if (existsSync(join(nested, "dist", "index.js"))) {
			return nested;
		}
	}
	for (const entry of subDirs) {
		const nested = join(stagingDir, entry.name);
		if (existsSync(join(nested, "dist", "index.js"))) {
			return nested;
		}
	}
	return undefined;
}

async function ensureDepsForLightweightKernel(options: {
	kernelDir: string;
	runtimeRoot: string;
	builtInDir: string;
	manifest?: KernelManifest;
}): Promise<void> {
	const nodeModulesDir = join(options.kernelDir, "node_modules");
	const piCodingAgentCheck = join(nodeModulesDir, "@earendil-works", "pi-coding-agent", "package.json");
	if (existsSync(piCodingAgentCheck)) {
		return;
	}

	const depsHash = options.manifest?.depsHash;
	const depsRoot = join(options.runtimeRoot, "deps");
	let sourceThirdPartyDir: string | undefined;

	if (depsHash) {
		const cachedDir = join(depsRoot, depsHash);
		if (existsSync(join(cachedDir, ".ready")) && existsSync(join(cachedDir, "node_modules"))) {
			sourceThirdPartyDir = join(cachedDir, "node_modules");
		}
	}

	if (!sourceThirdPartyDir) {
		const builtInNodeModules = join(options.builtInDir, "node_modules");
		const builtInManifest = readKernelManifest(options.builtInDir);
		const depsHashCompatible = !depsHash || !builtInManifest?.depsHash || builtInManifest.depsHash === depsHash;
		if (existsSync(builtInNodeModules) && depsHashCompatible) {
			const cacheKey = depsHash ?? builtInManifest?.depsHash ?? "builtin";
			const cachedDir = join(depsRoot, cacheKey);
			const cachedNodeModules = join(cachedDir, "node_modules");
			if (!existsSync(join(cachedDir, ".ready"))) {
				const tempCache = `${cachedDir}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
				await mkdir(join(tempCache, "node_modules"), { recursive: true });
				try {
					for (const entry of await readdir(builtInNodeModules, { withFileTypes: true })) {
						if (entry.name === "@aether") continue;
						await cp(
							join(builtInNodeModules, entry.name),
							join(tempCache, "node_modules", entry.name),
							{ recursive: true, dereference: true },
						);
					}
					await writeFile(join(tempCache, ".ready"), `${cacheKey}\n`);
					await rm(cachedDir, { recursive: true, force: true });
					await mkdir(dirname(cachedDir), { recursive: true });
					await rename(tempCache, cachedDir);
				} catch (error) {
					await rm(tempCache, { recursive: true, force: true }).catch(() => undefined);
					throw error;
				}
			}
			sourceThirdPartyDir = cachedNodeModules;
		}
	}

	if (!sourceThirdPartyDir) {
		throw new Error("轻量内核包缺少第三方依赖且与当前客户端依赖哈希不匹配，请使用完整离线包 (.zip)");
	}

	await mkdir(nodeModulesDir, { recursive: true });
	const realNodeModulesDir = await realpath(nodeModulesDir);
	const realSourceThirdPartyDir = await realpath(sourceThirdPartyDir);
	for (const entry of await readdir(realSourceThirdPartyDir, { withFileTypes: true })) {
		if (entry.name === "@aether") continue;
		const linkPath = join(realNodeModulesDir, entry.name);
		if (existsSync(linkPath)) continue;
		const relTarget = relative(realNodeModulesDir, join(realSourceThirdPartyDir, entry.name));
		await symlink(relTarget, linkPath, entry.isDirectory() ? "dir" : "file");
	}

	// If the lightweight zip did not bundle @aether/superagent, fall back to built-in copy.
	const superagentTarget = join(nodeModulesDir, "@aether", "superagent");
	if (!existsSync(superagentTarget)) {
		const builtInSuperagent = join(options.builtInDir, "node_modules", "@aether", "superagent");
		if (existsSync(builtInSuperagent)) {
			await mkdir(dirname(superagentTarget), { recursive: true });
			await cp(builtInSuperagent, superagentTarget, { recursive: true, dereference: true });
		}
	}

	if (!existsSync(piCodingAgentCheck)) {
		throw new Error("内核依赖校验失败：未找到 @earendil-works/pi-coding-agent");
	}
}

function sanitizeReleaseSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "kernel";
}

export async function installKernelFromZip(options: {
	zipPath: string;
	dataDir: string;
	builtInDir: string;
	onProgress?: (progress: KernelUpdateProgress) => void;
	expectedPlatform?: string;
	expectedArch?: string;
}): Promise<InstallKernelResult> {
	const zipPath = resolve(options.zipPath);
	if (!existsSync(zipPath) || !lstatSync(zipPath).isFile()) {
		return { success: false, error: `找不到更新包文件: ${zipPath}` };
	}

	const runtimeRoot = kernelRuntimeRoot(options.dataDir);
	const releasesRoot = join(runtimeRoot, "releases");
	const stagingDir = join(runtimeRoot, `.staging-${process.pid}-${randomUUID().slice(0, 8)}`);

	try {
		options.onProgress?.({ stage: "extracting", percent: 20, message: "正在解压内核更新包..." });
		await mkdir(releasesRoot, { recursive: true });
		await extractZipArchive(zipPath, stagingDir);

		options.onProgress?.({ stage: "verifying", percent: 55, message: "正在校验内核文件与兼容性..." });
		const kernelRoot = await findExtractedKernelRoot(stagingDir);
		if (!kernelRoot) {
			throw new Error("更新包结构无效：未找到 dist/index.js");
		}

		const stagedDeps = join(kernelRoot, "runtime-deps");
		const nodeModulesDir = join(kernelRoot, "node_modules");
		if (existsSync(stagedDeps) && !existsSync(nodeModulesDir)) {
			await rename(stagedDeps, nodeModulesDir);
		}

		const validated = validateKernelDir(kernelRoot, {
			expectedPlatform: options.expectedPlatform,
			expectedArch: options.expectedArch,
		});
		if (!validated.ok) {
			throw new Error(validated.reason);
		}

		const nowIso = new Date().toISOString();
		const manifest: KernelManifest = {
			version: validated.manifest?.version ?? `local-${nowIso.slice(0, 10)}`,
			piVersion: validated.manifest?.piVersion,
			buildTime: validated.manifest?.buildTime ?? nowIso,
			installedAt: nowIso,
			gitCommit: validated.manifest?.gitCommit,
			depsHash: validated.manifest?.depsHash,
			protocolVersion: validated.manifest?.protocolVersion ?? KERNEL_PROTOCOL_VERSION,
			platform: validated.manifest?.platform ?? (options.expectedPlatform ?? process.platform),
			arch: validated.manifest?.arch ?? (options.expectedArch ?? process.arch),
		};

		const pkgPath = join(kernelRoot, "package.json");
		if (!existsSync(pkgPath)) {
			await writeFile(
				pkgPath,
				JSON.stringify({ name: "aether-node-daemon-runtime", version: manifest.version, type: "module" }, null, 2) + "\n",
			);
		}
		await writeFile(join(kernelRoot, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

		const releaseId = `${sanitizeReleaseSegment(manifest.version)}-${Date.now()}-${randomUUID().slice(0, 6)}`;
		const finalReleaseDir = join(releasesRoot, releaseId);
		await rename(kernelRoot, finalReleaseDir);

		// Resolve/link third-party deps AFTER moving into `releases/<releaseId>` so relative symlinks
		// to `../../deps/<hash>/node_modules` point to the final location.
		await ensureDepsForLightweightKernel({
			kernelDir: finalReleaseDir,
			runtimeRoot,
			builtInDir: options.builtInDir,
			manifest,
		});

		await switchActiveKernel(runtimeRoot, finalReleaseDir);
		await pruneOldKernelReleases(runtimeRoot, 3);

		return {
			success: true,
			version: manifest.version,
			releaseId,
			runtimeDir: finalReleaseDir,
			manifest,
		};
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

export async function pruneOldKernelReleases(runtimeRoot: string, keepCount = 3): Promise<void> {
	const releasesRoot = join(runtimeRoot, "releases");
	if (!existsSync(releasesRoot)) return;

	const pinned = new Set<string>();
	for (const linkName of ["current", "previous"]) {
		const target = await safeRealpath(join(runtimeRoot, linkName));
		if (target) pinned.add(target);
	}

	const entries = await readdir(releasesRoot, { withFileTypes: true });
	const candidates: Array<{ dir: string; mtimeMs: number }> = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const fullDir = join(releasesRoot, entry.name);
		const realDir = await safeRealpath(fullDir) ?? fullDir;
		const info = await stat(realDir).catch(() => undefined);
		candidates.push({ dir: realDir, mtimeMs: info?.mtimeMs ?? 0 });
	}

	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let keptUnpinned = 0;
	const survivingDirs: string[] = [];
	for (const candidate of candidates) {
		if (pinned.has(candidate.dir)) {
			survivingDirs.push(candidate.dir);
			continue;
		}
		if (keptUnpinned < keepCount) {
			keptUnpinned += 1;
			survivingDirs.push(candidate.dir);
			continue;
		}
		await rm(candidate.dir, { recursive: true, force: true }).catch(() => undefined);
	}

	// Prune orphaned deps caches no longer referenced by any surviving release.
	const depsRoot = join(runtimeRoot, "deps");
	if (!existsSync(depsRoot)) return;
	const referencedDeps = new Set<string>();
	for (const dir of survivingDirs) {
		const manifest = readKernelManifest(dir);
		if (manifest?.depsHash) referencedDeps.add(manifest.depsHash);
		const nodeModulesPath = join(dir, "node_modules");
		if (existsSync(nodeModulesPath)) {
			for (const entry of await readdir(nodeModulesPath).catch(() => [] as string[])) {
				const entryPath = join(nodeModulesPath, entry);
				try {
					const st = await lstat(entryPath);
					if (st.isSymbolicLink()) {
						const realTarget = await safeRealpath(entryPath);
						if (realTarget && realTarget.startsWith(depsRoot)) {
							const rel = relative(depsRoot, realTarget);
							const hashSeg = rel.split(/[\\/]/)[0];
							if (hashSeg) referencedDeps.add(hashSeg);
						}
					}
				} catch { /* ignore broken link */ }
			}
		}
	}

	for (const entry of await readdir(depsRoot, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory() || entry.name.includes(".staging-")) continue;
		if (!referencedDeps.has(entry.name)) {
			await rm(join(depsRoot, entry.name), { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

export async function writeActiveDaemonRecord(dataDir: string, record: ActiveDaemonRecord): Promise<void> {
	const runtimeRoot = kernelRuntimeRoot(dataDir);
	await mkdir(runtimeRoot, { recursive: true });
	const recordPath = join(runtimeRoot, "active-daemon.json");
	const tmpPath = `${recordPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	await writeFile(tmpPath, JSON.stringify(record, null, 2) + "\n", "utf8");
	await rename(tmpPath, recordPath);
}

export async function readActiveDaemonRecord(dataDir: string): Promise<ActiveDaemonRecord | undefined> {
	const recordPath = join(kernelRuntimeRoot(dataDir), "active-daemon.json");
	if (!existsSync(recordPath)) return undefined;
	try {
		return JSON.parse(await readFile(recordPath, "utf8")) as ActiveDaemonRecord;
	} catch {
		return undefined;
	}
}
