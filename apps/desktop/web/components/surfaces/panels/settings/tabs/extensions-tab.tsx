import { type FC, useEffect, useMemo, useState } from "react";
import {
	Blocks,
	BookOpen,
	Cable,
	CheckCircle2,
	Download,
	ExternalLink,
	FileText,
	FolderPlus,
	Github,
	Globe,
	Package,
	Pencil,
	Plus,
	RefreshCw,
	Save,
	Search,
	Store,
	Terminal,
	Trash2,
	X,
	Zap,
} from "../../../../icons";
import {
	MARKETPLACE_PACKAGES,
	MARKETPLACE_REGISTRIES,
	MARKETPLACE_REPOSITORIES,
	type MarketplaceKind,
	type MarketplacePackage,
	type MarketplaceRegistry,
	type MarketplaceRepo,
} from "../../../../../marketplace";
import { desktopApi } from "../../../../../api";
import { McpSettings } from "./mcp-settings";
import type {
	CapabilitySkill,
	ConversationCapabilities,
	ConversationSnapshot,
	DiscoveredRepoItem,
	FetchedMarketplaceRepo,
	McpServerFormConfig,
	SkillContentDetail,
} from "../../../../../types";

interface ExtensionsTabProps {
	conversation?: ConversationSnapshot;
	capabilities?: ConversationCapabilities;
	loading?: boolean;
	busy?: string;
	onCapabilitiesChange?: (next: ConversationCapabilities) => void;
	onUseSkill: (name: string) => void;
	onInstallPackage: (marketPackage: MarketplacePackage) => void;
	onRemovePackage?: (source: string) => void;
	onInstallSkill?: (skill: MarketplacePackage) => void;
	onRemoveSkill?: (id: string) => void;
}

type SubTabId = "skills" | "mcp" | "plugins" | "market" | "repos";
type SkillSourceFilter = "all" | "user" | "package" | "memory" | "workspace";

function normalizeManualPackageSource(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (/^(npm|git):/i.test(trimmed)) return trimmed;
	if (/^https?:\/\/github\.com\//i.test(trimmed)) {
		return `git:${trimmed.replace(/^https?:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "")}`;
	}
	if (/^github\.com\//i.test(trimmed)) {
		return `git:${trimmed.replace(/\.git$/i, "").replace(/\/+$/, "")}`;
	}
	return `npm:${trimmed}`;
}

function isGitHubRepoUrl(url: string): boolean {
	return /^https?:\/\/(www\.)?github\.com\/[^/\s]+\/[^/\s#?]+/i.test(url.trim());
}

function buildTemplateMcpConfig(
	pkg: MarketplacePackage,
	serverName: string,
	exposure: "direct" | "deferred",
	argValues: Record<string, string>,
	envValues: Record<string, string>,
	headerValues: Record<string, string>,
): McpServerFormConfig {
	const tpl = pkg.mcpTemplate!;
	const substitute = (input: string) =>
		input.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key: string) => (argValues[key] ?? "").trim());
	const env: Record<string, string> = {};
	for (const field of tpl.envFields ?? []) {
		const value = (envValues[field.key] ?? "").trim();
		if (value) env[field.key] = value;
	}
	const headers: Record<string, string> = {};
	for (const field of tpl.headerFields ?? []) {
		const value = (headerValues[field.key] ?? "").trim();
		if (value) headers[field.key] = value;
	}
	return {
		name: serverName.trim() || tpl.serverName,
		transport: tpl.transport,
		enabled: true,
		disabled: false,
		exposure,
		...(tpl.transport === "stdio"
			? {
					command: tpl.command ?? "npx",
					args: (tpl.args ?? []).map(substitute).filter((item) => item.length > 0),
					env,
				}
			: {
					url: substitute(tpl.url ?? ""),
					headers,
				}),
	};
}

export const ExtensionsTab: FC<ExtensionsTabProps> = ({
	conversation,
	capabilities,
	busy,
	onCapabilitiesChange,
	onUseSkill,
	onInstallPackage,
	onRemovePackage,
	onRemoveSkill,
}) => {
	const instanceId = conversation?.instance?.id;
	const workspaceCwd = conversation?.instance?.cwd;

	const [activeSubTab, setActiveSubTab] = useState<SubTabId>("skills");
	const [selectedRepoFilter, setSelectedRepoFilter] = useState<MarketplaceRepo | null>(null);
	const [localBusy, setLocalBusy] = useState<string | null>(null);
	const [localError, setLocalError] = useState<string | null>(null);
	const [statusNotice, setStatusNotice] = useState<string | null>(null);

	// ── Skill library state ───────────────────────────────────────────
	const [skillQuery, setSkillQuery] = useState("");
	const [skillSourceFilter, setSkillSourceFilter] = useState<SkillSourceFilter>("all");
	const [showImportSkillPanel, setShowImportSkillPanel] = useState(false);
	const [importSkillUrl, setImportSkillUrl] = useState("");
	const [showCreateSkillModal, setShowCreateSkillModal] = useState(false);
	const [newSkillId, setNewSkillId] = useState("");
	const [newSkillName, setNewSkillName] = useState("");
	const [newSkillDesc, setNewSkillDesc] = useState("");
	const [newSkillBody, setNewSkillBody] = useState("## 核心规则\n1. \n2. \n");

	// Skill preview / real SKILL.md viewer & editor modal
	const [previewMarketSkill, setPreviewMarketSkill] = useState<MarketplacePackage | null>(null);
	const [activeSkillDetail, setActiveSkillDetail] = useState<SkillContentDetail | null>(null);
	const [editingSkillContent, setEditingSkillContent] = useState<string | null>(null);

	// ── Plugins / Packages state ──────────────────────────────────────
	const [manualPackageInput, setManualPackageInput] = useState("");

	// ── Marketplace MCP 1-click install modal ─────────────────────────
	const [mcpModalPkg, setMcpModalPkg] = useState<MarketplacePackage | null>(null);
	const [mcpModalServerName, setMcpModalServerName] = useState("");
	const [mcpModalExposure, setMcpModalExposure] = useState<"direct" | "deferred">("deferred");
	const [mcpModalArgs, setMcpModalArgs] = useState<Record<string, string>>({});
	const [mcpModalEnv, setMcpModalEnv] = useState<Record<string, string>>({});
	const [mcpModalHeaders, setMcpModalHeaders] = useState<Record<string, string>>({});

	// ── Repositories state & daemon persistence ───────────────────────
	const [customRepos, setCustomRepos] = useState<MarketplaceRepo[]>([]);
	const [showAddRepoModal, setShowAddRepoModal] = useState(false);
	const [newRepoName, setNewRepoName] = useState("");
	const [newRepoUrl, setNewRepoUrl] = useState("");
	const [newRepoDesc, setNewRepoDesc] = useState("");
	const [newRepoType, setNewRepoType] = useState<"mcp" | "skills" | "plugins" | "all">("mcp");
	const [repoFilterType, setRepoFilterType] = useState<"all" | "mcp" | "skills" | "plugins">("all");
	const [repoQuery, setRepoQuery] = useState("");
	const [liveRepoCatalog, setLiveRepoCatalog] = useState<FetchedMarketplaceRepo | null>(null);
	const [fetchingRepoId, setFetchingRepoId] = useState<string | null>(null);

	// ── Market filter state ───────────────────────────────────────────
	const [marketRegistry, setMarketRegistry] = useState<MarketplaceRegistry>("all");
	const [marketKind, setMarketKind] = useState<MarketplaceKind>("all");
	const [marketQuery, setMarketQuery] = useState("");

	// Load custom repositories from daemon (migrating legacy localStorage once)
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const remote = await desktopApi.getMarketplaceRepos();
				if (cancelled) return;
				if (remote.length > 0) {
					setCustomRepos(remote);
					return;
				}
				const legacyRaw = localStorage.getItem("aether_custom_marketplace_repos");
				if (legacyRaw) {
					const parsed = JSON.parse(legacyRaw) as MarketplaceRepo[];
					if (Array.isArray(parsed) && parsed.length > 0) {
						const saved = await desktopApi.saveMarketplaceRepos(parsed);
						if (!cancelled) setCustomRepos(saved);
						localStorage.removeItem("aether_custom_marketplace_repos");
					}
				}
			} catch {
				// Fallback gracefully to localStorage if daemon unavailable in isolated test render
				try {
					const saved = localStorage.getItem("aether_custom_marketplace_repos");
					if (!cancelled && saved) setCustomRepos(JSON.parse(saved) as MarketplaceRepo[]);
				} catch {}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const safeCaps: ConversationCapabilities = {
		skills: capabilities?.skills ?? [],
		tools: capabilities?.tools ?? [],
		extensions: capabilities?.extensions ?? [],
		packages: capabilities?.packages ?? [],
		diagnostics: capabilities?.diagnostics ?? [],
		mcp: {
			configured: Boolean(capabilities?.mcp?.configured),
			loaded: Boolean(capabilities?.mcp?.loaded),
			packageSources: capabilities?.mcp?.packageSources ?? [],
			extensionPaths: capabilities?.mcp?.extensionPaths ?? [],
			commands: capabilities?.mcp?.commands ?? [],
			tools: capabilities?.mcp?.tools ?? [],
			servers: capabilities?.mcp?.servers ?? [],
			diagnostics: capabilities?.mcp?.diagnostics ?? [],
		},
	};

	const mutationDisabled = Boolean(busy) || Boolean(localBusy) || Boolean(conversation?.state?.isStreaming);

	function reportNotice(message: string) {
		setLocalError(null);
		setStatusNotice(message);
	}

	function reportError(caught: unknown) {
		setStatusNotice(null);
		setLocalError(caught instanceof Error ? caught.message : String(caught));
	}

	// ── Matching helpers ──────────────────────────────────────────────
	const findConfiguredMcpServerName = (pkg: MarketplacePackage): string | undefined => {
		const candidates = [
			pkg.mcpTemplate?.serverName,
			pkg.id.replace(/^mcp-/, ""),
		]
			.filter((value): value is string => Boolean(value))
			.map((value) => value.toLowerCase());
		const found = safeCaps.mcp.servers.find((server) => candidates.includes(server.name.toLowerCase()));
		return found?.name;
	};

	const isInstalled = (pkg: MarketplacePackage) => {
		if (pkg.kind === "mcp") {
			if (findConfiguredMcpServerName(pkg)) return true;
		}
		const isPackageSource = pkg.source.startsWith("npm:") || pkg.source.startsWith("git:");
		if (pkg.kind === "skills" && !isPackageSource) {
			const skillId = pkg.id.replace(/^skill-/, "").toLowerCase();
			const rawPkg = pkg.packageName.replace(/^skill:/, "").toLowerCase();
			return safeCaps.skills.some((entry) => {
				const n = entry.name.toLowerCase();
				return n === skillId || n === rawPkg || n === pkg.name.toLowerCase();
			});
		}
		const pkgSource = pkg.source.toLowerCase();
		const pkgName = pkg.packageName.toLowerCase();
		return safeCaps.packages.some((entry) => {
			const eSource = entry.source.toLowerCase();
			return eSource === pkgSource || eSource.includes(pkgName) || (entry.name && entry.name.toLowerCase() === pkgName);
		});
	};

	const isPackageBusy = (pkg: MarketplacePackage) => {
		const skillId = pkg.id.replace(/^skill-/, "");
		return (
			busy === `install-market-${pkg.id}` ||
			busy === `install-skill-${skillId}` ||
			localBusy === `install-market-${pkg.id}`
		);
	};

	// ── Skill actions ─────────────────────────────────────────────────
	const filteredSkills = useMemo(() => {
		const q = skillQuery.trim().toLowerCase();
		return safeCaps.skills.filter((skill) => {
			if (skillSourceFilter === "user" && skill.sourceInfo.source !== "aether-user") return false;
			if (skillSourceFilter === "package" && skill.sourceInfo.origin !== "package") return false;
			if (skillSourceFilter === "memory" && skill.sourceInfo.source !== "aether-memory") return false;
			if (skillSourceFilter === "workspace" && skill.sourceInfo.scope !== "project") return false;
			if (!q) return true;
			return (
				skill.name.toLowerCase().includes(q) ||
				(skill.title && skill.title.toLowerCase().includes(q)) ||
				skill.description.toLowerCase().includes(q) ||
				(skill.sourceLabel && skill.sourceLabel.toLowerCase().includes(q))
			);
		});
	}, [safeCaps.skills, skillQuery, skillSourceFilter]);

	const handleOpenRealSkill = async (skill: CapabilitySkill) => {
		setLocalBusy(`read-skill-${skill.name}`);
		setLocalError(null);
		try {
			const detail = await desktopApi.readSkillContent({
				id: skill.name,
				filePath: skill.filePath,
				instanceId,
			});
			setActiveSkillDetail(detail);
			setEditingSkillContent(null);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleSaveEditedSkill = async () => {
		if (!activeSkillDetail || editingSkillContent === null) return;
		setLocalBusy(`save-skill-${activeSkillDetail.id}`);
		setLocalError(null);
		try {
			const next = await desktopApi.installSkill({
				id: activeSkillDetail.id,
				name: activeSkillDetail.name,
				description: activeSkillDetail.description,
				content: editingSkillContent,
				instanceId,
			});
			onCapabilitiesChange?.(next);
			setActiveSkillDetail({ ...activeSkillDetail, content: editingSkillContent });
			setEditingSkillContent(null);
			reportNotice(`已保存技能「${activeSkillDetail.id}」的 SKILL.md`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleToggleSkillEnabled = async (skill: CapabilitySkill) => {
		const currentlyEnabled = skill.enabled !== false;
		setLocalBusy(`toggle-skill-${skill.name}`);
		setLocalError(null);
		try {
			const next = await desktopApi.setSkillEnabled(skill.name, !currentlyEnabled, instanceId);
			onCapabilitiesChange?.(next);
			reportNotice(`${!currentlyEnabled ? "已启用" : "已停用"}技能「${skill.name}」`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleCreateCustomSkill = async () => {
		const id = newSkillId.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[._-]+|[._-]+$/g, "");
		if (!id) {
			setLocalError("请填写合法的技能标识 ID（如 my-code-review）");
			return;
		}
		const title = newSkillName.trim() || id;
		const description = newSkillDesc.trim() || title;
		const content = `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${title}\n\n${newSkillBody.trim()}\n`;
		setLocalBusy("create-skill");
		setLocalError(null);
		try {
			const next = await desktopApi.installSkill({
				id,
				name: title,
				description,
				content,
				instanceId,
			});
			onCapabilitiesChange?.(next);
			setShowCreateSkillModal(false);
			setNewSkillId("");
			setNewSkillName("");
			setNewSkillDesc("");
			setNewSkillBody("## 核心规则\n1. \n2. \n");
			reportNotice(`已创建并启用技能「${id}」（可通过 /skill:${id} 唤醒）`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleImportSkillFromUrl = async (overrideSource?: string) => {
		const targetSource = (overrideSource ?? importSkillUrl).trim();
		if (!targetSource) return;
		setLocalBusy(`import-skill-${targetSource}`);
		setLocalError(null);
		try {
			const result = await desktopApi.importSkillFromUrl({
				source: targetSource,
				instanceId,
			});
			onCapabilitiesChange?.(result.capabilities);
			if (!overrideSource) {
				setImportSkillUrl("");
				setShowImportSkillPanel(false);
			}
			const names = result.imported.map((item) => item.id).join("、");
			reportNotice(`已成功导入 ${result.imported.length} 项技能：${names}`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	// ── Plugin / Extension actions ────────────────────────────────────
	const handleManualPackageInstall = async (sourceInput?: string) => {
		const normalized = normalizeManualPackageSource(sourceInput ?? manualPackageInput);
		if (!normalized) return;
		setLocalBusy(`install-pkg-${normalized}`);
		setLocalError(null);
		try {
			const next = await desktopApi.installConversationPackage(instanceId, normalized);
			onCapabilitiesChange?.(next);
			if (!sourceInput) setManualPackageInput("");
			reportNotice(`已安装扩展包 ${normalized}`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleTogglePackage = async (source: string, nextEnabled: boolean) => {
		setLocalBusy(`toggle-pkg-${source}`);
		setLocalError(null);
		try {
			const next = await desktopApi.setPackageEnabled(source, nextEnabled, instanceId);
			onCapabilitiesChange?.(next);
			reportNotice(`${nextEnabled ? "已启用" : "已停用"}扩展包 ${source}`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleToggleExtension = async (target: string, label: string, nextEnabled: boolean) => {
		setLocalBusy(`toggle-ext-${target}`);
		setLocalError(null);
		try {
			const next = await desktopApi.setExtensionEnabled(target, nextEnabled, instanceId);
			onCapabilitiesChange?.(next);
			reportNotice(`${nextEnabled ? "已启用" : "已停用"}扩展「${label}」`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	// ── MCP marketplace 1-click template modal ────────────────────────
	const openMcpInstallModal = (pkg: MarketplacePackage) => {
		const tpl = pkg.mcpTemplate!;
		setMcpModalPkg(pkg);
		setMcpModalServerName(tpl.serverName);
		setMcpModalExposure(tpl.exposure ?? "deferred");
		const initialArgs: Record<string, string> = {};
		for (const field of tpl.argFields ?? []) {
			if (field.defaultValue) {
				initialArgs[field.key] = field.defaultValue;
			} else if (workspaceCwd && /(DIR|REPO)/i.test(field.key)) {
				initialArgs[field.key] = workspaceCwd;
			} else {
				initialArgs[field.key] = "";
			}
		}
		const initialEnv: Record<string, string> = {};
		for (const field of tpl.envFields ?? []) {
			initialEnv[field.key] = field.defaultValue ?? "";
		}
		const initialHeaders: Record<string, string> = {};
		for (const field of tpl.headerFields ?? []) {
			initialHeaders[field.key] = field.defaultValue ?? "";
		}
		setMcpModalArgs(initialArgs);
		setMcpModalEnv(initialEnv);
		setMcpModalHeaders(initialHeaders);
		setLocalError(null);
	};

	const handleSubmitMcpTemplate = async (goToMcpTab: boolean) => {
		if (!mcpModalPkg?.mcpTemplate) return;
		const tpl = mcpModalPkg.mcpTemplate;
		for (const field of tpl.argFields ?? []) {
			if (field.required && !(mcpModalArgs[field.key] ?? "").trim()) {
				setLocalError(`请填写必填项：${field.label}`);
				return;
			}
		}
		for (const field of tpl.envFields ?? []) {
			if (field.required && !(mcpModalEnv[field.key] ?? "").trim()) {
				setLocalError(`请填写必填环境变量：${field.label}`);
				return;
			}
		}
		for (const field of tpl.headerFields ?? []) {
			if (field.required && !(mcpModalHeaders[field.key] ?? "").trim()) {
				setLocalError(`请填写必填请求头：${field.label}`);
				return;
			}
		}
		const config = buildTemplateMcpConfig(
			mcpModalPkg,
			mcpModalServerName,
			mcpModalExposure,
			mcpModalArgs,
			mcpModalEnv,
			mcpModalHeaders,
		);
		setLocalBusy(`install-market-${mcpModalPkg.id}`);
		setLocalError(null);
		try {
			const next = await desktopApi.upsertMcpServer(config, undefined, instanceId);
			onCapabilitiesChange?.(next);
			setMcpModalPkg(null);
			reportNotice(`已配置 MCP 服务「${config.name}」，可前往 MCP 服务页执行实时连通测试`);
			if (goToMcpTab) setActiveSubTab("mcp");
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleUninstallMarketplaceItem = async (pkg: MarketplacePackage) => {
		if (!confirm(`确定卸载 ${pkg.name}？`)) return;
		if (pkg.kind === "mcp") {
			const serverName = findConfiguredMcpServerName(pkg);
			if (serverName) {
				setLocalBusy(`remove-mcp-${serverName}`);
				setLocalError(null);
				try {
					const next = await desktopApi.deleteMcpServer(serverName, instanceId);
					onCapabilitiesChange?.(next);
					reportNotice(`已移除 MCP 服务「${serverName}」`);
				} catch (caught) {
					reportError(caught);
				} finally {
					setLocalBusy(null);
				}
				return;
			}
		}
		const isPackageSource = pkg.source.startsWith("npm:") || pkg.source.startsWith("git:");
		if (pkg.kind === "skills" && !isPackageSource) {
			const skillId = pkg.id.replace(/^skill-/, "");
			if (onRemoveSkill) {
				onRemoveSkill(skillId);
			} else if (onRemovePackage) {
				onRemovePackage(pkg.source);
			}
			return;
		}
		if (onRemovePackage) {
			onRemovePackage(pkg.source);
		} else {
			setLocalBusy(`remove-${pkg.source}`);
			try {
				const next = await desktopApi.removeConversationPackage(instanceId, pkg.source);
				onCapabilitiesChange?.(next);
			} catch (caught) {
				reportError(caught);
			} finally {
				setLocalBusy(null);
			}
		}
	};

	// ── Repository actions ────────────────────────────────────────────
	const allRepositories = useMemo(() => {
		return [...customRepos, ...MARKETPLACE_REPOSITORIES];
	}, [customRepos]);

	const filteredRepos = useMemo(() => {
		return allRepositories.filter((r) => {
			if (repoFilterType !== "all" && r.type !== "all" && r.type !== repoFilterType) {
				return false;
			}
			if (repoQuery.trim()) {
				const q = repoQuery.trim().toLowerCase();
				return (
					r.name.toLowerCase().includes(q) ||
					r.fullName.toLowerCase().includes(q) ||
					r.description.toLowerCase().includes(q) ||
					r.tags.some((t) => t.toLowerCase().includes(q))
				);
			}
			return true;
		});
	}, [allRepositories, repoFilterType, repoQuery]);

	const handleAddCustomRepo = async () => {
		if (!newRepoName.trim() || !newRepoUrl.trim()) return;
		const normalizedUrl = newRepoUrl.trim().startsWith("http")
			? newRepoUrl.trim()
			: `https://${newRepoUrl.trim()}`;
		const cleanFullName = normalizedUrl.replace(/^https?:\/\/github\.com\//i, "").replace(/\/$/, "");
		const newRepo: MarketplaceRepo = {
			id: `custom-${Date.now()}`,
			name: newRepoName.trim(),
			fullName: cleanFullName || newRepoName.trim(),
			url: normalizedUrl,
			description: newRepoDesc.trim() || "用户自定义添加的外部开源仓库源",
			type: newRepoType,
			typeName:
				newRepoType === "mcp"
					? "自定义 MCP 库"
					: newRepoType === "skills"
						? "自定义 Skills 库"
						: "自定义生态库",
			stars: "自定义源",
			featured: false,
			tags: ["自定义源", newRepoType.toUpperCase()],
			itemsCount: "自定义",
		};
		const updated = [newRepo, ...customRepos];
		setLocalBusy("save-repos");
		setLocalError(null);
		try {
			const saved = await desktopApi.saveMarketplaceRepos(updated);
			setCustomRepos(saved);
			setShowAddRepoModal(false);
			setNewRepoName("");
			setNewRepoUrl("");
			setNewRepoDesc("");
			reportNotice(`已保存自定义仓库源「${newRepo.name}」`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleRemoveCustomRepo = async (id: string) => {
		const updated = customRepos.filter((r) => r.id !== id);
		setLocalBusy("save-repos");
		setLocalError(null);
		try {
			const saved = await desktopApi.saveMarketplaceRepos(updated);
			setCustomRepos(saved);
		} catch (caught) {
			reportError(caught);
		} finally {
			setLocalBusy(null);
		}
	};

	const handleFetchLiveRepo = async (repo: MarketplaceRepo) => {
		setFetchingRepoId(repo.id);
		setLocalError(null);
		try {
			const catalog = await desktopApi.fetchMarketplaceRepo(repo.url);
			setLiveRepoCatalog(catalog);
			reportNotice(`已从 ${catalog.owner}/${catalog.repo} 在线拉取 ${catalog.items.length} 个可安装项`);
		} catch (caught) {
			reportError(caught);
		} finally {
			setFetchingRepoId(null);
		}
	};

	const handleInstallDiscoveredItem = async (item: DiscoveredRepoItem) => {
		if (item.kind === "skills") {
			await handleImportSkillFromUrl(item.importUrl ?? item.source);
			return;
		}
		await handleManualPackageInstall(item.source);
	};

	const handleExploreRepo = (repo: MarketplaceRepo) => {
		setSelectedRepoFilter(repo);
		setActiveSubTab("market");
		setMarketRegistry("all");
		setMarketKind("all");
		setMarketQuery("");
	};

	const recommendedSkills = useMemo(() => {
		return MARKETPLACE_PACKAGES.filter((p) => p.kind === "skills");
	}, []);

	const filteredPackages = useMemo(() => {
		return MARKETPLACE_PACKAGES.filter((p) => {
			if (selectedRepoFilter) {
				const repoFullName = selectedRepoFilter.fullName.toLowerCase();
				const repoShort = repoFullName.split("/")[1] || repoFullName;
				const matchRepo =
					(p.repoName && (p.repoName.toLowerCase() === repoFullName || p.repoName.toLowerCase().includes(repoShort))) ||
					(p.repoUrl && p.repoUrl.toLowerCase().includes(repoShort)) ||
					(p.publisher && p.publisher.toLowerCase().includes(repoShort));
				if (!matchRepo) return false;
			}
			if (marketRegistry !== "all") {
				if (p.registry && p.registry !== marketRegistry) return false;
			}
			if (marketKind && marketKind !== "all") {
				if (marketKind === "skills" && p.kind !== "skills") return false;
				if (marketKind === "mcp" && p.kind !== "mcp") return false;
				if (marketKind === "plugins" && p.kind !== "plugins" && p.kind !== "repositories") return false;
				if (marketKind === "repositories" && p.kind !== "repositories" && p.kind !== "plugins") return false;
			}
			if (marketQuery.trim()) {
				const q = marketQuery.trim().toLowerCase();
				return (
					p.name.toLowerCase().includes(q) ||
					p.description.toLowerCase().includes(q) ||
					p.packageName.toLowerCase().includes(q) ||
					(p.repoName && p.repoName.toLowerCase().includes(q)) ||
					p.tags.some((t) => t.toLowerCase().includes(q))
				);
			}
			return true;
		});
	}, [selectedRepoFilter, marketRegistry, marketKind, marketQuery]);

	const installedPluginsCount = safeCaps.packages.length + safeCaps.extensions.length;

	return (
		<div className="settings-scroll-wrapper">
			{/* ── Sub-tabs Segmented Control ── */}
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
				<div className="segmented-pill-group" style={{ padding: "4px", flexWrap: "wrap" }}>
					<button
						type="button"
						className={`segmented-pill-btn ${activeSubTab === "skills" ? "active" : ""}`}
						style={{ padding: "6px 14px", fontSize: "13px" }}
						onClick={() => setActiveSubTab("skills")}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
							<BookOpen size={15} /> 技能库 ({safeCaps.skills.length})
						</span>
					</button>

					<button
						type="button"
						className={`segmented-pill-btn ${activeSubTab === "mcp" ? "active" : ""}`}
						style={{ padding: "6px 14px", fontSize: "13px" }}
						onClick={() => setActiveSubTab("mcp")}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
							<Cable size={15} /> MCP 服务 ({safeCaps.mcp.servers.length})
						</span>
					</button>

					<button
						type="button"
						className={`segmented-pill-btn ${activeSubTab === "plugins" ? "active" : ""}`}
						style={{ padding: "6px 14px", fontSize: "13px" }}
						onClick={() => setActiveSubTab("plugins")}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
							<Blocks size={15} /> 已装插件 ({installedPluginsCount})
						</span>
					</button>

					<button
						type="button"
						className={`segmented-pill-btn ${activeSubTab === "market" ? "active" : ""}`}
						style={{ padding: "6px 14px", fontSize: "13px" }}
						onClick={() => setActiveSubTab("market")}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
							<Store size={15} /> 插件市场 ({MARKETPLACE_PACKAGES.length})
						</span>
					</button>

					<button
						type="button"
						className={`segmented-pill-btn ${activeSubTab === "repos" ? "active" : ""}`}
						style={{ padding: "6px 14px", fontSize: "13px" }}
						onClick={() => setActiveSubTab("repos")}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
							<Github size={15} /> 仓库源 ({allRepositories.length})
						</span>
					</button>
				</div>
			</div>

			{/* Shared status / error banner */}
			{statusNotice && (
				<div
					style={{
						padding: "10px 14px",
						borderRadius: "8px",
						background: "rgba(34, 197, 94, 0.08)",
						border: "1px solid rgba(34, 197, 94, 0.25)",
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: "8px",
						fontSize: "12px",
					}}
				>
					<span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
						<CheckCircle2 size={14} style={{ color: "#22c55e" }} />
						{statusNotice}
					</span>
					<button type="button" className="icon-button quiet" onClick={() => setStatusNotice(null)} title="关闭提示">
						<X size={13} />
					</button>
				</div>
			)}

			{localError && (
				<div
					role="alert"
					style={{
						padding: "10px 14px",
						borderRadius: "8px",
						background: "rgba(239, 68, 68, 0.08)",
						border: "1px solid rgba(239, 68, 68, 0.25)",
						color: "var(--danger)",
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: "8px",
						fontSize: "12px",
					}}
				>
					<span>{localError}</span>
					<button type="button" className="icon-button quiet" onClick={() => setLocalError(null)} title="关闭错误">
						<X size={13} />
					</button>
				</div>
			)}

			{/* ── Sub-tab: MCP Services ── */}
			{activeSubTab === "mcp" && (
				<McpSettings
					capabilities={safeCaps.mcp}
					instanceId={instanceId}
					disabled={mutationDisabled}
					onCapabilitiesChange={onCapabilitiesChange}
					onOpenMarketplace={() => {
						setActiveSubTab("market");
						setMarketKind("mcp");
					}}
				/>
			)}

			{/* ── Sub-tab: Installed Plugins & Extensions ── */}
			{activeSubTab === "plugins" && (
				<section className="settings-section-card">
					<div className="settings-section-card-header">
						<div className="settings-section-card-header-left">
							<div className="settings-section-card-icon">
								<Blocks size={18} />
							</div>
							<div className="settings-section-card-title">
								<h3>已装插件与 Pi 扩展</h3>
								<span>管理 npm / Git 扩展包与隔离宿主的 Pi 运行时扩展，包内 skills/ 与 extensions/ 会自动桥接到 Pi 运行时</span>
							</div>
						</div>

						<button
							type="button"
							className="button secondary"
							onClick={() => {
								setActiveSubTab("market");
								setMarketKind("plugins");
							}}
						>
							<Store size={14} /> 浏览插件市场
						</button>
					</div>

					<div className="settings-section-card-body" style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
						{/* Manual npm / Git install bar */}
						<div
							style={{
								padding: "14px",
								borderRadius: "10px",
								background: "var(--bg-muted)",
								border: "1px solid var(--border)",
								display: "flex",
								flexDirection: "column",
								gap: "8px",
							}}
						>
							<div style={{ fontSize: "12px", fontWeight: 600 }}>手动安装 npm 或 Git 扩展包</div>
							<div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
								<input
									type="text"
									className="input"
									style={{ flex: 1, minWidth: "260px", fontSize: "12px", padding: "7px 10px", fontFamily: "var(--font-mono)" }}
									placeholder="例如: npm:superpowers-zh 或 git:github.com/owner/repo 或 https://github.com/owner/repo"
									value={manualPackageInput}
									onChange={(e) => setManualPackageInput(e.target.value)}
									disabled={mutationDisabled}
								/>
								<button
									type="button"
									className="button primary"
									style={{ padding: "7px 14px", fontSize: "12px" }}
									disabled={mutationDisabled || !manualPackageInput.trim()}
									onClick={() => void handleManualPackageInstall()}
								>
									{localBusy?.startsWith("install-pkg-") ? <RefreshCw size={13} className="spin" /> : <Download size={13} />}
									<span>安装扩展包</span>
								</button>
							</div>
							<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
								支持 npm 包名（自动安装到 <code>~/.aether/agent/npm/</code>）或 GitHub 仓库（浅克隆到 <code>~/.aether/agent/packages/</code>）。
							</span>
						</div>

						{/* Installed npm / Git Packages */}
						<div>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<Package size={15} style={{ color: "var(--accent)" }} />
									<span style={{ fontSize: "13px", fontWeight: 600 }}>已安装扩展包 (npm / Git)</span>
									<span className="model-attr-tag">{safeCaps.packages.length}</span>
								</div>
							</div>

							{safeCaps.packages.length === 0 ? (
								<div className="product-empty" style={{ padding: "20px 16px" }}>
									<Package size={24} />
									<strong>暂未安装 npm / Git 扩展包</strong>
									<span>可在上方输入包名/GitHub 地址安装，或前往「扩展市场」一键安装</span>
								</div>
							) : (
								<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: "10px" }}>
									{safeCaps.packages.map((pkg) => {
										const enabled = pkg.enabled !== false;
										const removing = busy === `remove-${pkg.source}` || localBusy === `remove-${pkg.source}`;
										return (
											<div
												key={pkg.source}
												className="model-badge-card"
												style={{ padding: "14px", display: "flex", flexDirection: "column", gap: "8px", opacity: enabled ? 1 : 0.7 }}
											>
												<div className="model-badge-card-top">
													<div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
														<span className="model-badge-card-name">{pkg.name || pkg.source}</span>
														{pkg.kind && (
															<span className="model-attr-tag" style={{ fontSize: "10px", padding: "1px 6px" }}>
																{pkg.kind.toUpperCase()}
															</span>
														)}
														{pkg.version && (
															<span className="model-attr-tag" style={{ fontSize: "10px", padding: "1px 6px" }}>
																v{pkg.version}
															</span>
														)}
													</div>
													<span className={enabled ? "provider-badge active" : "model-attr-tag"} style={{ fontSize: "10px" }}>
														{enabled ? "已启用" : "已停用"}
													</span>
												</div>

												<div style={{ fontSize: "11px", fontFamily: "var(--font-mono)", color: "var(--text-tertiary)", wordBreak: "break-all" }}>
													{pkg.source}
												</div>

												{pkg.description && (
													<p style={{ fontSize: "12px", color: "var(--text-secondary)", margin: 0, lineHeight: 1.4 }}>
														{pkg.description}
													</p>
												)}

												<div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
													{(pkg.skillCount ?? 0) > 0 && (
														<span className="model-attr-tag" style={{ fontSize: "10px" }}>
															📚 {pkg.skillCount} 个技能
														</span>
													)}
													{(pkg.extensionCount ?? 0) > 0 && (
														<span className="model-attr-tag" style={{ fontSize: "10px" }}>
															⚡ {pkg.extensionCount} 个扩展
														</span>
													)}
													{(pkg.mcpBinNames?.length ?? 0) > 0 && (
														<span className="model-attr-tag" style={{ fontSize: "10px" }}>
															🔧 命令: {pkg.mcpBinNames!.join(", ")}
														</span>
													)}
												</div>

												<div
													className="model-badge-card-actions"
													style={{ justifyContent: "flex-end", borderTop: "1px solid var(--border-subtle)", paddingTop: "8px", marginTop: "auto", gap: "6px" }}
												>
													<button
														type="button"
														className="button secondary"
														style={{ padding: "3px 10px", fontSize: "11px" }}
														disabled={mutationDisabled}
														onClick={() => void handleTogglePackage(pkg.source, !enabled)}
													>
														{enabled ? "停用" : "启用"}
													</button>
													<button
														type="button"
														className="button secondary"
														style={{ padding: "3px 10px", fontSize: "11px", color: "var(--danger)" }}
														disabled={mutationDisabled || removing}
														onClick={() => {
															if (!confirm(`确定卸载扩展包「${pkg.source}」？`)) return;
															if (onRemovePackage) {
																onRemovePackage(pkg.source);
															} else {
																setLocalBusy(`remove-${pkg.source}`);
																void desktopApi
																	.removeConversationPackage(instanceId, pkg.source)
																	.then((next) => {
																		onCapabilitiesChange?.(next);
																		reportNotice(`已卸载 ${pkg.source}`);
																	})
																	.catch(reportError)
																	.finally(() => setLocalBusy(null));
															}
														}}
													>
														{removing ? <RefreshCw size={11} className="spin" /> : <Trash2 size={11} />}
														<span>卸载</span>
													</button>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{/* Isolated Pi Extensions */}
						<div>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<Terminal size={15} style={{ color: "var(--accent)" }} />
									<span style={{ fontSize: "13px", fontWeight: 600 }}>Pi 运行时扩展（隔离宿主）</span>
									<span className="model-attr-tag">{safeCaps.extensions.length}</span>
								</div>
								<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
									存放路径: <code>~/.aether/agent/extensions/</code> 或已装扩展包
								</span>
							</div>

							{safeCaps.extensions.length === 0 ? (
								<div className="product-empty" style={{ padding: "18px 16px" }}>
									<Terminal size={22} />
									<span>暂无本地或包内 Pi 运行时扩展（将 .ts / .js 扩展放入 ~/.aether/agent/extensions/ 即可自动发现）</span>
								</div>
							) : (
								<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
									{safeCaps.extensions.map((ext) => {
										const enabled = ext.enabled !== false;
										const label = ext.name || ext.id || ext.path.split("/").pop() || ext.path;
										const target = ext.id || ext.path;
										return (
											<div
												key={ext.path}
												className="model-badge-card"
												style={{ padding: "12px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", opacity: enabled ? 1 : 0.7 }}
											>
												<div style={{ flex: 1, minWidth: 0 }}>
													<div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
														<strong style={{ fontSize: "13px" }}>{label}</strong>
														<span className="model-attr-tag" style={{ fontSize: "10px", padding: "1px 6px" }}>
															{ext.sourceInfo.origin === "package" ? "包内置扩展" : "本地扩展"}
														</span>
														<span className={enabled ? "provider-badge active" : "model-attr-tag"} style={{ fontSize: "10px" }}>
															{enabled ? "已启用" : "已停用"}
														</span>
													</div>
													<div style={{ fontSize: "11px", fontFamily: "var(--font-mono)", color: "var(--text-tertiary)", marginTop: "3px", wordBreak: "break-all" }}>
														{ext.path}
													</div>
													{ext.commands.length > 0 && (
														<div style={{ display: "flex", flexWrap: "wrap", gap: "5px", marginTop: "6px" }}>
															{ext.commands.map((cmd) => (
																<code key={cmd} style={{ fontSize: "11px", padding: "1px 6px", borderRadius: "4px", background: "var(--bg-muted)", color: "var(--accent)" }}>
																	/{cmd}
																</code>
															))}
														</div>
													)}
												</div>
												<button
													type="button"
													className="button secondary"
													style={{ padding: "4px 10px", fontSize: "11px", flexShrink: 0 }}
													disabled={mutationDisabled}
													onClick={() => void handleToggleExtension(target, label, !enabled)}
												>
													{enabled ? "停用" : "启用"}
												</button>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{safeCaps.diagnostics.length > 0 && (
							<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
								<span style={{ fontSize: "12px", fontWeight: 600, color: "var(--danger)" }}>加载诊断</span>
								{safeCaps.diagnostics.map((diag, idx) => (
									<p key={`${diag.path ?? idx}-${diag.message}`} role="alert" style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>
										[{diag.resource}] {diag.message}
									</p>
								))}
							</div>
						)}
					</div>
				</section>
			)}

			{/* ── Sub-tab: Skills Library ── */}
			{activeSubTab === "skills" && (
				<section className="settings-section-card">
					<div className="settings-section-card-header">
						<div className="settings-section-card-header-left">
							<div className="settings-section-card-icon">
								<BookOpen size={18} />
							</div>
							<div className="settings-section-card-title">
								<h3>已安装技能</h3>
								<span>统一管理用户技能、插件包技能、自动沉淀技能与工作区技能（通过 /skill:&lt;名称&gt; 唤醒）</span>
							</div>
						</div>

						<div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
							<button
								type="button"
								className="button secondary"
								disabled={mutationDisabled}
								onClick={() => setShowImportSkillPanel((prev) => !prev)}
							>
								<Globe size={14} /> 从 GitHub / URL 导入
							</button>
							<button
								type="button"
								className="button secondary"
								disabled={mutationDisabled}
								onClick={() => setShowCreateSkillModal(true)}
							>
								<Plus size={14} /> 新建技能
							</button>
							<button
								type="button"
								className="button primary"
								onClick={() => {
									setActiveSubTab("market");
									setMarketKind("skills");
								}}
							>
								<Store size={14} /> 浏览技能市场
							</button>
						</div>
					</div>

					<div className="settings-section-card-body" style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
						{/* Remote Skill Import Panel */}
						{showImportSkillPanel && (
							<div
								style={{
									padding: "14px",
									borderRadius: "10px",
									background: "var(--bg-muted)",
									border: "1px solid var(--accent)",
									display: "flex",
									flexDirection: "column",
									gap: "8px",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
									<strong style={{ fontSize: "13px" }}>从 GitHub 仓库或 SKILL.md 链接导入技能</strong>
									<button type="button" className="icon-button quiet" onClick={() => setShowImportSkillPanel(false)}>
										<X size={14} />
									</button>
								</div>
								<div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
									<input
										type="url"
										className="input"
										style={{ flex: 1, minWidth: "260px", fontSize: "12px", padding: "7px 10px", fontFamily: "var(--font-mono)" }}
										placeholder="支持 GitHub 仓库 / 子目录 / SKILL.md 文件链接或 raw HTTPS URL"
										value={importSkillUrl}
										onChange={(e) => setImportSkillUrl(e.target.value)}
										disabled={mutationDisabled}
									/>
									<button
										type="button"
										className="button primary"
										style={{ padding: "7px 14px", fontSize: "12px" }}
										disabled={mutationDisabled || !importSkillUrl.trim()}
										onClick={() => void handleImportSkillFromUrl()}
									>
										{localBusy?.startsWith("import-skill-") ? <RefreshCw size={13} className="spin" /> : <Download size={13} />}
										<span>开始导入</span>
									</button>
								</div>
								<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
									示例：<code>https://github.com/obra/superpowers</code> 或 <code>https://github.com/anthropics/skills/blob/main/.../SKILL.md</code>
								</span>
							</div>
						)}

						{/* Search & Source Filter */}
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
							<div className="segmented-pill-group" style={{ padding: "3px", flexWrap: "wrap" }}>
								{(
									[
										["all", `全部 (${safeCaps.skills.length})`],
										["user", "用户技能"],
										["package", "插件包技能"],
										["memory", "自动沉淀"],
										["workspace", "工作区"],
									] as Array<[SkillSourceFilter, string]>
								).map(([key, label]) => (
									<button
										key={key}
										type="button"
										className={`segmented-pill-btn ${skillSourceFilter === key ? "active" : ""}`}
										style={{ padding: "4px 10px", fontSize: "12px" }}
										onClick={() => setSkillSourceFilter(key)}
									>
										{label}
									</button>
								))}
							</div>

							<div className="model-pool-search-input" style={{ minWidth: "220px" }}>
								<Search size={13} style={{ color: "var(--text-tertiary)" }} />
								<input
									type="text"
									placeholder="搜索已加载技能..."
									value={skillQuery}
									onChange={(e) => setSkillQuery(e.target.value)}
								/>
							</div>
						</div>

						{/* Installed Skills Grid */}
						<div>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<span style={{ fontSize: "13px", fontWeight: 600, color: "var(--text)" }}>已发现技能</span>
									<span className="model-attr-tag">{filteredSkills.length}</span>
								</div>
								<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
									自动扫描 <code>~/.aether/agent/skills</code>、插件包、<code>~/.pi/agent/skills</code> 与当前工作区
								</span>
							</div>

							{filteredSkills.length === 0 ? (
								<div className="product-empty" style={{ padding: "24px 16px" }}>
									<BookOpen size={28} />
									<strong>{safeCaps.skills.length === 0 ? "暂无已加载的技能" : "没有匹配的技能"}</strong>
									<span>可点击上方「新建技能」「从 GitHub 导入」，或在下方精选技能中一键启用</span>
								</div>
							) : (
								<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))", gap: "10px" }}>
									{filteredSkills.map((skill, index) => {
										const skillRemoving = busy === `remove-skill-${skill.name}`;
										const enabled = skill.enabled !== false;
										const removable = skill.removable !== false;
										return (
											<div
												key={skill.filePath ? `skill-${skill.filePath}` : `skill-${skill.name || "item"}-${index}`}
												className="model-badge-card"
												style={{ display: "flex", flexDirection: "column", opacity: enabled ? 1 : 0.68 }}
											>
												<div className="model-badge-card-top">
													<span className="model-badge-card-name">{skill.name}</span>
													<div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
														{!enabled && (
															<span className="model-attr-tag" style={{ fontSize: "10px", color: "var(--danger)" }}>
																已停用
															</span>
														)}
														<span className="model-attr-tag" style={{ fontSize: "10px" }}>
															{skill.sourceLabel ||
																(skill.sourceInfo.scope === "user"
																	? "全局用户技能"
																	: skill.sourceInfo.scope === "temporary"
																		? "临时技能"
																		: "工作区技能")}
														</span>
													</div>
												</div>

												<p style={{ fontSize: "12px", color: "var(--text-tertiary)", margin: "4px 0 8px 0", lineHeight: 1.4, flex: 1, minHeight: "34px", overflow: "hidden" }}>
													{skill.description}
												</p>

												<div className="model-badge-card-actions" style={{ justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--border-subtle)", paddingTop: "8px", marginTop: "auto", flexWrap: "wrap", gap: "6px" }}>
													<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
														<button
															type="button"
															className="button secondary"
															style={{ padding: "3px 8px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
															disabled={Boolean(localBusy)}
															onClick={() => void handleOpenRealSkill(skill)}
															title="从磁盘读取真实 SKILL.md 内容并支持编辑"
														>
															{skill.editable ? <Pencil size={11} /> : <FileText size={11} />}
															<span>{skill.editable ? "查看/编辑" : "查看定义"}</span>
														</button>

														<button
															type="button"
															className="button secondary"
															style={{ padding: "3px 8px", fontSize: "11px" }}
															disabled={mutationDisabled}
															onClick={() => void handleToggleSkillEnabled(skill)}
															title={enabled ? "停用后 Pi 运行时将不再加载此技能" : "重新启用此技能"}
														>
															{enabled ? "停用" : "启用"}
														</button>
													</div>

													<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
														<button
															type="button"
															className="button primary"
															style={{ padding: "3px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
															disabled={!enabled}
															onClick={() => onUseSkill(skill.name)}
														>
															<Zap size={11} />
															<span>调用</span>
														</button>

														{removable && (
															<button
																type="button"
																className="icon-button quiet danger"
																title={`卸载技能 ${skill.name}`}
																disabled={mutationDisabled || skillRemoving}
																onClick={() => {
																	if (confirm(`确定卸载技能「${skill.name}」？`)) {
																		if (onRemoveSkill) {
																			onRemoveSkill(skill.name);
																		} else if (onRemovePackage) {
																			onRemovePackage(`skill:${skill.name}`);
																		}
																	}
																}}
															>
																{skillRemoving ? <RefreshCw size={12} className="spin" /> : <Trash2 size={12} />}
															</button>
														)}
													</div>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{/* Recommended Skills Grid */}
						<div>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px", flexWrap: "wrap", gap: "8px" }}>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<span style={{ fontSize: "13px", fontWeight: 600, color: "var(--text)" }}>精选热门专业技能推荐</span>
									<span className="model-attr-tag" style={{ background: "rgba(56, 189, 248, 0.1)", color: "var(--accent)" }}>
										Superpowers / Anthropic / Cursorrules
									</span>
								</div>
								<button
									type="button"
									className="button secondary"
									style={{ padding: "3px 8px", fontSize: "11px" }}
									onClick={() => {
										setActiveSubTab("market");
										setMarketKind("skills");
									}}
								>
									查看全部技能 ({recommendedSkills.length}) →
								</button>
							</div>

							<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: "10px" }}>
								{recommendedSkills.slice(0, 8).map((pkg) => {
									const installed = isInstalled(pkg);
									const installing = isPackageBusy(pkg);
									const skillInvokeId = pkg.id.replace(/^skill-/, "");
									return (
										<div
											key={pkg.id}
											className="model-badge-card"
											style={{ display: "flex", flexDirection: "column", padding: "12px" }}
										>
											<div className="model-badge-card-top">
												<span className="model-badge-card-name" style={{ fontSize: "13px" }}>{pkg.name}</span>
												{installed ? (
													<span className="provider-badge active" style={{ fontSize: "10px" }}>已启用</span>
												) : (
													<span className="model-attr-tag" style={{ fontSize: "10px" }}>{pkg.publisher}</span>
												)}
											</div>

											<p style={{ fontSize: "12px", color: "var(--text-tertiary)", margin: "4px 0 8px 0", lineHeight: 1.4, flex: 1, minHeight: "34px", overflow: "hidden" }}>
												{pkg.description}
											</p>

											<div className="model-badge-card-actions" style={{ justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--border-subtle)", paddingTop: "8px", marginTop: "auto" }}>
												<button
													type="button"
													className="button secondary"
													style={{ padding: "3px 8px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
													onClick={() => setPreviewMarketSkill(pkg)}
												>
													<FileText size={11} />
													<span>预览规则</span>
												</button>

												{installed ? (
													<button
														type="button"
														className="button secondary"
														style={{ padding: "3px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
														onClick={() => onUseSkill(skillInvokeId)}
													>
														<Zap size={11} />
														<span>测试</span>
													</button>
												) : (
													<button
														type="button"
														className="button primary"
														style={{ padding: "3px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
														disabled={installing || mutationDisabled}
														onClick={() => onInstallPackage(pkg)}
													>
														{installing ? <RefreshCw size={11} className="spin" /> : <Download size={11} />}
														<span>一键启用</span>
													</button>
												)}
											</div>
										</div>
									);
								})}
							</div>
						</div>
					</div>
				</section>
			)}

			{/* ── Sub-tab: Marketplace ── */}
			{activeSubTab === "market" && (
				<section className="settings-section-card">
					<div className="settings-section-card-header">
						<div className="settings-section-card-header-left">
							<div className="settings-section-card-icon">
								<Store size={18} />
							</div>
							<div className="settings-section-card-title">
								<h3>扩展市场</h3>
								<span>一键配置 MCP 服务、启用专业技能或安装 npm / Git 扩展包</span>
							</div>
						</div>

						<div className="model-pool-search-input" style={{ minWidth: "200px" }}>
							<Search size={13} style={{ color: "var(--text-tertiary)" }} />
							<input
								type="text"
								placeholder="搜索 MCP、技能、插件..."
								value={marketQuery}
								onChange={(e) => setMarketQuery(e.target.value)}
							/>
						</div>
					</div>

					<div className="settings-section-card-body">
						{selectedRepoFilter && (
							<div
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									padding: "10px 14px",
									borderRadius: "8px",
									background: "rgba(56, 189, 248, 0.08)",
									border: "1px solid rgba(56, 189, 248, 0.25)",
									marginBottom: "12px",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
									<Github size={16} style={{ color: "var(--accent)" }} />
									<div style={{ fontSize: "13px" }}>
										<span>正在展示开源仓库 </span>
										<strong style={{ color: "var(--accent)" }}>{selectedRepoFilter.name}</strong>
										<span style={{ color: "var(--text-tertiary)", marginLeft: "6px" }}>({selectedRepoFilter.fullName})</span>
										<span style={{ marginLeft: "8px", color: "var(--text-secondary)" }}>
											收录项目 ({filteredPackages.length} 项)
										</span>
									</div>
								</div>

								<button
									type="button"
									className="button secondary"
									style={{ padding: "4px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
									onClick={() => setSelectedRepoFilter(null)}
								>
									<X size={12} />
									<span>清除仓库筛选</span>
								</button>
							</div>
						)}

						<div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "10px" }}>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
								<div className="segmented-pill-group" style={{ display: "flex", flexWrap: "wrap", gap: "4px", padding: "4px" }}>
									{MARKETPLACE_REGISTRIES.map((reg) => (
										<button
											key={reg.id}
											type="button"
											className={`segmented-pill-btn ${marketRegistry === reg.id ? "active" : ""}`}
											style={{ padding: "5px 12px", fontSize: "12px" }}
											onClick={() => setMarketRegistry(reg.id)}
											title={reg.description}
										>
											{reg.name}
										</button>
									))}
								</div>

								<div className="segmented-pill-group" style={{ padding: "3px" }}>
									{(
										[
											["all", "全部扩展"],
											["skills", "📚 技能"],
											["mcp", "🔌 MCP 服务"],
											["plugins", "⚙️ 插件与工作流"],
										] as Array<[MarketplaceKind, string]>
									).map(([kind, label]) => (
										<button
											key={kind}
											type="button"
											className={`segmented-pill-btn ${marketKind === kind ? "active" : ""}`}
											style={{ padding: "4px 10px", fontSize: "12px" }}
											onClick={() => setMarketKind(kind)}
										>
											{label}
										</button>
									))}
								</div>
							</div>
						</div>

						{filteredPackages.length === 0 ? (
							<div className="product-empty" style={{ padding: "30px 16px" }}>
								<Store size={28} />
								<strong>未检索到符合条件的扩展包</strong>
								<span>请尝试更换搜索词或清除分类/仓库筛选</span>
								{selectedRepoFilter && (
									<button
										type="button"
										className="button secondary"
										style={{ marginTop: "10px" }}
										onClick={() => setSelectedRepoFilter(null)}
									>
										清除仓库筛选
									</button>
								)}
							</div>
						) : (
							<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))", gap: "12px" }}>
								{filteredPackages.map((pkg) => {
									const installed = isInstalled(pkg);
									const installing = isPackageBusy(pkg);
									const removing =
										busy === `remove-${pkg.source}` ||
										busy === `remove-skill-${pkg.id.replace(/^skill-/, "")}` ||
										localBusy === `remove-mcp-${pkg.mcpTemplate?.serverName ?? ""}`;
									const regInfo = MARKETPLACE_REGISTRIES.find((r) => r.id === pkg.registry);
									const hasMcpTemplate = pkg.kind === "mcp" && Boolean(pkg.mcpTemplate);
									const skillInvokeId = pkg.id.replace(/^skill-/, "");
									return (
										<div key={pkg.id} className="model-badge-card" style={{ padding: "14px", display: "flex", flexDirection: "column" }}>
											<div className="model-badge-card-top">
												<div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
													<span className="model-badge-card-name">{pkg.name}</span>
													{regInfo && (
														<span className="model-attr-tag" style={{ fontSize: "10px", padding: "1px 6px" }}>
															{regInfo.badge}
														</span>
													)}
												</div>
												{installed && (
													<span className="provider-badge active">
														{pkg.kind === "mcp" ? "已配置" : "已安装"}
													</span>
												)}
											</div>

											<p style={{ fontSize: "12px", color: "var(--text-secondary)", margin: "6px 0", lineHeight: 1.4, flex: 1, minHeight: "36px" }}>
												{pkg.description}
											</p>

											<div style={{ display: "flex", flexWrap: "wrap", gap: "4px", margin: "6px 0" }}>
												{pkg.tags.map((tag) => (
													<span
														key={tag}
														style={{
															fontSize: "10px",
															padding: "2px 6px",
															borderRadius: "4px",
															background: "var(--bg-muted)",
															color: "var(--text-tertiary)",
															border: "1px solid var(--border)",
														}}
													>
														{tag}
													</span>
												))}
											</div>

											{pkg.repoName && (
												<div
													style={{
														display: "flex",
														alignItems: "center",
														justifyContent: "space-between",
														margin: "4px 0 8px 0",
														padding: "4px 8px",
														borderRadius: "6px",
														background: "var(--bg-muted)",
														border: "1px solid var(--border)",
														fontSize: "11px",
													}}
												>
													<span style={{ color: "var(--text-tertiary)", display: "inline-flex", alignItems: "center", gap: "4px" }}>
														<Github size={12} />
														<span>开源仓库</span>
													</span>
													<button
														type="button"
														onClick={() => pkg.repoUrl && void desktopApi.openExternal(pkg.repoUrl)}
														style={{
															background: "none",
															border: "none",
															color: "var(--accent)",
															cursor: "pointer",
															display: "inline-flex",
															alignItems: "center",
															gap: "3px",
															padding: 0,
															fontSize: "11px",
															fontWeight: 500,
														}}
														title={`在浏览器中打开开源仓库: ${pkg.repoUrl}`}
													>
														<span>{pkg.repoName}</span>
														<ExternalLink size={10} />
													</button>
												</div>
											)}

											<div className="model-badge-card-actions" style={{ marginTop: "8px", justifyContent: "space-between", alignItems: "center" }}>
												<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
													{pkg.kind === "skills" && pkg.skillContent && (
														<button
															type="button"
															className="button secondary"
															style={{ padding: "3px 8px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "3px" }}
															onClick={() => setPreviewMarketSkill(pkg)}
															title="预览技能规则与 SKILL.md 定义"
														>
															<FileText size={11} />
															<span>预览</span>
														</button>
													)}
													<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
														{pkg.version === "latest" ? "latest" : `v${pkg.version}`} · {pkg.publisher}
													</span>
												</div>

												{installed ? (
													<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
														{pkg.kind === "mcp" && (
															<button
																type="button"
																className="button secondary"
																style={{ padding: "3px 8px", fontSize: "11px" }}
																onClick={() => setActiveSubTab("mcp")}
															>
																管理
															</button>
														)}
														{pkg.kind === "skills" && pkg.skillContent && (
															<button
																type="button"
																className="button secondary"
																style={{ padding: "3px 8px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "3px" }}
																onClick={() => onUseSkill(skillInvokeId)}
																title="在当前对话中调用此技能"
															>
																<Zap size={11} />
																<span>测试</span>
															</button>
														)}
														<button
															type="button"
															className="button secondary"
															style={{ padding: "3px 8px", fontSize: "11px", color: "var(--danger)" }}
															disabled={removing || mutationDisabled}
															onClick={() => void handleUninstallMarketplaceItem(pkg)}
															title="从当前环境中卸载"
														>
															{removing ? <RefreshCw size={11} className="spin" /> : <Trash2 size={11} />}
															<span>{pkg.kind === "mcp" ? "移除" : "卸载"}</span>
														</button>
													</div>
												) : (
													<button
														type="button"
														className="button primary"
														style={{ padding: "4px 10px", fontSize: "11px" }}
														disabled={installing || mutationDisabled}
														onClick={() => {
															if (hasMcpTemplate) {
																openMcpInstallModal(pkg);
															} else {
																onInstallPackage(pkg);
															}
														}}
													>
														{installing ? <RefreshCw size={12} className="spin" /> : hasMcpTemplate ? <Cable size={12} /> : <Download size={12} />}
														<span>
															{hasMcpTemplate ? "一键配置" : pkg.kind === "skills" ? "一键启用" : "一键安装"}
														</span>
													</button>
												)}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				</section>
			)}

			{/* ── Sub-tab: Open Source Repositories ── */}
			{activeSubTab === "repos" && (
				<section className="settings-section-card">
					<div className="settings-section-card-header">
						<div className="settings-section-card-header-left">
							<div className="settings-section-card-icon">
								<Github size={18} />
							</div>
							<div className="settings-section-card-title">
								<h3>扩展仓库源</h3>
								<span>持久化保存自定义源，支持直接在线拉取 GitHub 仓库内的真实 SKILL.md 技能与扩展包并一键导入</span>
							</div>
						</div>

						<div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
							<div className="model-pool-search-input" style={{ minWidth: "200px" }}>
								<Search size={13} style={{ color: "var(--text-tertiary)" }} />
								<input
									type="text"
									placeholder="搜索仓库名称、技术栈..."
									value={repoQuery}
									onChange={(e) => setRepoQuery(e.target.value)}
								/>
							</div>
							<button
								type="button"
								className="button secondary"
								style={{ padding: "6px 12px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "6px" }}
								onClick={() => setShowAddRepoModal((prev) => !prev)}
							>
								<Plus size={13} />
								<span>添加仓库源</span>
							</button>
						</div>
					</div>

					<div className="settings-section-card-body">
						{/* Live GitHub Repo Catalog Panel */}
						{liveRepoCatalog && (
							<div
								style={{
									padding: "16px",
									marginBottom: "16px",
									borderRadius: "10px",
									background: "var(--bg-muted)",
									border: "1px solid var(--accent)",
									display: "flex",
									flexDirection: "column",
									gap: "12px",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
									<div>
										<div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
											<Github size={16} style={{ color: "var(--accent)" }} />
											<strong style={{ fontSize: "14px" }}>
												在线发现：{liveRepoCatalog.owner}/{liveRepoCatalog.repo}
											</strong>
											<span className="model-attr-tag" style={{ fontSize: "10px" }}>
												branch: {liveRepoCatalog.defaultBranch}
											</span>
											<span className="model-attr-tag" style={{ fontSize: "10px" }}>
												★ {liveRepoCatalog.stars}
											</span>
											<span className="provider-badge active" style={{ fontSize: "10px" }}>
												{liveRepoCatalog.items.length} 个可安装项
											</span>
										</div>
										{liveRepoCatalog.description && (
											<p style={{ margin: "4px 0 0 0", fontSize: "12px", color: "var(--text-secondary)" }}>
												{liveRepoCatalog.description}
											</p>
										)}
									</div>
									<button type="button" className="icon-button quiet" onClick={() => setLiveRepoCatalog(null)} title="关闭在线目录">
										<X size={16} />
									</button>
								</div>

								{liveRepoCatalog.items.length === 0 ? (
									<p style={{ margin: 0, fontSize: "12px", color: "var(--text-tertiary)" }}>
										该仓库根目录下未发现标准 SKILL.md 或可安装的 package.json 插件（可能是聚合清单类仓库，可直接访问 GitHub 浏览链接）。
									</p>
								) : (
									<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: "10px", maxHeight: "340px", overflowY: "auto" }}>
										{liveRepoCatalog.items.map((item) => {
											const itemBusy =
												localBusy === `import-skill-${item.importUrl ?? item.source}` ||
												localBusy === `install-pkg-${item.source}`;
											return (
												<div
													key={item.id}
													className="model-badge-card"
													style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: "6px" }}
												>
													<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
														<strong style={{ fontSize: "12px" }}>{item.name}</strong>
														<span className="model-attr-tag" style={{ fontSize: "10px" }}>
															{item.kind === "skills" ? "SKILL.md" : item.kind.toUpperCase()}
														</span>
													</div>
													<div style={{ fontSize: "11px", fontFamily: "var(--font-mono)", color: "var(--text-tertiary)", wordBreak: "break-all" }}>
														{item.path}
													</div>
													<p style={{ margin: 0, fontSize: "11px", color: "var(--text-secondary)", flex: 1 }}>
														{item.description}
													</p>
													<div style={{ display: "flex", justifyContent: "flex-end", marginTop: "4px" }}>
														<button
															type="button"
															className="button primary"
															style={{ padding: "3px 10px", fontSize: "11px" }}
															disabled={mutationDisabled || itemBusy}
															onClick={() => void handleInstallDiscoveredItem(item)}
														>
															{itemBusy ? <RefreshCw size={11} className="spin" /> : <Download size={11} />}
															<span>{item.kind === "skills" ? "一键导入技能" : "一键安装扩展"}</span>
														</button>
													</div>
												</div>
											);
										})}
									</div>
								)}
							</div>
						)}

						{/* Add Custom Repo Form */}
						{showAddRepoModal && (
							<div
								style={{
									padding: "16px",
									marginBottom: "14px",
									borderRadius: "10px",
									background: "var(--bg-muted)",
									border: "1px solid var(--accent)",
									display: "flex",
									flexDirection: "column",
									gap: "10px",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
									<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
										<FolderPlus size={16} style={{ color: "var(--accent)" }} />
										<strong style={{ fontSize: "13px" }}>添加自定义外部开源仓库源</strong>
									</div>
									<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>持久化保存到 ~/.aether/agent/marketplace_repos.json</span>
								</div>

								<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
									<div>
										<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: "4px" }}>
											仓库名称 *
										</label>
										<input
											type="text"
											className="input"
											style={{ width: "100%", fontSize: "12px", padding: "6px 10px" }}
											placeholder="例如: 团队自建 Skills 技能库"
											value={newRepoName}
											onChange={(e) => setNewRepoName(e.target.value)}
										/>
									</div>
									<div>
										<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: "4px" }}>
											GitHub 仓库 URL *
										</label>
										<input
											type="text"
											className="input"
											style={{ width: "100%", fontSize: "12px", padding: "6px 10px" }}
											placeholder="例如: https://github.com/my-org/my-skills"
											value={newRepoUrl}
											onChange={(e) => setNewRepoUrl(e.target.value)}
										/>
									</div>
								</div>

								<div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: "10px" }}>
									<div>
										<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: "4px" }}>
											仓库简介说明
										</label>
										<input
											type="text"
											className="input"
											style={{ width: "100%", fontSize: "12px", padding: "6px 10px" }}
											placeholder="例如: 包含内部数据库、研发规约与 MCP 工具"
											value={newRepoDesc}
											onChange={(e) => setNewRepoDesc(e.target.value)}
										/>
									</div>
									<div>
										<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: "4px" }}>
											仓库类型
										</label>
										<select
											className="input"
											style={{ width: "100%", fontSize: "12px", padding: "6px 10px", background: "var(--bg)" }}
											value={newRepoType}
											onChange={(e) => setNewRepoType(e.target.value as MarketplaceRepo["type"])}
										>
											<option value="mcp">🔌 MCP 服务源</option>
											<option value="skills">📚 技能规范库</option>
											<option value="plugins">⚙️ 插件与工具库</option>
											<option value="all">🌟 综合资源仓</option>
										</select>
									</div>
								</div>

								<div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" }}>
									<button
										type="button"
										className="button secondary"
										style={{ padding: "4px 12px", fontSize: "12px" }}
										onClick={() => setShowAddRepoModal(false)}
									>
										取消
									</button>
									<button
										type="button"
										className="button primary"
										style={{ padding: "4px 14px", fontSize: "12px" }}
										disabled={mutationDisabled || !newRepoName.trim() || !newRepoUrl.trim()}
										onClick={() => void handleAddCustomRepo()}
									>
										保存并加入列表
									</button>
								</div>
							</div>
						)}

						{/* Repository Type Filters */}
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px", flexWrap: "wrap", gap: "8px" }}>
							<div className="segmented-pill-group" style={{ padding: "4px" }}>
								{(
									[
										["all", `全部仓库 (${allRepositories.length})`],
										["mcp", "🔌 MCP 仓库"],
										["skills", "📚 技能仓库"],
										["plugins", "⚙️ 官方与工具"],
									] as Array<["all" | "mcp" | "skills" | "plugins", string]>
								).map(([typeKey, label]) => (
									<button
										key={typeKey}
										type="button"
										className={`segmented-pill-btn ${repoFilterType === typeKey ? "active" : ""}`}
										style={{ padding: "5px 12px", fontSize: "12px" }}
										onClick={() => setRepoFilterType(typeKey)}
									>
										{label}
									</button>
								))}
							</div>
							<span style={{ fontSize: "12px", color: "var(--text-tertiary)" }}>
								共匹配到 {filteredRepos.length} 个开源仓库源
							</span>
						</div>

						{/* Repositories Grid */}
						<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: "12px" }}>
							{filteredRepos.map((repo) => {
								const isCustom = repo.id.startsWith("custom-");
								const canLiveFetch = isGitHubRepoUrl(repo.url);
								const isFetching = fetchingRepoId === repo.id;
								return (
									<div
										key={repo.id}
										className="model-badge-card"
										style={{
											padding: "16px",
											display: "flex",
											flexDirection: "column",
											justifyContent: "space-between",
											border: repo.featured ? "1px solid rgba(56, 189, 248, 0.3)" : "1px solid var(--border)",
										}}
									>
										<div>
											<div className="model-badge-card-top" style={{ marginBottom: "6px" }}>
												<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
													<Github size={17} style={{ color: "var(--accent)" }} />
													<span className="model-badge-card-name" style={{ fontSize: "14px" }}>
														{repo.name}
													</span>
												</div>
												<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
													{repo.stars && (
														<span
															className="provider-badge"
															style={{
																background: "rgba(234, 179, 8, 0.15)",
																color: "#eab308",
																borderColor: "rgba(234, 179, 8, 0.3)",
																fontSize: "10px",
																padding: "1px 6px",
															}}
														>
															{repo.stars}
														</span>
													)}
													<span className="model-attr-tag" style={{ fontSize: "10px", padding: "1px 6px" }}>
														{repo.typeName}
													</span>
												</div>
											</div>

											<div
												style={{
													fontFamily: "var(--font-mono, monospace)",
													fontSize: "11px",
													color: "var(--accent)",
													marginBottom: "8px",
												}}
											>
												{repo.fullName}
											</div>

											<p style={{ fontSize: "12px", color: "var(--text-secondary)", margin: "0 0 10px 0", lineHeight: 1.45 }}>
												{repo.description}
											</p>

											<div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginBottom: "12px" }}>
												{repo.tags.map((tag) => (
													<span
														key={tag}
														style={{
															fontSize: "10px",
															padding: "2px 6px",
															borderRadius: "4px",
															background: "var(--bg-muted)",
															color: "var(--text-tertiary)",
															border: "1px solid var(--border)",
														}}
													>
														{tag}
													</span>
												))}
											</div>
										</div>

										<div
											className="model-badge-card-actions"
											style={{
												marginTop: "8px",
												paddingTop: "10px",
												borderTop: "1px solid var(--border-subtle)",
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												flexWrap: "wrap",
												gap: "6px",
											}}
										>
											<button
												type="button"
												className="button secondary"
												style={{ padding: "5px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
												onClick={() => void desktopApi.openExternal(repo.url)}
												title={`在浏览器中打开 ${repo.url}`}
											>
												<ExternalLink size={12} />
												<span>打开</span>
											</button>

											<div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
												{canLiveFetch && (
													<button
														type="button"
														className="button secondary"
														style={{ padding: "5px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
														disabled={Boolean(fetchingRepoId)}
														onClick={() => void handleFetchLiveRepo(repo)}
														title="在线扫描该 GitHub 仓库的 SKILL.md 技能与插件包"
													>
														{isFetching ? <RefreshCw size={12} className="spin" /> : <Globe size={12} />}
														<span>{isFetching ? "拉取中" : "在线拉取目录"}</span>
													</button>
												)}

												<button
													type="button"
													className="button primary"
													style={{ padding: "5px 10px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}
													onClick={() => handleExploreRepo(repo)}
													title="查看市场中收录的相关扩展"
												>
													<Search size={12} />
													<span>精选扩展</span>
												</button>

												{isCustom && (
													<button
														type="button"
														className="icon-button quiet danger"
														title="删除此自定义仓库源"
														onClick={() => void handleRemoveCustomRepo(repo.id)}
													>
														<Trash2 size={13} />
													</button>
												)}
											</div>
										</div>
									</div>
								);
							})}
						</div>
					</div>
				</section>
			)}

			{/* ── Modal 1: Create New Custom Skill ── */}
			{showCreateSkillModal && (
				<div
					style={{
						position: "fixed",
						inset: 0,
						background: "rgba(0, 0, 0, 0.7)",
						backdropFilter: "blur(6px)",
						zIndex: 99999,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						padding: "24px",
					}}
					onClick={() => setShowCreateSkillModal(false)}
				>
					<div
						style={{
							background: "var(--bg-elevated)",
							border: "1px solid var(--border)",
							borderRadius: "14px",
							width: "100%",
							maxWidth: "680px",
							maxHeight: "88vh",
							display: "flex",
							flexDirection: "column",
							overflow: "hidden",
						}}
						onClick={(e) => e.stopPropagation()}
					>
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 18px", borderBottom: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<strong style={{ fontSize: "15px" }}>新建自定义技能 (SKILL.md)</strong>
							<button type="button" className="icon-button quiet" onClick={() => setShowCreateSkillModal(false)}>
								<X size={17} />
							</button>
						</div>

						<div style={{ padding: "16px 18px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "12px" }}>
							<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
								<div>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										技能标识 ID *（用于 /skill:&lt;id&gt;）
									</label>
									<input
										type="text"
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px", fontFamily: "var(--font-mono)" }}
										placeholder="例如: release-checklist"
										value={newSkillId}
										onChange={(e) => setNewSkillId(e.target.value)}
									/>
								</div>
								<div>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										技能标题
									</label>
									<input
										type="text"
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px" }}
										placeholder="例如: 发布前核对清单"
										value={newSkillName}
										onChange={(e) => setNewSkillName(e.target.value)}
									/>
								</div>
							</div>

							<div>
								<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
									一句话触发描述（Pi 用于自动识别何时加载此技能）
								</label>
								<input
									type="text"
									className="input"
									style={{ width: "100%", fontSize: "12px", padding: "6px 10px" }}
									placeholder="例如: 每次发版或打包前执行的检查步骤与回滚验证"
									value={newSkillDesc}
									onChange={(e) => setNewSkillDesc(e.target.value)}
								/>
							</div>

							<div>
								<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
									Markdown 规则正文
								</label>
								<textarea
									rows={10}
									className="input"
									spellCheck={false}
									style={{ width: "100%", fontSize: "12px", padding: "8px 10px", fontFamily: "var(--font-mono)" }}
									value={newSkillBody}
									onChange={(e) => setNewSkillBody(e.target.value)}
								/>
							</div>
						</div>

						<div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", padding: "12px 18px", borderTop: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<button type="button" className="button secondary" onClick={() => setShowCreateSkillModal(false)}>
								取消
							</button>
							<button type="button" className="button primary" disabled={mutationDisabled || !newSkillId.trim()} onClick={() => void handleCreateCustomSkill()}>
								<Save size={13} />
								<span>创建并启用</span>
							</button>
						</div>
					</div>
				</div>
			)}

			{/* ── Modal 2: Real Installed SKILL.md Viewer & Editor ── */}
			{activeSkillDetail && (
				<div
					style={{
						position: "fixed",
						inset: 0,
						background: "rgba(0, 0, 0, 0.7)",
						backdropFilter: "blur(6px)",
						zIndex: 99999,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						padding: "24px",
					}}
					onClick={() => {
						setActiveSkillDetail(null);
						setEditingSkillContent(null);
					}}
				>
					<div
						style={{
							background: "var(--bg-elevated)",
							border: "1px solid var(--border)",
							borderRadius: "14px",
							width: "100%",
							maxWidth: "760px",
							maxHeight: "88vh",
							display: "flex",
							flexDirection: "column",
							overflow: "hidden",
						}}
						onClick={(e) => e.stopPropagation()}
					>
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 18px", borderBottom: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<div>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<strong style={{ fontSize: "15px" }}>{activeSkillDetail.id}</strong>
									<span className="model-attr-tag" style={{ fontSize: "10px" }}>{activeSkillDetail.sourceLabel}</span>
									<span className={activeSkillDetail.enabled ? "provider-badge active" : "model-attr-tag"} style={{ fontSize: "10px" }}>
										{activeSkillDetail.enabled ? "已启用" : "已停用"}
									</span>
								</div>
								<div style={{ fontSize: "11px", fontFamily: "var(--font-mono)", color: "var(--text-tertiary)", marginTop: "3px" }}>
									{activeSkillDetail.filePath}
								</div>
							</div>
							<button
								type="button"
								className="icon-button quiet"
								onClick={() => {
									setActiveSkillDetail(null);
									setEditingSkillContent(null);
								}}
							>
								<X size={17} />
							</button>
						</div>

						<div style={{ padding: "16px 18px", overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "10px" }}>
							{editingSkillContent !== null ? (
								<textarea
									rows={18}
									spellCheck={false}
									className="input"
									style={{ width: "100%", fontFamily: "var(--font-mono)", fontSize: "12px", lineHeight: 1.55, padding: "10px 12px" }}
									value={editingSkillContent}
									onChange={(e) => setEditingSkillContent(e.target.value)}
								/>
							) : (
								<pre
									style={{
										margin: 0,
										padding: "12px 14px",
										background: "var(--bg-muted)",
										borderRadius: "8px",
										border: "1px solid var(--border)",
										fontSize: "12px",
										fontFamily: "var(--font-mono, monospace)",
										color: "var(--text-secondary)",
										lineHeight: 1.55,
										whiteSpace: "pre-wrap",
										wordBreak: "break-word",
										maxHeight: "460px",
										overflowY: "auto",
									}}
								>
									{activeSkillDetail.content}
								</pre>
							)}
						</div>

						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 18px", borderTop: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
								唤醒指令：<code>/skill:{activeSkillDetail.id}</code>
							</span>
							<div style={{ display: "flex", gap: "8px" }}>
								{editingSkillContent !== null ? (
									<>
										<button type="button" className="button secondary" onClick={() => setEditingSkillContent(null)}>
											取消编辑
										</button>
										<button type="button" className="button primary" disabled={mutationDisabled} onClick={() => void handleSaveEditedSkill()}>
											<Save size={13} />
											<span>保存 SKILL.md</span>
										</button>
									</>
								) : (
									<>
										{activeSkillDetail.editable && (
											<button
												type="button"
												className="button secondary"
												onClick={() => setEditingSkillContent(activeSkillDetail.content)}
											>
												<Pencil size={13} />
												<span>编辑 SKILL.md</span>
											</button>
										)}
										<button
											type="button"
											className="button primary"
											onClick={() => {
												onUseSkill(activeSkillDetail.id);
												setActiveSkillDetail(null);
											}}
										>
											<Zap size={13} />
											<span>调用测试</span>
										</button>
									</>
								)}
							</div>
						</div>
					</div>
				</div>
			)}

			{/* ── Modal 3: Marketplace 1-Click MCP Server Configuration ── */}
			{mcpModalPkg?.mcpTemplate && (
				<div
					style={{
						position: "fixed",
						inset: 0,
						background: "rgba(0, 0, 0, 0.7)",
						backdropFilter: "blur(6px)",
						zIndex: 99999,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						padding: "24px",
					}}
					onClick={() => setMcpModalPkg(null)}
				>
					<div
						style={{
							background: "var(--bg-elevated)",
							border: "1px solid var(--border)",
							borderRadius: "14px",
							width: "100%",
							maxWidth: "600px",
							maxHeight: "88vh",
							display: "flex",
							flexDirection: "column",
							overflow: "hidden",
						}}
						onClick={(e) => e.stopPropagation()}
					>
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 18px", borderBottom: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
								<Cable size={17} style={{ color: "var(--accent)" }} />
								<div>
									<strong style={{ fontSize: "15px" }}>配置 MCP 服务：{mcpModalPkg.name}</strong>
									<div style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>写入 ~/.aether/agent/mcp_servers.json 并立即生效</div>
								</div>
							</div>
							<button type="button" className="icon-button quiet" onClick={() => setMcpModalPkg(null)}>
								<X size={17} />
							</button>
						</div>

						<div style={{ padding: "16px 18px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "12px" }}>
							<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
								<div>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										服务名称 *
									</label>
									<input
										type="text"
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px" }}
										value={mcpModalServerName}
										onChange={(e) => setMcpModalServerName(e.target.value)}
									/>
								</div>
								<div>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										工具暴露策略
									</label>
									<select
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px", background: "var(--bg)" }}
										value={mcpModalExposure}
										onChange={(e) => setMcpModalExposure(e.target.value as "direct" | "deferred")}
									>
										<option value="deferred">按需发现 (deferred / tool_search)</option>
										<option value="direct">直接暴露 (direct)</option>
									</select>
								</div>
							</div>

							{(mcpModalPkg.mcpTemplate.argFields ?? []).map((field) => (
								<div key={field.key}>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										{field.label} {field.required ? "*" : ""}
									</label>
									<input
										type={field.secret ? "password" : "text"}
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px", fontFamily: "var(--font-mono)" }}
										placeholder={field.placeholder}
										value={mcpModalArgs[field.key] ?? ""}
										onChange={(e) => setMcpModalArgs((prev) => ({ ...prev, [field.key]: e.target.value }))}
									/>
									{field.description && (
										<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>{field.description}</span>
									)}
								</div>
							))}

							{(mcpModalPkg.mcpTemplate.envFields ?? []).map((field) => (
								<div key={field.key}>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										{field.label} (<code>{field.key}</code>) {field.required ? "*" : ""}
									</label>
									<input
										type={field.secret ? "password" : "text"}
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px", fontFamily: "var(--font-mono)" }}
										placeholder={field.placeholder}
										value={mcpModalEnv[field.key] ?? ""}
										onChange={(e) => setMcpModalEnv((prev) => ({ ...prev, [field.key]: e.target.value }))}
									/>
								</div>
							))}

							{(mcpModalPkg.mcpTemplate.headerFields ?? []).map((field) => (
								<div key={field.key}>
									<label style={{ fontSize: "11px", color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										{field.label} (<code>{field.key}</code>) {field.required ? "*" : ""}
									</label>
									<input
										type={field.secret ? "password" : "text"}
										className="input"
										style={{ width: "100%", fontSize: "12px", padding: "6px 10px", fontFamily: "var(--font-mono)" }}
										placeholder={field.placeholder}
										value={mcpModalHeaders[field.key] ?? ""}
										onChange={(e) => setMcpModalHeaders((prev) => ({ ...prev, [field.key]: e.target.value }))}
									/>
								</div>
							))}

							<div style={{ padding: "10px 12px", borderRadius: "8px", background: "var(--bg-muted)", border: "1px solid var(--border)" }}>
								<div style={{ fontSize: "11px", color: "var(--text-tertiary)", marginBottom: 4 }}>启动命令预览</div>
								<code style={{ fontSize: "11px", fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>
									{(() => {
										const preview = buildTemplateMcpConfig(
											mcpModalPkg,
											mcpModalServerName,
											mcpModalExposure,
											mcpModalArgs,
											mcpModalEnv,
											mcpModalHeaders,
										);
										return preview.command
											? `${preview.command} ${(preview.args ?? []).join(" ")}`
											: preview.url ?? "";
									})()}
								</code>
							</div>
						</div>

						<div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", padding: "12px 18px", borderTop: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<button type="button" className="button secondary" onClick={() => setMcpModalPkg(null)}>
								取消
							</button>
							<button
								type="button"
								className="button secondary"
								disabled={mutationDisabled}
								onClick={() => void handleSubmitMcpTemplate(false)}
							>
								仅保存配置
							</button>
							<button
								type="button"
								className="button primary"
								disabled={mutationDisabled}
								onClick={() => void handleSubmitMcpTemplate(true)}
							>
								<CheckCircle2 size={13} />
								<span>保存并前往测试</span>
							</button>
						</div>
					</div>
				</div>
			)}

			{/* ── Modal 4: Marketplace Skill Preview Dialog ── */}
			{previewMarketSkill && (
				<div
					style={{
						position: "fixed",
						inset: 0,
						background: "rgba(0, 0, 0, 0.7)",
						backdropFilter: "blur(6px)",
						zIndex: 99999,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						padding: "24px",
					}}
					onClick={() => setPreviewMarketSkill(null)}
				>
					<div
						style={{
							background: "var(--bg-elevated)",
							border: "1px solid var(--border)",
							borderRadius: "14px",
							width: "100%",
							maxWidth: "720px",
							maxHeight: "88vh",
							display: "flex",
							flexDirection: "column",
							boxShadow: "0 24px 48px rgba(0,0,0,0.6)",
							overflow: "hidden",
						}}
						onClick={(e) => e.stopPropagation()}
					>
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
								<div style={{ width: "34px", height: "34px", borderRadius: "8px", background: "rgba(56, 189, 248, 0.15)", color: "var(--accent)", display: "flex", alignItems: "center", justifyContent: "center" }}>
									<BookOpen size={18} />
								</div>
								<div>
									<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
										<h3 style={{ margin: 0, fontSize: "16px", fontWeight: 600 }}>{previewMarketSkill.name}</h3>
										{isInstalled(previewMarketSkill) && (
											<span className="provider-badge active" style={{ fontSize: "10px" }}>已安装启用</span>
										)}
									</div>
									<div style={{ fontSize: "12px", color: "var(--text-tertiary)", marginTop: "2px" }}>
										发布者: {previewMarketSkill.publisher}
									</div>
								</div>
							</div>

							<button type="button" className="icon-button quiet" onClick={() => setPreviewMarketSkill(null)} title="关闭">
								<X size={18} />
							</button>
						</div>

						<div style={{ padding: "18px 20px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "14px", flex: 1 }}>
							<p style={{ margin: 0, fontSize: "13px", lineHeight: 1.5, color: "var(--text-secondary)" }}>
								{previewMarketSkill.description}
							</p>
							<pre
								style={{
									margin: 0,
									padding: "12px 14px",
									background: "var(--bg-muted)",
									borderRadius: "8px",
									border: "1px solid var(--border)",
									fontSize: "12px",
									fontFamily: "var(--font-mono, monospace)",
									color: "var(--text-secondary)",
									lineHeight: 1.55,
									whiteSpace: "pre-wrap",
									wordBreak: "break-word",
									maxHeight: "340px",
									overflowY: "auto",
								}}
							>
								{previewMarketSkill.skillContent || previewMarketSkill.description}
							</pre>
						</div>

						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderTop: "1px solid var(--border)", background: "var(--bg-muted)" }}>
							<button type="button" className="button secondary" onClick={() => setPreviewMarketSkill(null)}>
								关闭
							</button>
							<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
								{isInstalled(previewMarketSkill) ? (
									<button
										type="button"
										className="button primary"
										onClick={() => {
											onUseSkill(previewMarketSkill.id.replace(/^skill-/, ""));
											setPreviewMarketSkill(null);
										}}
									>
										<Zap size={13} />
										<span>调用测试</span>
									</button>
								) : (
									<button
										type="button"
										className="button primary"
										disabled={mutationDisabled || isPackageBusy(previewMarketSkill)}
										onClick={() => {
											onInstallPackage(previewMarketSkill);
											setPreviewMarketSkill(null);
										}}
									>
										<Download size={13} />
										<span>一键启用此技能</span>
									</button>
								)}
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
};
