import { useEffect, useState } from "react";
import { GitSurface, type GitSurfaceProps } from "./git-surface.tsx";
import {
	Activity,
	AlertCircle,
	ArrowDown,
	BookOpen,
	BrainCircuit,
	Check,
	Clock3,
	GitBranch,
	Layers,
	RefreshCw,
	Shield,
	Sparkles,
	Zap,
} from "../../icons.tsx";
import { buildCausalChain, useAgentOS } from "../../../lib/agent-os.ts";
import "../today/styles/today-os-dashboard.css";

type ActivitySurfaceProps = GitSurfaceProps;

export function ActivitySurface(props: ActivitySurfaceProps) {
	const [activeTab, setActiveTab] = useState<"timeline" | "git" | "runs">("timeline");
		// 因果链的数据来源是**真实的**行动卡片 + 任务运行；此前这里挂的是写死的演示事件。
		const { actionCards, runtimeEvents, runtimeSnapshot, refreshRuntimeEvents, loading: osLoading } = useAgentOS();
		useEffect(() => {
			const timer = window.setInterval(() => void refreshRuntimeEvents(), 5_000);
			return () => window.clearInterval(timer);
		}, [refreshRuntimeEvents]);
		const causalEvents = buildCausalChain(actionCards, runtimeSnapshot.runs, 20, runtimeEvents);

	return (
		<div style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", background: "var(--bg)", color: "var(--text)", overflow: "hidden" }}>
			{/* Top Bar Switcher */}
			<header className="surface-header">
				<div className="surface-tabs" role="tablist" aria-label="活动视图">
					<button
						type="button"
						role="tab"
						aria-selected={activeTab === "timeline"}
						className={`surface-tab ${activeTab === "timeline" ? "active" : ""}`}
						onClick={() => setActiveTab("timeline")}
					>
						<Activity size={14} />
						<span>因果活动链</span>
					</button>

					<button
						type="button"
						role="tab"
						aria-selected={activeTab === "git"}
						className={`surface-tab ${activeTab === "git" ? "active" : ""}`}
						onClick={() => setActiveTab("git")}
					>
						<GitBranch size={14} />
						<span>版本管理</span>
					</button>

					<button
						type="button"
						role="tab"
						aria-selected={activeTab === "runs"}
						className={`surface-tab ${activeTab === "runs" ? "active" : ""}`}
						onClick={() => setActiveTab("runs")}
					>
						<Clock3 size={14} />
						<span>后台任务审计</span>
					</button>
				</div>
			</header>

			{/* Content Area */}
			<div key={activeTab} className="surface-pane-enter" style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
				{activeTab === "timeline" ? (
					<div style={{ padding: "24px 32px", maxWidth: "960px", margin: "0 auto" }}>
						<div style={{ marginBottom: "20px" }}>
							<h3 style={{ margin: "0 0 4px", fontSize: 16, fontWeight: 700, color: "var(--text)" }}>
								智能体可解释活动记录 (Agent Causal Chain)
							</h3>
							<p style={{ margin: 0, fontSize: 12.5, color: "var(--text-secondary)" }}>
									从持久化运行事件、行动卡片和任务运行构建因果链：Observed → Understood → Decision → Action → Result → Learned。
									系统未沉淀的步骤如实标注「未记录」，不做演示数据兜底。
							</p>
						</div>

						{causalEvents.length === 0 ? (
							<div
								style={{
									padding: "28px 24px",
									borderRadius: 12,
									border: "1px dashed var(--border)",
									background: "var(--bg-muted, rgba(148, 163, 184, 0.06))",
									color: "var(--text-secondary)",
									fontSize: 13,
								}}
							>
								{osLoading ? "正在读取真实活动记录…" : "暂无因果活动记录：后台还没有产出行动卡片或任务运行。"}
							</div>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
								{causalEvents.map((item) => (
								<div
									key={item.id}
									style={{
										background: "var(--bg-elevated)",
										border: "1px solid var(--border)",
										borderRadius: 14,
										padding: "18px 20px",
										display: "flex",
										flexDirection: "column",
										gap: 12,
										boxShadow: "var(--shadow-soft)",
									}}
								>
									{/* Time Header */}
									<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: "1px solid var(--border-subtle)", paddingBottom: 8 }}>
										<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
											<Clock3 size={13} color="var(--accent)" />
											<span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", fontFamily: "monospace" }}>{item.time}</span>
											<span style={{ fontSize: 10.5, color: "var(--text-tertiary)" }}>
													{item.source === "card" ? "行动卡片" : item.source === "run" ? "任务运行" : item.source === "trace" ? "运行轨迹" : "事件总线"}
											</span>
										</div>
										{item.pending ? (
											<span style={{ fontSize: 11, color: "var(--warn, #d97706)", background: "var(--warn-soft, rgba(217, 119, 6, 0.12))", padding: "1px 6px", borderRadius: 4 }}>
												⏳ 待用户裁决
											</span>
										) : (
											<span style={{ fontSize: 11, color: "var(--ok, #10b981)", background: "var(--ok-soft, rgba(16, 185, 129, 0.12))", padding: "1px 6px", borderRadius: 4 }}>
												✓ 已记录
											</span>
										)}
									</div>

									{/* 6 Steps Causal Node Chain */}
									<div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 12 }}>
										{/* 1. OBSERVED */}
										<div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
											<span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-secondary)", width: 90, flexShrink: 0 }}>OBSERVED</span>
											<span style={{ color: "var(--text)" }}>{item.observed}</span>
										</div>
										<div style={{ paddingLeft: 40, color: "var(--text-tertiary)", fontSize: 10 }}>↓</div>

										{/* 2. UNDERSTOOD */}
										<div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
											<span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--accent)", width: 90, flexShrink: 0 }}>UNDERSTOOD</span>
											<span style={{ color: "var(--text)" }}>{item.understood}</span>
										</div>
										<div style={{ paddingLeft: 40, color: "var(--text-tertiary)", fontSize: 10 }}>↓</div>

										{/* 3. DECISION */}
										<div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
											<span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--accent)", width: 90, flexShrink: 0 }}>DECISION</span>
											<span style={{ color: "var(--text)", fontWeight: 600 }}>{item.decision}</span>
										</div>
										<div style={{ paddingLeft: 40, color: "var(--text-tertiary)", fontSize: 10 }}>↓</div>

										{/* 4. ACTION */}
										<div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
											<span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-secondary)", width: 90, flexShrink: 0 }}>ACTION</span>
											<span style={{ color: "var(--text)" }}>{item.action}</span>
										</div>
										<div style={{ paddingLeft: 40, color: "var(--text-tertiary)", fontSize: 10 }}>↓</div>

										{/* 5. RESULT */}
										<div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
											<span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--ok, #10b981)", width: 90, flexShrink: 0 }}>RESULT</span>
								<span style={{ color: "var(--text)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.result}</span>
										</div>
										<div style={{ paddingLeft: 40, color: "var(--text-tertiary)", fontSize: 10 }}>↓</div>

										{/* 6. LEARNED */}
										<div style={{ display: "flex", alignItems: "flex-start", gap: 10, background: "var(--warn-soft, rgba(217, 119, 6, 0.12))", padding: "8px 10px", borderRadius: 6, border: "1px dashed var(--warn, #d97706)" }}>
											<span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--warn, #d97706)", width: 90, flexShrink: 0 }}>LEARNED</span>
											<span style={{ color: item.learned ? "var(--text)" : "var(--text-tertiary)", fontWeight: 500 }}>
												{item.learned ?? "未记录（系统暂不按事件沉淀学习结论）"}
											</span>
										</div>
									</div>
								</div>
								))}
							</div>
						)}
					</div>
				) : activeTab === "git" ? (
					<GitSurface {...props} />
				) : (
					<div style={{ padding: "24px 32px" }}>
						<h3 style={{ margin: "0 0 16px", fontSize: 16, fontWeight: 700, color: "var(--text)" }}>
							智能体运行与任务轨迹记录
						</h3>
						<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
								{runtimeSnapshot.runs.length > 0 ? (
									runtimeSnapshot.runs.map((run) => (
									<div
										key={run.id}
										style={{
											background: "var(--bg-elevated)",
											borderRadius: 10,
											padding: 14,
											border: "1px solid var(--border)",
											boxShadow: "var(--shadow-soft)",
										}}
									>
										<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
											<span style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{run.taskId}</span>
											<span style={{
												fontSize: 10.5,
												padding: "2px 8px",
												borderRadius: 4,
												background: run.status === "succeeded" ? "var(--ok-soft, rgba(16, 185, 129, 0.12))" : "var(--danger-soft, rgba(239, 68, 68, 0.12))",
												color: run.status === "succeeded" ? "var(--ok, #10b981)" : "var(--danger, #ef4444)",
											}}>
												{run.status}
											</span>
										</div>
										<p style={{ margin: 0, fontSize: 11.5, color: "var(--text-secondary)" }}>
											触发时间: {run.startedAt ? new Date(run.startedAt).toLocaleString() : "未知时间"}
										</p>
									</div>
								))
							) : (
								<div style={{ color: "var(--text-secondary)", fontSize: 13, padding: "24px 0" }}>暂无后台任务运行记录</div>
							)}
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
