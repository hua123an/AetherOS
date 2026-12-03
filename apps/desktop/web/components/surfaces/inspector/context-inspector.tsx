import { useState } from "react";
import "../../../styles/context-inspector.css";
import type { InspectorTarget, SafetyStatus } from "../../../lib/app-types";
import {
	Target,
	Folder,
	BrainCircuit,
	Bot,
	Clock3,
	ExternalLink,
	ChevronRight,
	X,
	Activity,
} from "../../icons.tsx";

interface ContextInspectorProps {
	target?: InspectorTarget;
	safetyStatus?: SafetyStatus | null;
	workspace?: string;
	/** Real workspace memories, already filtered by the caller. */
	memories?: string[];
	/** 0–100; omit when the goal has no recorded progress. */
	goalProgress?: number;
	goalDescription?: string;
	onClose?: () => void;
	onNavigate?: (view: any) => void;
}

function circuitLabel(state: string | undefined): string {
	switch (state) {
		case "healthy":
			return "正常";
		case "degraded":
			return "降级观察";
		case "open":
			return "熔断保护";
		case "recovery":
			return "恢复探测";
		default:
			return "未知";
	}
}

function circuitColor(state: string | undefined): string {
	switch (state) {
		case "healthy":
			return "var(--ok, #10b981)";
		case "degraded":
			return "var(--warn, #f59e0b)";
		case "open":
			return "var(--danger, #ef4444)";
		default:
			return "var(--text-tertiary)";
	}
}

export function ContextInspector({
	target = { kind: "conversation" },
	safetyStatus,
	workspace,
	memories = [],
	goalProgress,
	goalDescription,
	onClose,
	onNavigate,
}: ContextInspectorProps) {
	const [activeTab, setActiveTab] = useState<"context" | "inspector">("context");

	const circuitState = safetyStatus?.circuitState?.state;
	const label = circuitLabel(circuitState);
	const color = circuitColor(circuitState);

	const targetGoalTitle =
		target.kind === "goal"
			? target.goal.title
			: target.kind === "conversation" || target.kind === "activity"
				? target.goalTitle
				: undefined;
	const goalTitle = targetGoalTitle?.trim();
	const progress =
		target.kind === "goal"
			? Math.round(Math.max(0, Math.min(1, target.goal.progress)) * 100)
			: goalProgress;
	const description =
		target.kind === "goal" ? target.goal.description : goalDescription;

	const projectName =
		target.kind === "conversation" && target.projectName
			? target.projectName
			: workspace?.split(/[\\/]/).filter(Boolean).at(-1) || "未选择项目";
	const projectDetail = workspace ? `工作区：${workspace}` : "当前没有绑定工作区";

	const budget = safetyStatus?.budgetReport;
	const constraints = safetyStatus?.constraints;

	return (
		<aside id="workspace-context-inspector" className="pa-inspector-sidebar" aria-label="上下文与检查器">
			<div className="pa-inspector-header">
				<div className="pa-inspector-tabs" role="group" aria-label="右侧栏视图">
					<button
						type="button"
						className={`pa-inspector-tab ${activeTab === "context" ? "active" : ""}`}
						aria-pressed={activeTab === "context"}
						onClick={() => setActiveTab("context")}
					>
						上下文
					</button>
					<button
						type="button"
						className={`pa-inspector-tab ${activeTab === "inspector" ? "active" : ""}`}
						aria-pressed={activeTab === "inspector"}
						onClick={() => setActiveTab("inspector")}
					>
						检查器
					</button>
				</div>
				<div className="pa-inspector-actions">
					<button
						type="button"
						className="pa-inspector-icon-btn"
						title="查看智能体"
						aria-label="查看智能体"
						onClick={() => onNavigate?.("agent")}
					>
						<ExternalLink size={14} />
					</button>
					{onClose && (
						<button
							type="button"
							className="pa-inspector-icon-btn close-btn"
							title="关闭侧边栏"
							aria-label="关闭侧边栏"
							onClick={onClose}
						>
							<X size={14} />
						</button>
					)}
				</div>
			</div>

			<div className="pa-inspector-content">
				{activeTab === "context" ? (
					<>
						<section className="pa-inspector-section">
							<div className="pa-section-label-row">
								<Target size={14} className="pa-section-icon" />
								<span className="pa-section-label">当前目标</span>
							</div>
							{goalTitle ? (
								<div className="pa-goal-card">
									<div className="pa-goal-title">{goalTitle}</div>
									{progress !== undefined && (
										<div className="pa-progress-row">
											<div className="pa-progress-bar">
												<div className="pa-progress-fill" style={{ width: `${progress}%` }} />
											</div>
											<span className="pa-progress-text">{progress}%</span>
										</div>
									)}
									{description && <div className="pa-goal-desc">{description}</div>}
								</div>
							) : (
								<button
									type="button"
									className="pa-project-card"
									onClick={() => onNavigate?.("goals")}
								>
									<div className="pa-project-title-row">
										<span className="pa-project-title">未设定目标</span>
										<ChevronRight size={13} className="pa-chevron" />
									</div>
									<div className="pa-project-desc">去「目标」设定一个</div>
								</button>
							)}
						</section>

						<section className="pa-inspector-section">
							<div className="pa-section-label-row">
								<Folder size={14} className="pa-section-icon" />
								<span className="pa-section-label">当前项目</span>
							</div>
							<button
								type="button"
								className="pa-project-card"
								onClick={() => onNavigate?.("projects")}
							>
								<div className="pa-project-title-row">
									<span className="pa-project-title">{projectName}</span>
									<ChevronRight size={13} className="pa-chevron" />
								</div>
								<div className="pa-project-desc">{projectDetail}</div>
							</button>
						</section>

						<section className="pa-inspector-section">
							<div className="pa-section-label-row">
								<BrainCircuit size={14} className="pa-section-icon" />
								<span className="pa-section-label">相关记忆</span>
							</div>
							<div className="pa-memories-list">
								{memories.length > 0 ? (
									memories.slice(0, 3).map((memory, index) => {
										const firstLine = memory.split(/\r?\n/)[0] ?? "";
										const title = firstLine.slice(0, 28) || `记忆 ${index + 1}`;
										return (
											<div className="pa-memory-item" key={`${index}-${title}`}>
												<div className="pa-memory-header">
													<div className="pa-memory-icon-wrap green">
														<BrainCircuit size={12} />
													</div>
													<span className="pa-memory-title">{title}</span>
													<span className="pa-memory-tag">记忆</span>
												</div>
												<div className="pa-memory-desc">{memory}</div>
											</div>
										);
									})
								) : (
									<div className="pa-empty-hint">暂无相关记忆</div>
								)}
							</div>
						</section>

						<section className="pa-inspector-section">
							<div className="pa-section-label-row">
								<Bot size={14} className="pa-section-icon" />
								<span className="pa-section-label">智能体状态</span>
								<span
									className="pa-status-badge"
									style={{ color, borderColor: color }}
								>
									● {label}
								</span>
							</div>
							<div className="pa-metrics-card">
								<div className="pa-metric-desc">执行核心：{label}</div>
								{budget ? (
									<>
										<div className="pa-metric-desc">
											个人用量：{budget.personal_used} / {budget.personal_limit === 0 ? "不限" : budget.personal_limit}
										</div>
										<div className="pa-metric-desc">
											执行预算：{budget.execution_used} / {budget.execution_limit}
										</div>
									</>
								) : (
									<div className="pa-metric-desc">预算状态尚未连接</div>
								)}
								{constraints && (
									<div className="pa-metric-desc">
										工具上限：{constraints.toolCallLimit} · 并发：
										{constraints.concurrencyLimit}
									</div>
								)}
							</div>
						</section>

						<section className="pa-inspector-section">
							<button
								type="button"
								className="pa-activity-link-card"
								onClick={() => onNavigate?.("activity")}
							>
								<div className="pa-activity-left">
									<Clock3 size={14} className="pa-section-icon" />
									<span className="pa-activity-label">相关活动</span>
								</div>
								<ChevronRight size={14} className="pa-chevron" />
							</button>
						</section>
					</>
				) : (
					<div className="pa-inspector-secondary">
						<div className="pa-inspector-card">
							<div className="pa-section-label-row">
								<Activity size={14} className="pa-section-icon" />
								<span className="pa-section-label">运行时诊断</span>
							</div>
							<div className="pa-metric-desc" style={{ marginTop: 8 }}>
								执行核心状态：{label}
							</div>
							{constraints ? (
								<>
									<div className="pa-metric-desc">
										超时：{Math.round(constraints.timeoutMs / 1000)}s · 重试：
										{constraints.retryBudget}
									</div>
									<div className="pa-metric-desc">
										工具上限：{constraints.toolCallLimit} · 递归深度：
										{constraints.recursiveAgentDepth}
									</div>
									<div className="pa-metric-desc">
										全局熔断：{constraints.globalKillSwitch ? "已开启" : "未开启"}
									</div>
								</>
							) : (
								<div className="pa-metric-desc">安全状态尚未连接，未获取约束</div>
							)}
						</div>
					</div>
				)}
			</div>
		</aside>
	);
}
