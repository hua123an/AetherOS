import { useMemo, useState } from "react";
import {
	AlertCircle,
	Bot,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	RefreshCw,
	RotateCcw,
	Search,
	Shield,
	Sparkles,
	Terminal,
	Users,
	X,
} from "../../icons";
import {
	type SwarmMember,
	type SwarmRole,
	type SwarmTaskStep,
	type SwarmWorkflow,
	type SwarmWorktreeInfo,
	SWARM_ROLE_META,
} from "../../../lib/swarm-types";

const ACTIVITY_ICON: Record<string, string> = {
	tool: "⚙",
	text: "·",
	wake: "⚡",
	done: "✓",
	error: "!",
};

function clock(at: number): string {
	const date = new Date(at);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function formatSize(chars: number): string | null {
	if (chars < 400) return null;
	if (chars < 1000) return `${chars} 字`;
	return `${(chars / 1000).toFixed(1)}k 字`;
}

const SWARM_STATUS_LABEL: Record<SwarmMember["status"], string> = {
	running: "执行中",
	waiting: "等待中",
	idle: "已停止",
	completed: "已完成",
	error: "出错",
};

const STEP_STATUS_LABEL: Record<SwarmTaskStep["status"], string> = {
	completed: "已完成",
	running: "执行中",
	failed: "失败",
	pending: "等待中",
};

function postKindMeta(kind?: SwarmTaskStep["postKind"]): { label: string; className: string } {
	if (kind === "brief") return { label: "派单", className: "is-brief" };
	if (kind === "stall") return { label: "告警", className: "is-stall" };
	return { label: "回报", className: "is-report" };
}

/** Infer a human-accurate role label & icon from both role and worker name (e.g. repo-scout -> 调研节点). */
function memberVisual(member: Pick<SwarmMember, "name" | "role">): {
	label: string;
	color: string;
	bg: string;
	iconKind: "lead" | "search" | "shield" | "terminal" | "bot";
} {
	if (member.role === "lead") {
		return { label: SWARM_ROLE_META.lead.label, color: SWARM_ROLE_META.lead.color, bg: SWARM_ROLE_META.lead.bg, iconKind: "lead" };
	}
	const lower = member.name.toLowerCase();
	if (/(scout|recon|scan|search|research|inspect|explore|read|doc)/.test(lower) || member.role === "researcher") {
		return { label: "调研节点", color: SWARM_ROLE_META.researcher.color, bg: SWARM_ROLE_META.researcher.bg, iconKind: "search" };
	}
	if (/(audit|verify|review|guard|test|check|sec)/.test(lower) || member.role === "auditor" || member.role === "tester") {
		return { label: "验证节点", color: SWARM_ROLE_META.tester.color, bg: SWARM_ROLE_META.tester.bg, iconKind: "shield" };
	}
	if (member.role === "coder") {
		return { label: SWARM_ROLE_META.coder.label, color: SWARM_ROLE_META.coder.color, bg: SWARM_ROLE_META.coder.bg, iconKind: "terminal" };
	}
	const fallback = SWARM_ROLE_META[member.role] || SWARM_ROLE_META.custom;
	return { label: fallback.label, color: fallback.color, bg: fallback.bg, iconKind: "bot" };
}

function RoleIcon({ kind, size = 13 }: { kind: "lead" | "search" | "shield" | "terminal" | "bot"; size?: number }) {
	switch (kind) {
		case "lead":
			return <Sparkles size={size} />;
		case "search":
			return <Search size={size} />;
		case "shield":
			return <Shield size={size} />;
		case "terminal":
			return <Terminal size={size} />;
		default:
			return <Bot size={size} />;
	}
}

export function SwarmCanvas({
	workflow,
	isOpen,
	onClose,
	onStopMember,
	worktrees,
	onAdoptMember,
	onDiscardMember,
	worktreeNotice,
}: {
	workflow: SwarmWorkflow;
	isOpen: boolean;
	onClose(): void;
	onAssignTask?(member: SwarmMember, defaultPrompt?: string): void;
	onStopMember?(member: SwarmMember): void;
	/** Per-lane isolated worktree state, keyed by member name. */
	worktrees?: Record<string, SwarmWorktreeInfo>;
	onAdoptMember?(member: SwarmMember): void;
	onDiscardMember?(member: SwarmMember): void;
	/** Result of the last adopt/discard, shown on the lane it belongs to. */
	worktreeNotice?: { member: string; ok: boolean; text: string };
}) {
	const [activeTab, setActiveTab] = useState<"lanes" | "pipeline">("lanes");
	const [expandedMemberId, setExpandedMemberId] = useState<string | null>(null);
	const [expandedStepId, setExpandedStepId] = useState<string | null>(null);

	const members = workflow.members;
	const steps = workflow.steps;

	// Group steps by memberId
	const stepsByMember = useMemo(() => {
		const map: Record<string, SwarmTaskStep[]> = {};
		for (const m of members) {
			map[m.id] = [];
		}
		for (const s of steps) {
			if (!map[s.memberId]) map[s.memberId] = [];
			map[s.memberId].push(s);
		}
		return map;
	}, [members, steps]);

	const summary = useMemo(() => {
		const workers = members.filter((m) => m.role !== "lead");
		const running = members.filter((m) => m.status === "running").length;
		const completedWorkers = workers.filter((m) => m.status === "completed").length;
		const errorWorkers = workers.filter((m) => m.status === "error").length;
		const totalPosts = steps.filter((s) => !s.id.startsWith("open-")).length;
		let tone: "running" | "completed" | "error" | "idle" = "idle";
		let label = `${members.length} 个节点`;
		if (running > 0) {
			tone = "running";
			label = workers.length > 0 ? `执行中 · ${completedWorkers}/${workers.length} 完成` : "执行中";
		} else if (errorWorkers > 0) {
			tone = "error";
			label = `${completedWorkers}/${workers.length} 完成 · ${errorWorkers} 出错`;
		} else if (workers.length > 0 && completedWorkers === workers.length) {
			tone = "completed";
			label = `全部完成 · ${completedWorkers}/${workers.length}`;
		} else if (workers.length > 0) {
			tone = "idle";
			label = `已结案 · ${workers.length} 节点`;
		}
		return { tone, label, totalPosts, workerCount: workers.length };
	}, [members, steps]);

	if (!isOpen) return null;

	const showTaskTitle = workflow.title && workflow.title !== "多智能体协同泳道";

	return (
		<aside className="swarm-canvas-panel" role="region" aria-label="多智能体协同看板">
			{/* Header */}
			<div className="swarm-header">
				<div className="swarm-header-title">
					<Users size={15} style={{ color: "var(--text-secondary)" }} />
					<span>协同看板</span>
				</div>

				<div className="swarm-view-switch">
					<button
						type="button"
						className={`swarm-view-tab ${activeTab === "lanes" ? "active" : ""}`}
						onClick={() => setActiveTab("lanes")}
					>
						泳道
					</button>
					<button
						type="button"
						className={`swarm-view-tab ${activeTab === "pipeline" ? "active" : ""}`}
						onClick={() => setActiveTab("pipeline")}
					>
						流程
					</button>
				</div>

				<div className="swarm-header-actions">
					<button
						type="button"
						className="swarm-close-btn"
						title="关闭协同看板"
						aria-label="关闭"
						onClick={onClose}
					>
						<X size={15} />
					</button>
				</div>
			</div>

			{/* Overview Strip */}
			{members.length > 0 && (
				<div className="swarm-overview-strip">
					<div className="swarm-overview-meta">
						<span className={`swarm-overview-pill is-${summary.tone}`}>
							<span className={`swarm-pulse-dot ${summary.tone}`} />
							{summary.label}
						</span>
						<span className="swarm-overview-stat">{summary.totalPosts} 条板报</span>
					</div>
					{showTaskTitle && (
						<div className="swarm-overview-title" title={workflow.title}>
							{workflow.title}
						</div>
					)}
				</div>
			)}

			{/* Pipeline View */}
			{activeTab === "pipeline" && (
				<div className="swarm-pipeline-container">
					<div className="swarm-pipeline-track">
						{steps.length === 0 ? (
							<div className="swarm-empty-state">
								<Sparkles size={20} style={{ color: "var(--text-muted)" }} />
								<p>当前会话还没有协同记录。在输入框发送 `/swarm 你的任务` 即可启动。</p>
							</div>
						) : (
							steps.map((step, idx) => {
								const visual = memberVisual({ name: step.memberId, role: step.role });
								const kindMeta = step.id.startsWith("open-") ? null : postKindMeta(step.postKind);
								const isExpanded = expandedStepId === step.id;
								const hasFullText = Boolean(step.rawText && step.rawText.length > 90);
								return (
									<div key={step.id} className="swarm-pipeline-step-wrapper">
										<div
											className={`swarm-pipeline-node status-${step.status}${hasFullText ? " is-clickable" : ""}`}
											onClick={() => hasFullText && setExpandedStepId(isExpanded ? null : step.id)}
										>
											<div className="swarm-node-top">
												<span className="swarm-node-badge" style={{ backgroundColor: visual.bg, color: visual.color }}>
													<RoleIcon kind={visual.iconKind} size={11} />
													<span>{step.memberId}</span>
												</span>
												{kindMeta && (
													<span className={`swarm-report-badge ${kindMeta.className}`}>
														{kindMeta.label}
													</span>
												)}
												<span className={`swarm-status-pill ${step.status}`}>
													{step.status === "completed" && <Check size={10} />}
													{step.status === "running" && <RefreshCw size={10} className="animate-spin" />}
													{step.status === "failed" && <X size={10} />}
													{step.status === "pending" && <Clock3 size={10} />}
													{STEP_STATUS_LABEL[step.status] ?? step.status}
												</span>
											</div>
											<div className="swarm-node-title">{step.title}</div>
											{!isExpanded && step.description && (
												<div className="swarm-node-desc">{step.description}</div>
											)}
											{isExpanded && step.rawText && (
												<pre className="swarm-report-fulltext">{step.rawText}</pre>
											)}
											{(step.finishedAt || hasFullText) && (
												<div className="swarm-node-footer">
													{step.finishedAt ? (
														<span className="swarm-node-time">{clock(step.finishedAt)}</span>
													) : <span />}
													{hasFullText && (
														<span className="swarm-expand-hint">
															{isExpanded ? "收起" : "展开全文"}
														</span>
													)}
												</div>
											)}
										</div>
										{idx < steps.length - 1 && (
											<div className="swarm-pipeline-arrow">
												<ChevronRight size={14} />
											</div>
										)}
									</div>
								);
							})
						)}
					</div>
				</div>
			)}

			{/* Swimlanes View */}
			{activeTab === "lanes" && (
				<div className="swarm-swimlanes-grid">
					{members.length === 0 ? (
						<div className="swarm-empty-state">
							<Sparkles size={20} style={{ color: "var(--text-muted)" }} />
							<p>当前会话还没有协同节点。在输入框发送 `/swarm 你的任务` 即可启动。</p>
						</div>
					) : (
						members.map((member) => {
							const visual = memberVisual(member);
							const memberSteps = stepsByMember[member.id] || [];
							const isExpandedLane = expandedMemberId === member.id;
							const events = member.live?.events ?? [];
							const recentEvents = events.slice(isExpandedLane ? -20 : -3);
							const allReports = memberSteps.filter((step) => !step.id.startsWith("open-"));
							const visibleReports = isExpandedLane ? allReports : allReports.slice(-2);
							const worktree = worktrees?.[member.name];
							const worktreeDirty = Boolean(worktree && (worktree.dirty > 0 || worktree.ahead > 0));
							const laneNotice = worktreeNotice?.member === member.name ? worktreeNotice : undefined;
							const now = member.status === "running"
								? member.live?.currentTool
									? `${member.live.currentTool.name} · ${member.live.currentTool.detail}`
									: member.live?.streamText ?? member.currentTask
								: undefined;
							const statusLabel = member.role === "lead" && member.status === "completed"
								? "已汇总"
								: SWARM_STATUS_LABEL[member.status] ?? member.status;
							const canStop = Boolean(
								onStopMember
								&& member.role !== "lead"
								&& (member.status === "running" || member.status === "waiting"),
							);
							const hasMoreHistory = allReports.length > 2 || events.length > 3;

							return (
								<div
									key={member.id}
									className={`swarm-lane-column status-${member.status}${isExpandedLane ? " selected" : ""}`}
								>
									{/* Lane Header */}
									<div
										className="swarm-lane-header"
										onClick={() => setExpandedMemberId(isExpandedLane ? null : member.id)}
									>
										<div className="swarm-lane-identity">
											<span
												className="swarm-lane-icon-badge"
												style={{ backgroundColor: visual.bg, color: visual.color }}
											>
												<RoleIcon kind={visual.iconKind} size={13} />
											</span>
											<div className="swarm-lane-info">
												<div className="swarm-lane-name" title={member.name}>{member.name}</div>
												<div className="swarm-lane-role">{visual.label}</div>
											</div>
										</div>

										<div className={`swarm-lane-status is-${member.status}`}>
											<span className={`swarm-pulse-dot ${member.status}`} />
											<span className="swarm-lane-status-text">{statusLabel}</span>
										</div>

										{canStop && (
											<button
												type="button"
												className="swarm-stop-btn"
												title={`停止 ${member.name}`}
												onClick={(event) => {
													event.stopPropagation();
													onStopMember?.(member);
												}}
											>
												<X size={12} />
											</button>
										)}

										{hasMoreHistory && (
											<span className="swarm-lane-chevron" aria-hidden="true">
												{isExpandedLane ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
											</span>
										)}

										{member.retryPaused && (
											<div className="swarm-lane-paused">
												<RotateCcw size={10} />
												<span>连续失败 {member.failures ?? 3} 次，已暂停自动重试</span>
											</div>
										)}

										{now && (
											<div className="swarm-lane-now" title={now}>
												<span className="swarm-lane-now-icon">▶</span>
												<span className="swarm-lane-now-text">{now}</span>
											</div>
										)}
									</div>

									{/* Lane Body */}
									<div className="swarm-lane-body">
										{member.lastError && (member.status === "error" || member.retryPaused) && (
											<div className="swarm-lane-error-box" title={member.lastError}>
												<AlertCircle size={12} />
												<span>{member.lastError}</span>
											</div>
										)}

										{worktree && (
											<div className={`swarm-worktree-bar${worktree.shared ? " is-shared" : ""}`}>
												<span className="swarm-worktree-branch" title={`${worktree.path}\n起点：${worktree.startPoint}`}>
													{worktree.shared ? "共享工作区" : `⎇ ${worktree.branch.replace(/^swarm\//, "")}`}
												</span>
												{!worktree.shared && (
													<span className="swarm-worktree-stat">
														{worktree.dirty > 0
															? `${worktree.dirty} 文件 +${worktree.insertions} −${worktree.deletions}`
															: worktree.ahead > 0 ? `${worktree.ahead} 提交` : "无改动"}
													</span>
												)}
												{worktreeDirty && onAdoptMember && (
													<button
														type="button"
														className="swarm-worktree-btn is-adopt"
														title="把这条泳道的改动合并回原工作区"
														onClick={(event) => { event.stopPropagation(); onAdoptMember(member); }}
													>
														<Check size={10} /> 采纳
													</button>
												)}
												{worktreeDirty && onDiscardMember && (
													<button
														type="button"
														className="swarm-worktree-btn is-discard"
														title="删除这条泳道的 worktree 与分支（改动不保留）"
														onClick={(event) => { event.stopPropagation(); onDiscardMember(member); }}
													>
														<X size={10} /> 丢弃
													</button>
												)}
											</div>
										)}

										{laneNotice && (
											<div className={`swarm-worktree-notice${laneNotice.ok ? "" : " is-error"}`} title={laneNotice.text}>
												{laneNotice.text}
											</div>
										)}

										{recentEvents.length > 0 && (
											<div className="swarm-activity-list">
												{recentEvents.map((event, index) => (
													<div
														key={`${event.at}-${index}`}
														className={`swarm-activity-row kind-${event.kind}${event.isError ? " is-error" : ""}`}
														title={`${event.label}${event.detail ? `\n${event.detail}` : ""}`}
													>
														<span className="swarm-activity-time">{clock(event.at)}</span>
														<span className="swarm-activity-icon">{ACTIVITY_ICON[event.kind] ?? "·"}</span>
														<span className="swarm-activity-text">
															<span className="swarm-activity-label">{event.label}</span>
															{event.detail ? <span className="swarm-activity-detail">{event.detail}</span> : null}
														</span>
														{typeof event.durationMs === "number" ? (
															<span className="swarm-activity-duration">{formatDuration(event.durationMs)}</span>
														) : null}
													</div>
												))}
											</div>
										)}

										{visibleReports.map((step) => {
											const kindMeta = postKindMeta(step.postKind);
											const isStepOpen = expandedStepId === step.id;
											const sizeTag = step.rawText ? formatSize(step.rawText.length) : null;
											const expandable = Boolean(step.rawText && step.rawText.length > 90);
											return (
												<div
													key={step.id}
													className={`swarm-report-card ${kindMeta.className}${isStepOpen ? " is-expanded" : ""}${expandable ? " is-clickable" : ""}`}
													onClick={(e) => {
														if (!expandable) return;
														e.stopPropagation();
														setExpandedStepId(isStepOpen ? null : step.id);
													}}
												>
													<div className="swarm-report-card-head">
														<span className={`swarm-report-badge ${kindMeta.className}`}>
															{kindMeta.label}
														</span>
														<span className="swarm-report-title" title={step.title}>
															{step.title}
														</span>
														{sizeTag && <span className="swarm-report-size">{sizeTag}</span>}
														{expandable && (
															<span className="swarm-report-chevron">
																{isStepOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
															</span>
														)}
													</div>
													{!isStepOpen && step.description && (
														<div className="swarm-report-excerpt">{step.description}</div>
													)}
													{isStepOpen && step.rawText && (
														<pre className="swarm-report-fulltext">{step.rawText}</pre>
													)}
													{step.finishedAt && (
														<div className="swarm-report-meta">
															<span>{clock(step.finishedAt)}</span>
															{expandable && <span>{isStepOpen ? "点击收起" : "点击展开全文"}</span>}
														</div>
													)}
												</div>
											);
										})}

										{recentEvents.length === 0 && visibleReports.length === 0 && !member.lastError && (
											<div className="swarm-lane-empty">
												<span className="swarm-lane-empty-text">等待板报更新…</span>
											</div>
										)}
									</div>
								</div>
							);
						})
					)}
				</div>
			)}
		</aside>
	);
}
