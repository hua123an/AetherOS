const { existsSync, readdirSync, renameSync, rmSync } = require("node:fs");
const { join } = require("node:path");

const KEPT_LOCALES = new Set(["en.lproj", "zh_CN.lproj", "zh_TW.lproj"]);

module.exports = async function installDaemonRuntimeDependencies(context) {
	if (context.electronPlatformName !== "darwin") return;
	const appName = `${context.packager.appInfo.productFilename}.app`;
	const resourcesDir = join(context.appOutDir, appName, "Contents", "Resources");
	const daemonResources = join(resourcesDir, "node-daemon");
	const stagedDependencies = join(daemonResources, "runtime-deps");
	if (!existsSync(stagedDependencies)) throw new Error(`Staged daemon dependencies missing: ${stagedDependencies}`);
	const nodeModules = join(daemonResources, "node_modules");
	rmSync(nodeModules, { recursive: true, force: true });
	renameSync(stagedDependencies, nodeModules);

	// Prune unused Chromium .lproj locale folders inside the app bundle.
	for (const entry of readdirSync(resourcesDir)) {
		if (entry.endsWith(".lproj") && !KEPT_LOCALES.has(entry)) {
			rmSync(join(resourcesDir, entry), { recursive: true, force: true });
		}
	}
};
