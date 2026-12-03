import { type FC, useEffect, useState } from "react";
import { ArrowLeft, RefreshCw } from "../../../icons";
import { SettingsSidebar, type SettingsTabId } from "./settings-sidebar";
import { GeneralTab } from "./tabs/general-tab";
import { PersonaTab } from "./tabs/persona-tab";
import { ModelsTab } from "./tabs/models-tab";
import { ExtensionsTab } from "./tabs/extensions-tab";
import { SecurityTab } from "./tabs/security-tab";
import { DataRetentionTab } from "./tabs/data-retention-tab";
import { LanTab } from "./tabs/lan-tab";
import { AboutTab } from "./tabs/about-tab";
import { desktopApi } from "../../../../api";
import type { MarketplacePackage } from "../../../../marketplace";
import type {
	ConversationCapabilities,
	ConversationSnapshot,
} from "../../../../types";
import "./styles/settings-redesign.css";

export interface SettingsSurfaceProps {
	conversation?: ConversationSnapshot;
	capabilities?: ConversationCapabilities;
	loading?: boolean;
	busy?: string;
	initialTab?: SettingsTabId;
	onClose: () => void;
	onReload?: () => Promise<void>;
	onCapabilitiesChange?: (next: ConversationCapabilities) => void;
	onUseSkill?: (name: string) => void;
	onInstallPackage?: (marketPackage: MarketplacePackage) => void;
	onRemovePackage?: (source: string) => void;
	onInstallSkill?: (skill: MarketplacePackage) => void;
	onRemoveSkill?: (id: string) => void;
}

export const SettingsSurface: FC<SettingsSurfaceProps> = ({
	conversation,
	capabilities,
	loading,
	busy,
	initialTab = "general",
	onClose,
	onReload,
	onCapabilitiesChange,
	onUseSkill = () => {},
	onInstallPackage = () => {},
	onRemovePackage = () => {},
	onInstallSkill,
	onRemoveSkill,
}) => {
	const [tab, setTab] = useState<SettingsTabId>(initialTab);
	const [refreshing, setRefreshing] = useState(false);
	const [providerCount, setProviderCount] = useState(0);

	const instanceId = conversation?.instance?.id;

	const loadMeta = async () => {
		try {
			const providers = await desktopApi.getModelProviders();
			setProviderCount(Object.keys(providers).length);
		} catch {}
	};

	useEffect(() => {
		void loadMeta();
	}, []);

	const handleReload = async () => {
		setRefreshing(true);
		try {
			if (onReload) await onReload();
			await loadMeta();
			window.dispatchEvent(new Event("aether:refresh-settings"));
		} finally {
			setRefreshing(false);
		}
	};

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

	return (
		<div className="settings-redesign-shell">
			{/* Top Header */}
			<header className="settings-header">
				<div className="settings-header-left">
					<button
							type="button"
							className="icon-button quiet"
							title="返回上一页"
							aria-label="返回上一页"
							onClick={onClose}
						>
							<ArrowLeft size={18} />
					</button>
					<div className="settings-header-title">
						<strong>设置</strong>
					</div>
				</div>

				<div className="settings-header-right">
					<button
						type="button"
						className="icon-button quiet"
						title="重新加载设置与服务"
						aria-label="重新加载设置与服务"
						disabled={loading || refreshing || Boolean(busy)}
						onClick={() => void handleReload()}
					>
						<RefreshCw size={16} className={loading || refreshing ? "spin" : ""} />
					</button>
				</div>
			</header>

			{/* Main Layout */}
			<div className="settings-body">
				<SettingsSidebar
					activeTab={tab}
					onSelectTab={setTab}
					providerCount={providerCount}
					mcpCount={safeCaps.mcp.servers.length}
				/>

				<main className="settings-main">
					<div key={tab} className="surface-pane-enter">
						{tab === "general" && <GeneralTab instanceId={instanceId} onReload={onReload} />}
						{tab === "persona" && <PersonaTab />}
						{tab === "models" && <ModelsTab instanceId={instanceId} onReload={onReload} />}
						{tab === "extensions" && (
							<ExtensionsTab
								conversation={conversation}
								capabilities={capabilities}
								loading={loading}
								busy={busy}
								onCapabilitiesChange={onCapabilitiesChange}
								onUseSkill={onUseSkill}
								onInstallPackage={onInstallPackage}
								onRemovePackage={onRemovePackage}
								onInstallSkill={onInstallSkill}
								onRemoveSkill={onRemoveSkill}
							/>
						)}
						{tab === "security" && <SecurityTab instanceId={instanceId} onReload={onReload} />}
						{tab === "data" && <DataRetentionTab />}
						{tab === "lan" && <LanTab />}
						{tab === "about" && <AboutTab capabilities={capabilities} />}
					</div>
				</main>
			</div>
		</div>
	);
};

export { ModelsTab as ModelProvidersPanel };
