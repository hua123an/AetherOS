import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// `paths.ts` resolves its data directory at import time, so the sandbox has to exist first.
const root = mkdtempSync(join(tmpdir(), "aether-swarm-wt-"));
process.env.AETHER_DIR = join(root, "data");
const repo = join(root, "repo");
mkdirSync(repo, { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const commit = (...args) => git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", ...args);
git("init", "-q", "-b", "main");
commit("--allow-empty", "-m", "init");
writeFileSync(join(repo, "a.txt"), "base\n");
git("add", "a.txt");
commit("-m", "add a");

const { adoptSwarmWorktree, allocateSwarmWorktree, discardSwarmWorktree, listSwarmAdoptions, listSwarmWorktrees } = await import(
	"../dist/swarm-worktree.js"
);

const coordinator = "11111111-2222-3333-4444-555555555555";

describe("swarm worktree isolation", () => {
	it("gives each lane its own branch and counts its diff", async () => {
		const lane = await allocateSwarmWorktree({ coordinator, name: "web-audit", baseCwd: repo });
		expect(lane.shared).toBe(false);
		expect(lane.branch).toBe("swarm/11111111-web-audit");
		expect(lane.path.startsWith(join(root, "data"))).toBe(true);
		expect(existsSync(lane.path)).toBe(true);

		writeFileSync(join(lane.path, "a.txt"), "changed by lane A\n");
		writeFileSync(join(lane.path, "b.txt"), "new file\n");
		const info = (await listSwarmWorktrees(coordinator))["web-audit"];
		expect(info.dirty).toBe(2);
		expect(info.insertions).toBe(1);
		expect(info.deletions).toBe(1);
		expect(info.ahead).toBe(0);
	});

	it("reuses the same worktree when a member is respawned", async () => {
		const again = await allocateSwarmWorktree({ coordinator, name: "web-audit", baseCwd: repo });
		expect(again.branch).toBe("swarm/11111111-web-audit");
		expect(readFileSync(join(again.path, "b.txt"), "utf8")).toBe("new file\n");
	});

	it("adopts a lane by merging it into the checkout it branched from", async () => {
		const result = await adoptSwarmWorktree(coordinator, "web-audit");
		expect(result.ok).toBe(true);
		expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("changed by lane A\n");
		expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("new file\n");
	});

	it("keeps a receipt after the merge: lane, files, and the commit it landed on", async () => {
		const { adoptions } = await listSwarmAdoptions();
		expect(adoptions).toHaveLength(1);
		const [receipt] = adoptions;
		expect(receipt.lane).toBe("web-audit");
		expect(receipt.branch).toBe("swarm/11111111-web-audit");
		expect(receipt.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(receipt.commit).toBe(git("rev-parse", "HEAD").trim());
		expect(receipt.subject).toContain("web-audit");
		expect({ files: receipt.files, insertions: receipt.insertions, deletions: receipt.deletions })
			.toEqual({ files: 2, insertions: 2, deletions: 1 });
	});

	it("discards a lane without touching the base checkout", async () => {
		const lane = await allocateSwarmWorktree({ coordinator, name: "verify-rest", baseCwd: repo });
		writeFileSync(join(lane.path, "c.txt"), "junk\n");
		const result = await discardSwarmWorktree(coordinator, "verify-rest");
		expect(result.ok).toBe(true);
		expect(existsSync(join(repo, "c.txt"))).toBe(false);
		expect(existsSync(lane.path)).toBe(false);
		expect((await listSwarmWorktrees(coordinator))["verify-rest"]).toBeUndefined();
	});

	it("falls back to the shared checkout outside a Git repository", async () => {
		const plain = join(root, "plain");
		mkdirSync(plain, { recursive: true });
		const result = await allocateSwarmWorktree({ coordinator, name: "scratch", baseCwd: plain });
		expect(result.shared).toBe(true);
		expect(result.path).toBe(plain);
		expect(result.reason).toContain("Git");
	});
});
