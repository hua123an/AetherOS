import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import {
	Check,
	ChevronDown,
	ChevronRight,
	ListTodo,
	Play,
	Plus,
	RefreshCw,
	Sparkles,
	Target,
	Trash2,
	X,
} from "../../icons.tsx";
import type { PersonalGoalRecord } from "../../../lib/app-types.ts";
import type { TaskDefinition, TaskRun } from "../../../types.ts";
import { desktopApi } from "../../../api.ts";

const GOAL_STATUS_LABELS: Record<PersonalGoalRecord["status"], string> = {
	draft: "草稿",
	active: "进行中",
	blocked: "已阻塞",
	waiting: "等待中",
	completed: "已完成",
	cancelled: "已取消",
	archived: "已归档",
};

type GoalFilter = "active" | "completed" | "all";

export function nextUnacceptedGoalProgress(progress: number, delta: number): number {
	const proposed = Number((progress + delta).toFixed(2));
	return delta > 0 ? Math.max(progress, Math.min(0.99, proposed)) : Math.max(0, proposed);
}

interface GoalsSurfaceProps {
	workspace?: string;
	onStartGoalWork?: (goalTitle: string) => void;
	tasks?: TaskDefinition[];
	taskRuns?: TaskRun[];
	onCreateGoalTask?: (goalId: string) => void;
	onSelectTask?: (taskId: string) => void;
	onClose?: () => void;
}

export function GoalsSurface({
	onStartGoalWork,
	tasks = [],
	taskRuns = [],
	onCreateGoalTask,
	onSelectTask,
}: GoalsSurfaceProps) {
	const [goals, setGoals] = useState<PersonalGoalRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [errorText, setErrorText] = useState<string | null>(null);
	const [filter, setFilter] = useState<GoalFilter>("active");
	const [draftTitle, setDraftTitle] = useState("");
	const [draftDescription, setDraftDescription] = useState("");
	const [draftCriteria, setDraftCriteria] = useState("");
	const [showDetails, setShowDetails] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [updatingGoalId, setUpdatingGoalId] = useState<string | null>(null);
	const [expandedGoalIds, setExpandedGoalIds] = useState<Record<string, boolean>>({});

	const loadGoals = async () => {
		setLoading(true);
		try {
			const res = await desktopApi.listPersonalGoals();
			if (Array.isArray(res?.goals)) {
				setGoals(res.goals);
			}
			setErrorText(null);
		} catch (error) {
			setErrorText(error instanceof Error ? error.message : "加载目标失败");
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void loadGoals();
	}, []);

	const createGoal = async (startWithAi: boolean) => {
		const title = draftTitle.trim();
		if (!title || submitting) return;
		setSubmitting(true);
		setErrorText(null);
		try {
			const criteriaList = draftCriteria
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean);
			const now = new Date().toISOString();
			const record: PersonalGoalRecord = {
				id: `goal-${Date.now()}`,
				title,
				description: draftDescription.trim() || null,
				status: "active",
				priority: 1,
				source: "user",
				progress: 0,
				constraints: [],
				successCriteria: criteriaList,
				createdAt: now,
				updatedAt: now,
			};
			await desktopApi.upsertPersonalGoal(record);
			setDraftTitle("");
			setDraftDescription("");
			setDraftCriteria("");
			setShowDetails(false);
			setFilter("active");
			await loadGoals();
			if (startWithAi && onStartGoalWork) {
				onStartGoalWork(title);
			}
		} catch (error) {
			setErrorText(error instanceof Error ? error.message : "创建目标失败");
		} finally {
			setSubmitting(false);
		}
	};

	const handleToggleComplete = async (goal: PersonalGoalRecord) => {
		setUpdatingGoalId(goal.id);
		setErrorText(null);
		try {
			if (goal.status === "completed") {
				await desktopApi.updatePersonalGoalProgress(goal.id, Math.min(goal.progress, 0.9), "active");
			} else {
				await desktopApi.updatePersonalGoalProgress(goal.id, 1, "completed");
			}
			await loadGoals();
		} catch (error) {
			setErrorText(error instanceof Error ? error.message : "更新目标状态失败");
		} finally {
			setUpdatingGoalId(null);
		}
	};

	const handleStepProgress = async (goal: PersonalGoalRecord, delta: number) => {
		const nextProgress = nextUnacceptedGoalProgress(goal.progress, delta);
		setUpdatingGoalId(goal.id);
		setErrorText(null);
		try {
			await desktopApi.updatePersonalGoalProgress(
				goal.id,
				nextProgress,
				goal.status === "completed" ? "active" : goal.status,
			);
			await loadGoals();
		} catch (error) {
			setErrorText(error instanceof Error ? error.message : "更新进度失败");
		} finally {
			setUpdatingGoalId(null);
		}
	};

	const handleDeleteGoal = async (goal: PersonalGoalRecord) => {
		setUpdatingGoalId(goal.id);
		setErrorText(null);
		try {
			await desktopApi.deletePersonalGoal(goal.id);
			await loadGoals();
		} catch (error) {
			setErrorText(error instanceof Error ? error.message : "删除目标失败");
		} finally {
			setUpdatingGoalId(null);
		}
	};

	const latestRunByTaskId = useMemo(() => {
		const map = new Map<string, TaskRun>();
		for (const run of taskRuns) {
			const previous = map.get(run.taskId);
			if (!previous || Date.parse(run.createdAt) > Date.parse(previous.createdAt)) {
				map.set(run.taskId, run);
			}
		}
		return map;
	}, [taskRuns]);

	const activeGoals = useMemo(
		() => goals.filter((g) => g.status === "active" || g.status === "blocked" || g.status === "waiting" || g.status === "draft"),
		[goals],
	);
	const completedGoals = useMemo(() => goals.filter((g) => g.status === "completed"), [goals]);

	const visibleGoals = useMemo(() => {
		if (filter === "active") return activeGoals;
		if (filter === "completed") return completedGoals;
		return goals;
	}, [filter, activeGoals, completedGoals, goals]);

	const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter" && !event.nativeEvent.isComposing && draftTitle.trim()) {
			event.preventDefault();
			void createGoal(false);
		}
	};

	return (
		<div className="goals-page">
			<div className="goals-container">
				{/* Editorial Header */}
				<header className="goals-header">
					<div className="goals-title-group">
						<h1 className="goals-title">目标</h1>
						<span className="goals-summary">
							{activeGoals.length} 个进行中 · {completedGoals.length} 个已完成
						</span>
					</div>
					<div className="goals-header-controls">
						<div className="goals-segment" role="tablist" aria-label="目标筛选">
							{([
								{ id: "active", label: "进行中", count: activeGoals.length },
								{ id: "completed", label: "已完成", count: completedGoals.length },
								{ id: "all", label: "全部", count: goals.length },
							] as const).map((tab) => (
								<button
									key={tab.id}
									type="button"
									role="tab"
									aria-selected={filter === tab.id}
									className={`goals-segment-btn ${filter === tab.id ? "active" : ""}`}
									onClick={() => setFilter(tab.id)}
								>
									<span>{tab.label}</span>
									{tab.count > 0 && <span className="goals-segment-count">{tab.count}</span>}
								</button>
							))}
						</div>
						<button
							type="button"
							className="goals-icon-btn"
							onClick={() => void loadGoals()}
							disabled={loading}
							title="刷新"
							aria-label="刷新目标列表"
						>
							<RefreshCw size={14} className={loading ? "spin" : undefined} />
						</button>
					</div>
				</header>

				{/* Quick Capture Composer */}
				<section className="goals-capture" aria-label="快速新建目标">
					<div className="goals-capture-row">
						<Plus size={16} className="goals-capture-icon" />
						<input
							type="text"
							className="goals-capture-input"
							placeholder="写下你想推进的目标，回车创建，或直接交给 AI 拆解…"
							value={draftTitle}
							onChange={(e) => setDraftTitle(e.target.value)}
							onKeyDown={onInputKeyDown}
							disabled={submitting}
						/>
						<div className="goals-capture-actions">
							<button
								type="button"
								className="goals-ghost-btn"
								onClick={() => setShowDetails((v) => !v)}
								title="补充说明与验收标准"
							>
								{showDetails ? "收起" : "补充"}
							</button>
							<button
								type="button"
								className="goals-secondary-btn"
								disabled={submitting || !draftTitle.trim()}
								onClick={() => void createGoal(false)}
							>
								创建
							</button>
							{onStartGoalWork && (
								<button
									type="button"
									className="goals-primary-btn"
									disabled={submitting || !draftTitle.trim()}
									onClick={() => void createGoal(true)}
								>
									<Sparkles size={13} />
									<span>AI 拆解推进</span>
								</button>
							)}
						</div>
					</div>
					{showDetails && (
						<div className="goals-capture-details">
							<textarea
								className="goals-capture-textarea"
								rows={2}
								placeholder="背景或期望结果（可选）…"
								value={draftDescription}
								onChange={(e) => setDraftDescription(e.target.value)}
							/>
							<textarea
								className="goals-capture-textarea"
								rows={2}
								placeholder="验收里程碑（每行一条，可选）…"
								value={draftCriteria}
								onChange={(e) => setDraftCriteria(e.target.value)}
							/>
						</div>
					)}
				</section>

				{errorText && (
					<div className="goals-error-banner" role="alert">
						<span>{errorText}</span>
						<button type="button" className="goals-icon-btn" onClick={() => setErrorText(null)} aria-label="关闭提示">
							<X size={13} />
						</button>
					</div>
				)}

				{/* Goals List */}
				{loading && goals.length === 0 ? (
					<div className="surface-skeleton-stack" aria-busy="true" aria-label="加载目标列表">
						<div className="surface-skeleton surface-skeleton-card" style={{ height: 84 }} />
						<div className="surface-skeleton surface-skeleton-card" style={{ height: 84 }} />
					</div>
				) : visibleGoals.length === 0 ? (
					<div className="goals-empty">
						<div className="goals-empty-icon">
							<Target size={22} />
						</div>
						<p className="goals-empty-title">
							{filter === "completed" ? "还没有已完成的目标" : "目前没有进行中的目标"}
						</p>
						<p className="goals-empty-sub">
							在上方输入一句话，直接创建或让 AI 帮你拆解成可执行计划。
						</p>
					</div>
				) : (
					<div className="goals-list">
						{visibleGoals.map((goal) => {
							const pct = Math.round((goal.progress ?? 0) * 100);
							const isCompleted = goal.status === "completed";
							const isBusy = updatingGoalId === goal.id;
							const linkedTasks = tasks.filter((task) => task.goalId === goal.id);
							const hasDetails = Boolean(goal.description || goal.successCriteria.length > 0 || linkedTasks.length > 0);
							const isExpanded = expandedGoalIds[goal.id] ?? (linkedTasks.length > 0 || goal.successCriteria.length > 0);

							return (
								<article
									key={goal.id}
									className={`goal-card ${isCompleted ? "is-completed" : ""}`}
								>
									<div className="goal-card-main">
										<button
											type="button"
											className={`goal-check ${isCompleted ? "checked" : ""}`}
											disabled={isBusy}
											onClick={() => void handleToggleComplete(goal)}
											title={isCompleted ? "重新打开目标" : "标记已完成"}
											aria-label={isCompleted ? `重新打开目标：${goal.title}` : `完成目标：${goal.title}`}
										>
											{isCompleted && <Check size={12} />}
										</button>

										<div className="goal-card-body">
											<div className="goal-card-headline">
												<h3 className="goal-card-title">{goal.title}</h3>
												{goal.status !== "active" && goal.status !== "completed" && (
													<span className={`goal-status-chip is-${goal.status}`}>
														{GOAL_STATUS_LABELS[goal.status]}
													</span>
												)}
											</div>
											{goal.description && (
												<p className="goal-card-desc">{goal.description}</p>
											)}
											<div className="goal-progress-row">
												<div className="goal-progress-track" aria-label={`进度 ${pct}%`}>
													<div className="goal-progress-fill" style={{ width: `${pct}%` }} />
												</div>
												<span className="goal-progress-pct">{pct}%</span>
												{!isCompleted && (
													<span className="goal-progress-steps">
														<button
															type="button"
															className="goal-step-btn"
															disabled={isBusy || pct <= 0}
															onClick={() => void handleStepProgress(goal, -0.1)}
															title="减少 10%"
														>
															-10%
														</button>
														<button
															type="button"
															className="goal-step-btn"
															disabled={isBusy || pct >= 99}
															onClick={() => void handleStepProgress(goal, 0.1)}
															title="推进 10%"
														>
															+10%
														</button>
													</span>
												)}
											</div>
										</div>

										<div className="goal-card-actions">
											{onStartGoalWork && !isCompleted && (
												<button
													type="button"
													className="goal-run-btn"
													onClick={() => onStartGoalWork(goal.title)}
													title="交给 AI / Swarm 推进这个目标"
												>
													<Play size={12} />
													<span>推进</span>
												</button>
											)}
											{onCreateGoalTask && !isCompleted && (
												<button
													type="button"
													className="goals-icon-btn"
													onClick={() => onCreateGoalTask(goal.id)}
													title="新建关联定时任务"
													aria-label="新建关联定时任务"
												>
													<ListTodo size={14} />
												</button>
											)}
											{hasDetails && (
												<button
													type="button"
													className="goals-icon-btn"
													onClick={() =>
														setExpandedGoalIds((prev) => ({ ...prev, [goal.id]: !isExpanded }))
													}
													title={isExpanded ? "收起详情" : "展开详情"}
													aria-label={isExpanded ? "收起详情" : "展开详情"}
												>
													{isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
												</button>
											)}
											<button
												type="button"
												className="goals-icon-btn is-danger"
												disabled={isBusy}
												onClick={() => void handleDeleteGoal(goal)}
												title="删除目标"
												aria-label={`删除目标：${goal.title}`}
											>
												<Trash2 size={14} />
											</button>
										</div>
									</div>

									{isExpanded && (goal.successCriteria.length > 0 || linkedTasks.length > 0) && (
										<div className="goal-card-extra">
											{goal.successCriteria.length > 0 && (
												<ul className="goal-criteria-list">
													{goal.successCriteria.map((item, idx) => (
														<li key={idx} className="goal-criteria-item">
															<span className="goal-criteria-dot" aria-hidden="true" />
															<span>{item}</span>
														</li>
													))}
												</ul>
											)}
											{linkedTasks.length > 0 && (
												<div className="goal-tasks-strip">
													{linkedTasks.map((task) => {
														const run = latestRunByTaskId.get(task.id);
														const tone = run?.status === "succeeded" ? "ok" : run?.status === "failed" ? "danger" : "neutral";
														return (
															<button
																key={task.id}
																type="button"
																className="goal-task-pill"
																onClick={() => onSelectTask?.(task.id)}
															>
																<span className={`goal-task-dot is-${tone}`} />
																<span className="goal-task-name">{task.title}</span>
																{run && <span className="goal-task-status">{run.status}</span>}
															</button>
														);
													})}
												</div>
											)}
										</div>
									)}
								</article>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
