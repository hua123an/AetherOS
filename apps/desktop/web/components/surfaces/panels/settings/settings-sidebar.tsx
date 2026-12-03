import {
	Cable,
	Cpu,
	Database,
	Info,
	Shield,
	Sliders,
	Smartphone,
	UserRound,
} from "../../../icons";

export type SettingsTabId =
	| "general"
	| "persona"
	| "models"
	| "extensions"
	| "security"
	| "data"
	| "lan"
	| "about";

interface SettingsSidebarProps {
	activeTab: SettingsTabId;
	onSelectTab: (tab: SettingsTabId) => void;
	providerCount?: number;
	mcpCount?: number;
}

export const SettingsSidebar = ({
	activeTab,
	onSelectTab,
	providerCount = 0,
	mcpCount = 0,
}: SettingsSidebarProps) => {
	return (
		<aside className="settings-sidebar" role="tablist" aria-label="设置导航">
				<span className="settings-nav-section-title">常用设置</span>
			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "general"}
				className={`settings-nav-item ${activeTab === "general" ? "active" : ""}`}
				onClick={() => onSelectTab("general")}
			>
				<Sliders size={16} />
				<span>常规偏好</span>
			</button>

			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "persona"}
				className={`settings-nav-item ${activeTab === "persona" ? "active" : ""}`}
				onClick={() => onSelectTab("persona")}
			>
				<UserRound size={16} />
				<span>人设与偏好</span>
			</button>

			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "models"}
				className={`settings-nav-item ${activeTab === "models" ? "active" : ""}`}
				onClick={() => onSelectTab("models")}
			>
				<Cpu size={16} />
				<span>模型服务</span>
				{providerCount > 0 && <span className="settings-nav-item-badge">{providerCount}</span>}
			</button>

			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "extensions"}
				className={`settings-nav-item ${activeTab === "extensions" ? "active" : ""}`}
				onClick={() => onSelectTab("extensions")}
			>
				<Cable size={16} />
				<span>扩展与 MCP</span>
				{mcpCount > 0 && <span className="settings-nav-item-badge">{mcpCount}</span>}
			</button>

				<div className="settings-nav-divider" />

				<span className="settings-nav-section-title">安全与连接</span>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === "security"}
					className={`settings-nav-item ${activeTab === "security" ? "active" : ""}`}
					onClick={() => onSelectTab("security")}
				>
					<Shield size={16} />
					<span>安全与认证</span>
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === "data"}
					className={`settings-nav-item ${activeTab === "data" ? "active" : ""}`}
					onClick={() => onSelectTab("data")}
				>
					<Database size={16} />
					<span>数据保留</span>
				</button>

			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "lan"}
				className={`settings-nav-item ${activeTab === "lan" ? "active" : ""}`}
				onClick={() => onSelectTab("lan")}
			>
				<Smartphone size={16} />
					<span>局域网遥控</span>
				</button>

				<div className="settings-nav-divider" />
				<span className="settings-nav-section-title">高级</span>
				<button
				type="button"
				role="tab"
				aria-selected={activeTab === "about"}
				className={`settings-nav-item ${activeTab === "about" ? "active" : ""}`}
				onClick={() => onSelectTab("about")}
			>
				<Info size={16} />
					<span>关于与诊断</span>
			</button>
		</aside>
	);
};
