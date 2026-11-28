import {
	Blocks,
	BookOpen,
	BrainCircuit,
	GitBranch,
	Home,
	ListTodo,
	MessageSquare,
	Moon,
	Server,
	Sun,
} from "../../icons.tsx";
import type { TaskDefinition, TaskRun } from "../../../types";
import { useTheme } from "../../../lib/theme-manager";
import { formatShortcut } from "../../../lib/platform";

export type MoreView = "today" | "tasks" | "capabilities" | "memory" | "intelligence" | "daemon" | "git";

export const MORE_ITEMS: Array<{ id: MoreView; label: string; hint: string; icon: typeof BookOpen }> = [
	{ id: "git", label: "版本管理", hint: "Git 仓库与变更管理", icon: GitBranch },
	{ id: "memory", label: "记忆与目标", hint: "跨对话记住的偏好与长程目标", icon: BookOpen },
	{ id: "tasks", label: "定时任务", hint: "后台自动化", icon: ListTodo },
	{ id: "capabilities", label: "能力与扩展", hint: "技能 / MCP / 工具", icon: Blocks },
	{ id: "intelligence", label: "智能规划", hint: "多步计划记录", icon: BrainCircuit },
	{ id: "daemon", label: "运行时", hint: "本地服务状态", icon: Server },
];

export function AppRail({
	activeView,
	tasks,
	runs,
	daemonRunning,
	gitChangedCount,
	onNavigate,
}: {
	activeView: MoreView | "chat";
	tasks: TaskDefinition[];
	runs: TaskRun[];
	daemonRunning: boolean;
	gitChangedCount?: number;
	onNavigate(view: MoreView | "chat"): void;
}) {
	const { effectiveMode, toggle: toggleTheme } = useTheme();
	const activeRuns = runs.filter((run) => run.status === "running" || run.status === "queued").length;
	return (
		<aside className="app-rail" aria-label="主导航">
			<button
				type="button"
				className="brand-mark"
				data-label="今日 OS"
				title="AetherOS Personal Agent OS"
				onClick={() => onNavigate("today")}
			>
				π
			</button>
			<nav className="rail-navigation" aria-label="页面">
				<button
					type="button"
					className={`rail-button ${activeView === "today" ? "active" : ""}`}
					data-label="今日工作空间"
					title="今日 (Personal Agent OS 仪表盘)"
					onClick={() => onNavigate("today")}
				>
					<Home size={18} />
				</button>
				<button
					type="button"
					className={`rail-button ${activeView === "chat" ? "active" : ""}`}
					data-label="对话"
					title="对话"
					onClick={() => onNavigate("chat")}
				>
					<MessageSquare size={18} />
				</button>
				{MORE_ITEMS.map((item) => {
					const Icon = item.icon;
					const count = item.id === "tasks" ? activeRuns || tasks.length : item.id === "git" ? (gitChangedCount || 0) : 0;
					return (
						<button
							type="button"
							className={`rail-button ${activeView === item.id ? "active" : ""} ${item.id === "daemon" && daemonRunning ? "online" : ""}`}
							data-label={item.label}
							title={item.label}
							key={item.id}
							onClick={() => onNavigate(item.id)}
						>
							<Icon size={18} />
							{count > 0 && <span className="rail-count">{count > 9 ? "9+" : count}</span>}
							{item.id === "daemon" && <span className="rail-status" />}
						</button>
					);
				})}
			</nav>
			<div className="rail-footer" style={{ marginTop: "auto", display: "flex", flexDirection: "column", gap: "6px", alignItems: "center" }}>
				<button
					type="button"
					className="rail-button"
					data-label={effectiveMode === "dark" ? `切换浅色 (${formatShortcut("⌘⇧T")})` : `切换深色 (${formatShortcut("⌘⇧T")})`}
					title={effectiveMode === "dark" ? `切换浅色模式 (${formatShortcut("⌘⇧T")})` : `切换深色模式 (${formatShortcut("⌘⇧T")})`}
					onClick={toggleTheme}
				>
					{effectiveMode === "dark" ? <Sun size={18} /> : <Moon size={18} />}
				</button>
			</div>
		</aside>
	);
}
