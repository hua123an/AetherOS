import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

describe("MCP, Skills, Plugins, and Marketplace end-to-end backend", () => {
	test("MCP visual CRUD, secret redaction, live probe, skills override in Pi, package bridges, repos persistence, and SSRF guards", async () => {
		const isolated = await mkdtemp(join(tmpdir(), "aether-cap-market-"));
		const aetherDir = join(isolated, "data");
		const workspace = join(isolated, "workspace");
		const logPath = join(isolated, "mcp-calls.jsonl");
		await mkdir(workspace, { recursive: true });
		process.env.AETHER_DIR = aetherDir;

		const [mcpConfig, mcpTools, capOps] = await Promise.all([
			import("../dist/mcp-config.js"),
			import("../dist/agent/mcp-tools.js"),
			import("../dist/capability-ops.js"),
		]);

		try {
			// 1. MCP CRUD + Secret Redaction + Live Probe
			await mcpConfig.upsertMcpServer({
				name: "fixture-probe",
				transport: "stdio",
				command: process.execPath,
				args: [resolve("test/fixtures/mcp-server.mjs"), logPath],
				env: { FIXTURE_SECRET: "super-secret-value-999" },
				exposure: "deferred",
				enabled: true,
			});

			const listed = await mcpConfig.listMcpServerConfigs();
			expect(listed.servers.map((s) => s.name)).toContain("fixture-probe");

			const describedBefore = await mcpConfig.describeMcpServers("probe-scope");
			const summaryBefore = describedBefore.servers.find((s) => s.name === "fixture-probe");
			expect(summaryBefore).toBeDefined();
			expect(summaryBefore.transport).toBe("stdio");
			expect(summaryBefore.exposure).toBe("deferred");
			expect(summaryBefore.envKeys).toEqual(["FIXTURE_SECRET"]);
			expect(JSON.stringify(describedBefore)).not.toContain("super-secret-value-999");

			const probe = await mcpTools.testMcpServerConnection({
				name: "fixture-probe",
				cwd: workspace,
				scope: "probe-scope",
			});
			expect(probe.ok).toBe(true);
			expect(probe.status).toBe("connected");
			expect(probe.toolCount).toBeGreaterThanOrEqual(4);
			expect(probe.toolNames).toContain("fixture_echo");
			expect(probe.latencyMs).toBeGreaterThanOrEqual(0);

			const describedAfter = await mcpConfig.describeMcpServers("probe-scope");
			const summaryAfter = describedAfter.servers.find((s) => s.name === "fixture-probe");
			expect(summaryAfter.status).toBe("connected");
			expect(summaryAfter.toolCount).toBe(probe.toolCount);

			// Toggle disabled & verify probe respects disabled state
			await mcpConfig.setMcpServerEnabled("fixture-probe", false);
			const disabledProbe = await mcpTools.testMcpServerConnection({
				name: "fixture-probe",
				cwd: workspace,
				scope: "probe-scope",
			});
			expect(disabledProbe.ok).toBe(false);
			expect(disabledProbe.status).toBe("disabled");

			// Rename via upsert + delete
			await mcpConfig.upsertMcpServer(
				{
					name: "fixture-renamed",
					transport: "stdio",
					command: process.execPath,
					args: [resolve("test/fixtures/mcp-server.mjs"), logPath],
					enabled: true,
				},
				"fixture-probe",
			);
			expect((await mcpConfig.listMcpServerConfigs()).servers.map((s) => s.name)).toEqual(["fixture-renamed"]);
			await mcpConfig.deleteMcpServer("fixture-renamed");
			expect((await mcpConfig.listMcpServerConfigs()).servers).toEqual([]);

			// 2. Skills install, real SKILL.md read/confinement, disable/enable + real Pi DefaultResourceLoader filtering
			await capOps.installSkill({
				id: "enabled-demo",
				name: "Enabled Demo",
				description: "Active skill for Pi runtime",
				content: "---\nname: enabled-demo\ndescription: Active skill for Pi runtime\n---\n\n# Enabled Demo\n",
				cwd: workspace,
			});
			await capOps.installSkill({
				id: "disabled-demo",
				name: "Disabled Demo",
				description: "Skill that will be disabled",
				content: "---\nname: disabled-demo\ndescription: Skill that will be disabled\n---\n\n# Disabled Demo\n",
				cwd: workspace,
			});

			const readDetail = await capOps.readSkillContent({ id: "enabled-demo", cwd: workspace });
			expect(readDetail.id).toBe("enabled-demo");
			expect(readDetail.editable).toBe(true);
			expect(readDetail.removable).toBe(true);
			expect(readDetail.content).toContain("# Enabled Demo");

			// Path confinement check: arbitrary path outside skill roots must be rejected
			await assert.rejects(() => capOps.readSkillContent({ filePath: "/etc/passwd", cwd: workspace }));
			await assert.rejects(() => capOps.readSkillContent({ filePath: resolve("package.json"), cwd: workspace }));

			// Disable one skill and verify official Pi DefaultResourceLoader respects skillsOverride
			const capsWithDisabled = await capOps.setSkillEnabled("disabled-demo", false, undefined, workspace);
			const disabledEntry = capsWithDisabled.skills.find((s) => s.name === "disabled-demo");
			expect(disabledEntry?.enabled).toBe(false);

			const disabledSet = await capOps.getDisabledSkillNames();
			expect(disabledSet.has("disabled-demo")).toBe(true);

			const loader = new DefaultResourceLoader({
				cwd: workspace,
				agentDir: join(aetherDir, "agent"),
				noExtensions: true,
				noPromptTemplates: true,
				noThemes: true,
				skillsOverride: (current) => ({
					skills: current.skills.filter((skill) => !disabledSet.has(skill.name.toLowerCase())),
					diagnostics: current.diagnostics,
				}),
			});
			await loader.reload();
			const piLoadedSkillNames = loader.getSkills().skills.map((s) => s.name);
			expect(piLoadedSkillNames).toContain("enabled-demo");
			expect(piLoadedSkillNames).not.toContain("disabled-demo");

			// 3. Synthetic installed git package -> skills & extensions bridge + enable/disable
			const gitSource = "git:github.com/demo/demo-plugin";
			const gitHash = createHash("sha256").update(gitSource).digest("hex").slice(0, 10);
			const syntheticPkgDir = join(aetherDir, "agent", "packages", `demo-demo-plugin-${gitHash}`);
			await mkdir(join(syntheticPkgDir, "skills", "pkg-skill"), { recursive: true });
			await mkdir(join(syntheticPkgDir, "extensions"), { recursive: true });
			await writeFile(
				join(syntheticPkgDir, "package.json"),
				JSON.stringify({ name: "demo-plugin", version: "1.2.3", description: "Synthetic test plugin" }),
				"utf8",
			);
			await writeFile(
				join(syntheticPkgDir, "skills", "pkg-skill", "SKILL.md"),
				"---\nname: pkg-skill\ndescription: Skill contributed by a package\n---\n\n# Package Skill\n",
				"utf8",
			);
			await writeFile(join(syntheticPkgDir, "extensions", "hello-ext.js"), "export default function() {}\n", "utf8");

			const realPkgDir = await realpath(syntheticPkgDir);
			const settingsPath = join(aetherDir, "agent", "settings.json");
			await writeFile(
				settingsPath,
				JSON.stringify({
					packages: [gitSource],
					disabledSkills: ["disabled-demo"],
				}),
				"utf8",
			);

			const contrib = await capOps.discoverPackageContributions(syntheticPkgDir);
			expect(contrib.version).toBe("1.2.3");
			expect(contrib.skillCount).toBe(1);
			expect(contrib.extensionFiles.length).toBe(1);

			expect(await capOps.resolveInstalledPackageSkillDirs()).toContain(join(realPkgDir, "skills"));
			expect((await capOps.resolveInstalledPackageExtensionEntries()).map((e) => e.path)).toContain(
				join(realPkgDir, "extensions", "hello-ext.js"),
			);

			const capsWithPkg = await capOps.getConversationCapabilities(undefined, workspace);
			const pkgSkill = capsWithPkg.skills.find((s) => s.name === "pkg-skill");
			expect(pkgSkill).toBeDefined();
			expect(pkgSkill.sourceInfo.origin).toBe("package");
			expect(pkgSkill.removable).toBe(false);
			expect(capsWithPkg.extensions.some((ext) => ext.path === join(realPkgDir, "extensions", "hello-ext.js"))).toBe(true);

			// Disabling the package removes its skills & extensions from runtime bridges
			await capOps.setPackageEnabled(gitSource, false, undefined, workspace);
			expect(await capOps.resolveInstalledPackageSkillDirs()).toEqual([]);
			expect(await capOps.resolveInstalledPackageExtensionEntries()).toEqual([]);

			// Re-enable package & test individual extension disable
			await capOps.setPackageEnabled(gitSource, true, undefined, workspace);
			const extPath = join(realPkgDir, "extensions", "hello-ext.js");
			await capOps.setExtensionEnabled(extPath, false, undefined, workspace);
			const disabledExts = await capOps.getDisabledExtensionIds();
			expect(disabledExts.has(extPath)).toBe(true);

			// 4. Custom marketplace repositories persistence
			const savedRepos = await capOps.saveCustomMarketplaceRepos([
				{
					id: "custom-1",
					name: "Team Skills",
					fullName: "acme/team-skills",
					url: "https://github.com/acme/team-skills",
					description: "Internal engineering skills",
					type: "skills",
					typeName: "自定义 Skills 库",
					tags: ["Team"],
				},
			]);
			expect(savedRepos).toHaveLength(1);
			const reloadedRepos = await capOps.getCustomMarketplaceRepos();
			expect(reloadedRepos[0]?.fullName).toBe("acme/team-skills");

			// 5. Security guards: SSRF and package source validation
			expect(() => capOps.assertSafePublicHttpsUrl("https://github.com/obra/superpowers")).not.toThrow();
			expect(() => capOps.assertSafePublicHttpsUrl("http://github.com/obra/superpowers")).toThrow();
			expect(() => capOps.assertSafePublicHttpsUrl("https://localhost/secret")).toThrow();
			expect(() => capOps.assertSafePublicHttpsUrl("https://127.0.0.1/secret")).toThrow();
			expect(() => capOps.assertSafePublicHttpsUrl("https://192.168.1.10/secret")).toThrow();
			expect(() => capOps.assertSafePublicHttpsUrl("https://10.0.0.5/secret")).toThrow();
			await assert.rejects(() => capOps.installConversationPackage("npm:evil;rm -rf /"));
			await assert.rejects(() => capOps.installConversationPackage("file:///etc/passwd"));
		} finally {
			await rm(isolated, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});
