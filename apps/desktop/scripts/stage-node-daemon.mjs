import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "..");
const rootDir = resolve(desktopDir, "../..");
const outputDir = join(desktopDir, ".node-daemon-runtime");
const copied = new Set();

/**
 * What the staged runtime does not need.
 *
 * Test suites and type declarations are the bulk of some packages' source
 * trees and none of it is loaded at runtime; copying them also makes the stage
 * step read files the sandbox refuses to hand over, which aborts the whole
 * packaging run. Skipping them keeps the payload smaller and the build
 * reproducible.
 */
const SKIPPED_DIRECTORIES = new Set(["test", "tests", "__tests__", "__mocks__", "coverage", ".git"]);
const SKIPPED_FILE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(\.d\.[cm]?ts$)|(\.map$)|(^tsconfig.*\.json$)/i;
/** Packages only needed in browsers (ignored by transformers.node.mjs at runtime). */
const SKIPPED_PACKAGES = new Set(["onnxruntime-web"]);
const TARGET_PLATFORM = process.env.AETHER_TARGET_PLATFORM || process.platform;
const TARGET_ARCH = process.env.AETHER_TARGET_ARCH || process.arch;

function runtimeOnly(source) {
	const name = basename(source);
	if (SKIPPED_DIRECTORIES.has(name)) return false;
	if (SKIPPED_FILE.test(name)) return false;
	const normalized = source.replaceAll("\\", "/");
	// Keep only the target OS/arch native binary for onnxruntime-node (saves ~175 MiB).
	const ortMatch = normalized.match(/\/onnxruntime-node\/bin\/napi-v\d+\/([^/]+)(?:\/([^/]+))?/);
	if (ortMatch) {
		const [, plat, arch] = ortMatch;
		if (plat && plat !== TARGET_PLATFORM) return false;
		if (arch && arch !== TARGET_ARCH) return false;
	}
	// Skip browser-only WASM & web bundles inside @huggingface/transformers/dist (saves ~27 MiB).
	if (normalized.includes("/@huggingface/transformers/dist/")) {
		if (/^ort-wasm-/.test(name)) return false;
		if (/^transformers(?:\.web)?(?:\.min)?\.js$/.test(name)) return false;
	}
	return true;
}

async function packageRoot(name, fromDirectory) {
	let directory = fromDirectory;
	while (directory !== dirname(directory)) {
		const candidate = join(directory, "node_modules", ...name.split("/"));
		try {
			const manifest = JSON.parse(await readFile(join(candidate, "package.json"), "utf8"));
			if (manifest.name === name) return { directory: candidate, manifest };
		} catch { /* try the next ancestor node_modules */ }
		directory = dirname(directory);
	}
	throw new Error(`Cannot locate installed package ${name} from ${fromDirectory}`);
}

async function stagePackage(name) {
	if (SKIPPED_PACKAGES.has(name) || copied.has(name)) return;
	copied.add(name);
	const { directory, manifest } = await packageRoot(name, desktopDir);
	const destination = join(outputDir, "runtime-deps", ...name.split("/"));
	await mkdir(dirname(destination), { recursive: true });
	await cp(directory, destination, { recursive: true, dereference: true, filter: runtimeOnly });
	for (const dependency of Object.keys(manifest.dependencies ?? {})) {
		if (SKIPPED_PACKAGES.has(dependency)) continue;
		const resolved = await packageRoot(dependency, directory);
		await stagePackageFrom(dependency, resolved);
	}
	for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
		if (SKIPPED_PACKAGES.has(dependency)) continue;
		try {
			const resolved = await packageRoot(dependency, directory);
			await stagePackageFrom(dependency, resolved);
		} catch { /* platform optional dependency is absent */ }
	}
}

async function stagePackageFrom(name, resolved) {
	if (SKIPPED_PACKAGES.has(name) || copied.has(name)) return;
	copied.add(name);
	const destination = join(outputDir, "runtime-deps", ...name.split("/"));
	await mkdir(dirname(destination), { recursive: true });
	await cp(resolved.directory, destination, { recursive: true, dereference: true, filter: runtimeOnly });
	for (const dependency of Object.keys(resolved.manifest.dependencies ?? {})) {
		if (SKIPPED_PACKAGES.has(dependency)) continue;
		const nested = await packageRoot(dependency, resolved.directory);
		await stagePackageFrom(dependency, nested);
	}
	for (const dependency of Object.keys(resolved.manifest.optionalDependencies ?? {})) {
		if (SKIPPED_PACKAGES.has(dependency)) continue;
		try {
			const nested = await packageRoot(dependency, resolved.directory);
			await stagePackageFrom(dependency, nested);
		} catch { /* platform optional dependency is absent */ }
	}
}

await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });
await cp(join(rootDir, "apps/node-daemon/dist"), join(outputDir, "dist"), { recursive: true });
// `fs.cp` does not create the destination's parent directory, so staging a
// file into a fresh output dir needs the parent made first — without this the
// copy fails with ENOENT/EIO and the whole packaging step stops here.
const workerAsset = join(outputDir, "worker-assets/bench/read_document.py");
await mkdir(dirname(workerAsset), { recursive: true });
await cp(join(rootDir, "workers/bench/read_document.py"), workerAsset);
await writeFile(join(outputDir, "package.json"), JSON.stringify({ name: "aether-node-daemon-runtime", type: "module" }, null, 2) + "\n");
for (const dependency of [
	"@aether/superagent",
	"@modelcontextprotocol/sdk",
	"@noble/hashes",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"typebox",
	"ws",
	"shell-quote",
	"playwright-core",
	"undici",
	"@huggingface/transformers",
]) await stagePackage(dependency);

console.log(`Staged Node daemon and ${copied.size} runtime packages at ${outputDir}`);
