import type { TaskDefinition, TaskRun } from "../../../types";
import type { MoreView } from "./app-rail";

export function SidebarHeader({
	activeView: _activeView,
	tasks: _tasks,
	runs: _runs,
	daemonRunning: _daemonRunning,
	onNavigate,
}: {
	activeView: MoreView | "chat";
	tasks: TaskDefinition[];
	runs: TaskRun[];
	daemonRunning: boolean;
	onNavigate(view: MoreView | "chat"): void;
}) {
	return (
		<div className="sidebar-header">
			<button type="button" className="sidebar-brand" title="AetherOS Personal Agent OS" onClick={() => onNavigate("today")}>
				<span className="sidebar-brand-mark">
					<img src="./aetheros-icon.png" alt="" className="aether-brand-mark" width={22} height={22} />
				</span>
				<span className="sidebar-brand-text">
					<strong>AetherOS</strong>
					<span>Personal Agent OS</span>
				</span>
			</button>
		</div>
	);
}
