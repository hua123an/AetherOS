import { useEffect, useMemo, useRef, useState } from "react";
import {
	Activity,
	ArrowUp,
	BookOpen,
	Check,
	ChevronRight,
	Clock3,
	Folder,
	GitBranch,
	RefreshCw,
	Sparkles,
	Zap,
} from "../../icons.tsx";
import type {
	AgentInstance,
	GitStatusResult,
	RunningTool,
	TaskRun,
} from "../../../types.ts";
import type { PersonalGoalRecord, View } from "../../../lib/app-types.ts";
import { useAgentOS } from "../../../lib/agent-os.ts";
import { draftStore } from "../../../lib/draft-store";
import { activeTools, goalPercent, projectGoals } from "./now-model";
import "./now-workbench.css";

// Separate from per-chat drafts, including when navigation unmounts Today mid-send.
const TODAY_DRAFT_KEY = "__today_draft__";

interface NowSurfaceProps {
	workspace?: string;
	gitStatus?: GitStatusResult | null;
	gitLoading?: boolean;
	userProfile?: { nickname?: string; avatarEmoji?: string; avatarUrl?: string };
	instances?: AgentInstance[];
	taskRuns?: TaskRun[];
	isStreaming?: boolean;
	runningTools?: RunningTool[];
	onNavigate: (view: View) => void;
	onSendPrompt: (prompt: string) => Promise<void>;
	sending?: boolean;
	onRefreshGit?: () => void;
	onOpenSettings: () => void;
}

function basename(path?: string): string {
	if (!path) return "";
	return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

function DetailText({ text }: { text: string }) {
	if (text.length <= 160) return <p>{text}</p>;
	return (
		<>
			<p>{text.slice(0, 160)}…</p>
			<details className="now-text-detail">
				<summary>查看完整说明</summary>
				<p>{text}</p>
			</details>
		</>
	);
}

function GoalList({
	goals,
	onNavigate,
}: {
	goals: PersonalGoalRecord[];
	onNavigate: (view: View) => void;
}) {
	return (
		<div className="now-goal-list">
			{goals.map((goal) => {
				const percent = goalPercent(goal.progress);
				return (
					<button
						type="button"
						className="now-goal"
						key={goal.id}
						onClick={() => onNavigate("goals")}
					>
						<span className="now-goal-heading">
							<strong>{goal.title}</strong>
							<span>
								{percent === undefined ? "进度未记录" : `${percent}%`}
							</span>
						</span>
						{percent !== undefined && (
							<span
								className="now-meter"
								role="progressbar"
								aria-label={goal.title}
								aria-valuenow={percent}
								aria-valuemin={0}
								aria-valuemax={100}
							>
								<span style={{ width: `${percent}%` }} />
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
}

export function NowSurface({
	workspace,
	gitStatus,
	gitLoading,
	userProfile,
	instances = [],
	taskRuns = [],
	isStreaming = false,
	runningTools = [],
	onNavigate,
	onSendPrompt,
	sending = false,
	onRefreshGit,
	onOpenSettings,
}: NowSurfaceProps) {
	const {
		goals,
		memories,
		openCards,
		activity,
		loading,
		reload,
		executeCard,
		dismissCard,
	} = useAgentOS({
		taskRuns,
	});
	const [draft, setDraft] = useState(
		() => draftStore.getDraft(TODAY_DRAFT_KEY)?.text ?? "",
	);
	const draftRef = useRef(draft);
	const submittingRef = useRef(false);
	const [submitting, setSubmitting] = useState(false);
	const [sendError, setSendError] = useState<string>();
	const [now, setNow] = useState(() => new Date());
	const [busyCardId, setBusyCardId] = useState<string>();
	const [notice, setNotice] = useState<string>();
	const inputRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);

	// 落地页从顶部开始：webview 会恢复上一次的滚动位置，导致首屏看不到状态头。
	useEffect(() => {
		scrollRef.current?.scrollTo({ top: 0 });
	}, []);

	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), 30_000);
		return () => clearInterval(timer);
	}, []);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(undefined), 4200);
		return () => clearTimeout(timer);
	}, [notice]);

	const userName = userProfile?.nickname?.trim() || "用户";
	const hour = now.getHours();
	const greeting =
		hour < 12
			? `早安，${userName}`
			: hour < 18
				? `下午好，${userName}`
				: `晚上好，${userName}`;
	const dateText = useMemo(() => {
		const days = ["日", "一", "二", "三", "四", "五", "六"];
		const mm = String(now.getMonth() + 1).padStart(2, "0");
		const dd = String(now.getDate()).padStart(2, "0");
		return `${mm}月${dd}日 星期${days[now.getDay()]}`;
	}, [now]);

	// ── 世界状态推导（全部来自真实数据） ────────────────────────────────
	const runningInstances = useMemo(
		() =>
			instances.filter(
				(instance) =>
					instance.status === "online" || instance.status === "starting",
			),
		[instances],
	);
	const liveRuns = useMemo(
		() =>
			taskRuns.filter(
				(run) => run.status === "running" || run.status === "queued",
			),
		[taskRuns],
	);
	const liveTools = activeTools(runningTools);
	const isWorking =
		isStreaming ||
		liveTools.length > 0 ||
		liveRuns.some((run) => run.status === "running");

	const changedFiles = gitStatus?.isRepo ? gitStatus.files.length : 0;
	const projectName = basename(workspace) || "未选择工作区";
	const linkedGoals = projectGoals(goals, instances, workspace);
	const linkedIds = new Set(linkedGoals.map((goal) => goal.id));
	const unlinkedGoals = goals.filter((goal) => !linkedIds.has(goal.id));

	const updateDraft = (text: string) => {
		draftRef.current = text;
		setDraft(text);
		// Persist on edit, not effect cleanup: navigation can unmount us mid-send.
		draftStore.setDraft(TODAY_DRAFT_KEY, { text });
	};

	const submitDraft = async (): Promise<void> => {
		const submitted = draftRef.current;
		const text = submitted.trim();
		if (!text || sending || submittingRef.current) return;
		submittingRef.current = true;
		setSubmitting(true);
		setSendError(undefined);
		draftStore.setDraft(TODAY_DRAFT_KEY, { text: submitted });
		try {
			await onSendPrompt(text);
			// A late success must not erase edits made while sending (even after
			// a route change and remount). Failure never writes over newer edits.
			if (draftStore.getDraft(TODAY_DRAFT_KEY)?.text === submitted) {
				draftStore.clearDraft(TODAY_DRAFT_KEY);
				if (draftRef.current === submitted) {
					draftRef.current = "";
					setDraft("");
				}
			}
		} catch (caught) {
			setSendError(
				`发送失败，草稿已保留：${caught instanceof Error ? caught.message : String(caught)}`,
			);
		} finally {
			submittingRef.current = false;
			setSubmitting(false);
		}
	};

	const handleExecuteCard = async (cardId: string) => {
		const card = openCards.find((item) => item.id === cardId);
		if (!card) return;
		setBusyCardId(cardId);
		try {
			const result = await executeCard(card);
			setNotice(
				result.success
					? `已通过统一网关执行：${result.message || card.title}`
					: `执行失败：${result.message || "未返回具体原因"}`,
			);
		} catch (error) {
			setNotice(
				`操作未完成：${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleDismissCard = async (cardId: string) => {
		const card = openCards.find((item) => item.id === cardId);
		if (!card) return;
		setBusyCardId(cardId);
		try {
			const success = await dismissCard(card);
			setNotice(success ? `已忽略：${card.title}` : `忽略失败：${card.title}`);
		} catch (error) {
			setNotice(
				`操作未完成：${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const elapsed = (iso?: string): string => {
		if (!iso) return "";
		const started = new Date(iso).getTime();
		if (Number.isNaN(started)) return "";
		const seconds = Math.max(0, Math.round((now.getTime() - started) / 1000));
		if (seconds < 60) return `${seconds}s`;
		if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
		return `${Math.round(seconds / 3600)}h`;
	};

	return (
		<div className="now-workbench">
			<div className="now-scroll" ref={scrollRef}>
				<main className="now-content" aria-label="今日工作台">
					<header className="now-header">
						<div className="now-greeting">
							<span className="now-eyebrow">今日 · {dateText}</span>
							<h1>{greeting}</h1>
							<p>从手上的项目出发，把重要的事向前推进。</p>
						</div>
						<button
							type="button"
							className="now-icon-button"
							onClick={() => void reload()}
							aria-label="刷新今日状态"
							disabled={loading}
						>
							<RefreshCw size={15} />
							{loading ? "读取中" : "刷新"}
						</button>
					</header>

					<section className="now-focus" aria-labelledby="now-project-title">
						<div className="now-section-heading">
							<span className="now-eyebrow">
								<Folder size={14} />
								当前项目
							</span>
							<button
								className="now-link"
								type="button"
								onClick={() => onNavigate("projects")}
							>
								{workspace ? "切换项目" : "选择项目"}
								<ChevronRight size={13} />
							</button>
						</div>
						<h2 id="now-project-title" title={projectName}>
							{projectName}
						</h2>
						<details className="now-project-location">
							<summary className="now-project-path">
								{workspace || "先选择一个工作区，让助理围绕你的项目协作。"}
							</summary>
							<p>{workspace || "尚未选择工作区"}</p>
						</details>
						<div className="now-project-meta">
							<GitBranch size={13} />
							<span>
								{gitLoading
									? "正在读取 Git 状态…"
									: gitStatus?.isRepo
										? `${gitStatus.branch} · ${changedFiles} 个文件有变更${gitStatus.ahead ? ` · 领先 ${gitStatus.ahead}` : ""}${gitStatus.behind ? ` · 落后 ${gitStatus.behind}` : ""}`
										: gitStatus
											? "当前目录不是 Git 仓库"
											: "Git 状态尚未读取"}
							</span>
							{onRefreshGit && (
								<button
									className="now-link"
									type="button"
									onClick={onRefreshGit}
									aria-label="刷新 Git 状态"
									disabled={gitLoading}
									aria-busy={gitLoading}
								>
									<RefreshCw size={12} />
								</button>
							)}
						</div>
						<div className="now-goals">
							<div className="now-section-heading">
								<h3>项目目标</h3>
								<button
									className="now-link"
									type="button"
									onClick={() => onNavigate("goals")}
								>
									管理目标
									<ChevronRight size={13} />
								</button>
							</div>
							{loading && !linkedGoals.length ? (
								<p className="now-empty">正在读取目标…</p>
							) : linkedGoals.length ? (
								<GoalList goals={linkedGoals} onNavigate={onNavigate} />
							) : (
								<p className="now-empty">
									{workspace
										? "当前项目尚未关联目标。可以查看个人目标，或先告诉我想推进什么。"
										: "选择项目后，这里会显示与项目会话关联的目标。"}
								</p>
							)}
						</div>
						<button
							type="button"
							className="now-primary"
							onClick={() => {
								updateDraft(
									workspace
										? `请结合当前项目 ${workspace} 的真实状态，帮我梳理下一步。先给建议，不执行改动。`
										: "帮我梳理今天最重要的一件事。先问清目标，不执行改动。",
								);
								inputRef.current?.focus();
							}}
						>
							<Sparkles size={14} />
							一起梳理下一步
							<ChevronRight size={14} />
						</button>
						<span className="now-inline-hint">填入下方，确认后再发送</span>
					</section>

					{unlinkedGoals.length > 0 && (
						<details className="now-disclosure">
							<summary>
								其他个人目标{" "}
								<span>{unlinkedGoals.length} · 未关联当前项目</span>
							</summary>
							<GoalList goals={unlinkedGoals} onNavigate={onNavigate} />
						</details>
					)}

					<div className="now-columns">
						<section
							className="now-section"
							aria-labelledby="now-actions-title"
						>
							<div className="now-section-heading">
								<h2 id="now-actions-title">值得你看一眼</h2>
								<span className="now-caption">
									{openCards.length ? `${openCards.length} 项待确认` : "建议"}
								</span>
							</div>
							<p className="now-section-description">
								由真实行动卡片整理，是否执行由你决定。
							</p>
							{loading && !openCards.length ? (
								<p className="now-empty">正在读取建议…</p>
							) : openCards.length ? (
								<div className="now-action-list">
									{openCards.map((card, index) => {
										const row = (
											<article
												className="now-action"
												key={card.id}
												aria-label={card.title}
											>
												<h3 title={card.title}>{card.title}</h3>
												<DetailText text={card.summary} />
												<div className="now-action-buttons">
													<button
														type="button"
														className="now-primary"
														aria-label={`执行建议：${card.title}`}
														disabled={Boolean(busyCardId)}
														onClick={() => void handleExecuteCard(card.id)}
													>
														{busyCardId === card.id ? "处理中…" : "执行建议"}
													</button>
													<button
														type="button"
														className="now-quiet"
														aria-label={`忽略建议：${card.title}`}
														disabled={Boolean(busyCardId)}
														onClick={() => void handleDismissCard(card.id)}
													>
														忽略
													</button>
													<span className="now-caption">{card.actionType}</span>
												</div>
											</article>
										);
										return index < 3 ? row : null;
									})}
									{openCards.length > 3 && (
										<details className="now-disclosure">
											<summary>还有 {openCards.length - 3} 项建议</summary>
											{openCards.slice(3).map((card) => (
												<article className="now-action" key={card.id}>
													<h3 title={card.title}>{card.title}</h3>
													<DetailText text={card.summary} />
													<div className="now-action-buttons">
														<button
															type="button"
															className="now-primary"
															aria-label={`执行建议：${card.title}`}
															disabled={Boolean(busyCardId)}
															onClick={() => void handleExecuteCard(card.id)}
														>
															执行建议
														</button>
														<button
															type="button"
															className="now-quiet"
															aria-label={`忽略建议：${card.title}`}
															disabled={Boolean(busyCardId)}
															onClick={() => void handleDismissCard(card.id)}
														>
															忽略
														</button>
													</div>
												</article>
											))}
										</details>
									)}
								</div>
							) : (
								<div className="now-empty-panel">
									<Check size={18} />
									<p>目前没有待确认的建议</p>
									<span>有新的行动卡片时，会显示在这里。</span>
								</div>
							)}
						</section>

						<section
							className="now-section now-progress"
							aria-labelledby="now-progress-title"
						>
							<div className="now-section-heading">
								<h2 id="now-progress-title">助理进展</h2>
								<button
									type="button"
									className="now-link"
									onClick={() => onNavigate("activity")}
								>
									活动与回执
									<ChevronRight size={13} />
								</button>
							</div>
							<div className="now-status" role="status">
								<span
									className={`now-status-dot${isWorking ? " is-working" : ""}`}
								/>
								<span>
									{isWorking
										? "正在处理"
										: liveRuns.length
											? "有任务排队"
											: openCards.length
												? "等待你的确认"
												: "准备好协作"}
								</span>
							</div>
							<p className="now-section-description">
								{isWorking || liveRuns.length
									? "以下为当前工具和后台任务状态。"
									: "没有正在执行的任务。你可以随时交代下一步。"}
							</p>
							{liveTools.length > 0 && (
								<div className="now-tool-list">
									{liveTools.map((tool) => (
										<span key={tool.toolCallId}>
											<Zap size={12} />
											{tool.toolName} ·{" "}
											{tool.status === "updating" ? "更新中" : "执行中"}
										</span>
									))}
								</div>
							)}
							{isStreaming && !liveTools.length && (
								<p className="now-empty">正在组织回复…</p>
							)}
							{liveRuns.length > 0 && (
								<div className="now-run-list">
									{liveRuns.map((run) => (
										<div key={run.id} className="now-run">
											<Clock3 size={14} />
											<div>
												<strong>任务 {run.taskId}</strong>
												<p>
													{run.status === "queued"
														? "排队中 · 尚未开始"
														: `执行中 · 已运行 ${elapsed(run.startedAt) || "—"}`}{" "}
													·{" "}
													{run.trigger === "scheduled"
														? "定时触发"
														: "手动触发"}
												</p>
											</div>
										</div>
									))}
								</div>
							)}
							{runningInstances.length > 0 && (
								<button
									className="now-session-link now-link"
									type="button"
									onClick={() => onNavigate("projects")}
								>
									<Activity size={13} />
									{runningInstances.length} 个会话在线或启动中 · 不代表正在执行
									<ChevronRight size={13} />
								</button>
							)}
							{activity.length > 0 && (
								<div className="now-recent">
									<h3>最近活动</h3>
									{activity.slice(0, 3).map((item) => (
										<div className="now-receipt" key={item.id}>
											<time>{item.time || "—"}</time>
											<div>
												<strong>{item.label}</strong>
												{item.detail && <DetailText text={item.detail} />}
											</div>
										</div>
									))}
									<button
										type="button"
										className="now-link"
										onClick={() => onNavigate("activity")}
									>
										查看完整活动与执行结果
										<ChevronRight size={13} />
									</button>
								</div>
							)}
						</section>
					</div>
				</main>
			</div>

			<footer className="now-command">
				<div className="now-command-inner">
					{sendError && (
						<div role="alert" id="now-send-error" className="now-error">
							{sendError}
							<button
								className="now-link"
								type="button"
								disabled={sending || submitting}
								onClick={submitDraft}
							>
								重试发送
							</button>
						</div>
					)}
					{notice && (
						<div className="now-notice" role="status">
							<Check size={13} />
							<span>{notice}</span>
							<button
								className="now-link"
								type="button"
								onClick={() => onNavigate("activity")}
							>
								查看回执
							</button>
						</div>
					)}
					<div className="now-input-row">
						<Sparkles size={17} />
						<input
							ref={inputRef}
							type="text"
							aria-label="交代今天要推进的事"
							aria-describedby={sendError ? "now-send-error" : "now-send-hint"}
							value={draft}
							onChange={(event) => updateDraft(event.target.value)}
							onKeyDown={(event) => {
								if (
									event.key === "Enter" &&
									!event.nativeEvent.isComposing &&
									event.keyCode !== 229
								)
									void submitDraft();
							}}
							placeholder={
								workspace
									? `想在 ${projectName} 中推进什么？`
									: "今天，想一起推进什么？"
							}
						/>
						<button
							className="now-send"
							type="button"
							onClick={submitDraft}
							disabled={!draft.trim() || sending || submitting}
							aria-busy={sending || submitting}
							aria-label={sendError ? "重试发送" : "发送指令"}
							title="交给对话面板执行"
						>
							<ArrowUp size={17} />
						</button>
					</div>
					<div className="now-command-meta">
						<span id="now-send-hint">确认发送后，在对话中继续协作</span>
						<nav aria-label="今日快捷导航">
							<button
								type="button"
								className="now-link"
								onClick={() => onNavigate("chat")}
							>
								<BookOpen size={12} />
								打开对话
							</button>
							<button
								type="button"
								className="now-link"
								onClick={() => onNavigate("memory")}
							>
								记忆{memories.length > 0 ? ` · ${memories.length}` : ""}
							</button>
							<button
								type="button"
								className="now-link"
								onClick={onOpenSettings}
							>
								设置
							</button>
						</nav>
					</div>
				</div>
			</footer>
		</div>
	);
}
