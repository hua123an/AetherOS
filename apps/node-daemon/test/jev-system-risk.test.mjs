import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("default Jev policy permits project changes and warns for destructive system targets", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-system-risk-"));
	const previousHome = process.env.HOME;
	process.env.HOME = isolated;
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const workspace = join(isolated, "project");
		await mkdir(workspace);
		await symlink("/etc", join(workspace, "system-link"));
		const cwd = await realpath(workspace);
		const { checkJevCommand, checkJevFilePath } = await import("../dist/jev-ops.js");
		const { hasOnlyProjectFileTargets, systemToolArgumentsRisk } = await import("../dist/jev-system-risk.js");
		assert.equal(hasOnlyProjectFileTargets({ path: "src/generated.ts" }, cwd), true);
		assert.equal(hasOnlyProjectFileTargets({ path: "system-link/hosts" }, cwd), false);
		assert.equal(hasOnlyProjectFileTargets({ path: "../outside" }, cwd), false);
		assert.equal(hasOnlyProjectFileTargets({ id: "remote-resource" }, cwd), false);
		assert.equal(systemToolArgumentsRisk({ path: "src/generated.ts" }, cwd, true), undefined);
		assert.ok(systemToolArgumentsRisk({ path: "/etc/hosts" }, cwd, true));
		for (const command of [
			"git reset --hard", "git clean -fd", "git push --force-with-lease", "git push origin main", "npm install", "npm run build", "brew install node", "sudo ls /System",
			"rm -rf dist node_modules src", `rm -rf '${join(cwd, "dist")}'`, "rm -rf system-link", "cp /etc/hosts ./hosts.fixture", "cat /etc/hosts", "echo ok > /dev/null",
			"dd if=/dev/zero of=./disk.img count=1", "dd if=./disk.img of=/dev/null", "diskutil list", "fdisk -l", "chmod -R 777 ./fixtures", "echo 'rm -rf /'",
			"cat <<'EOF' > example.txt\nrm -rf /\nEOF",
		]) assert.equal((await checkJevCommand(command, cwd)).action, "allow", command);
		for (const command of [
			"rm -rf /", "sudo rm -rf /System", 'rm -rf "$HOME"', "rm -f /etc/hosts", "rm -rf system-link/hosts", "diskutil eraseDisk APFS Destroy /dev/disk0",
			"mkfs.ext4 /dev/sda", "dd if=/dev/zero of=/dev/disk0", "chmod -R 777 /", "chown root /System", "echo broken > /etc/hosts", "tee /etc/hosts",
			"sudo bash -c 'rm -rf /'", "ROOT=/ ; rm -rf $ROOT", "cd /System && rm -rf ./Library", "echo \"<<'IGNORE'\"\nrm -rf /", "reboot",
		]) {
			const result = await checkJevCommand(command, cwd);
			assert.equal(result.action, "require_confirmation", command);
			assert.ok(result.risk_score > 0.6);
			assert.equal(result.allowRemember, false);
		}
		for (const path of [join(cwd, "src", "main.ts"), join(cwd, ".zshrc"), join(cwd, ".ssh", "id_rsa"), join(cwd, "etc", "hosts")]) assert.equal((await checkJevFilePath(path, cwd)).action, "allow", path);
		for (const path of ["/etc/hosts", "/System/Library/fixture", "/dev/disk0", join(isolated, ".zshrc"), join(isolated, ".ssh", "authorized_keys")]) {
			const result = await checkJevFilePath(path, cwd);
			assert.equal(result.action, "require_confirmation", path);
			assert.equal(result.allowRemember, false);
		}
	} finally {
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
