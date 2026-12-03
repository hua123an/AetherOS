import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageKernelRuntime } from "./kernel-staging.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "..");
const rootDir = resolve(desktopDir, "../..");
const outputDir = join(desktopDir, ".node-daemon-runtime");

const result = await stageKernelRuntime({
	rootDir,
	desktopDir,
	outputDir,
	mode: "electron-stage",
});

console.log(
	`Staged Node daemon v${result.manifest.version} (${result.stagedPackageCount} runtime packages, depsHash=${result.depsHash}) at ${outputDir}`,
);
