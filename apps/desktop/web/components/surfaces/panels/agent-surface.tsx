import { useEffect, useState } from "react";
import type { DesktopSnapshot, SafetyStatus } from "../../../lib/app-types";
import { desktopApi } from "../../../api";
import { SuperagentInbox } from "../workspace/superagent-inbox";
import type { JevStatus } from "../../../api";
import type { SystemTelemetryData } from "../../../types";
import {
	Activity,
	AlertCircle,
	Bot,
	Cpu,
	RefreshCw,
	Shield,
	Terminal,
	Zap,
} from "../../icons.tsx";

interface AgentSurfaceProps {
	safetyStatus?: SafetyStatus | null;
	snapshot?: DesktopSnapshot;
	selectedInstanceId?: string;
	onClose?: () => void;
	onNavigate?: (view: string) => void;
}

function Card({
	title,
	icon,
	children,
}: {
	title: string;
	icon: React.ReactNode;
	children: React.ReactNode;
}) {
	return (
		<div
			style={{
				background: "var(--bg-elevated)",
				border: "1px solid var(--border)",
				borderRadius: "14px",
				boxShadow: "var(--shadow-soft)",
				padding: "18px",
				display: "flex",
				flexDirection: "column",
				gap: "14px",
				minWidth: 0,
			}}
		>
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
				<span
					style={{
						fontSize: "11.5px",
						fontWeight: 700,
						color: "var(--text-tertiary)",
						textTransform: "uppercase",
						letterSpacing: "0.5px",
					}}
				>
					{title}
				</span>
				{icon}
			</div>
			{children}
		</div>
	);
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
	return (
		<div
			style={{
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				gap: 12,
				fontSize: 12.5,
			}}
		>
			<span style={{ color: "var(--text-secondary)" }}>{label}</span>
			<span style={{ color: "var(--text)", fontWeight: 600, textAlign: "right" }}>{value}</span>
		</div>
	);
}

function normalizeSystemTelemetry(value: unknown): SystemTelemetryData | null {
	if (!value || typeof value !== "object") return null;
	const candidate = value as Record<string, unknown>;
	const nested = candidate as Partial<SystemTelemetryData>;
	if (
		nested.cpu &&
		typeof nested.cpu.cores === "number" &&
		Array.isArray(nested.cpu.loadAvg) &&
		nested.memory &&
		typeof nested.memory.usedGb === "number" &&
		typeof nested.memory.totalGb === "number" &&
		typeof nested.memory.usagePercent === "number"
	) {
		return nested as SystemTelemetryData;
	}
	// Older desktop builds returned the flat shape. Keep showing real memory/CPU
	// instead of crashing or pretending telemetry is unavailable.
	if (
		typeof candidate.memoryTotalMb === "number" &&
		typeof candidate.memoryUsedMb === "number"
	) {
		const totalGb = candidate.memoryTotalMb / 1024;
		const usedGb = candidate.memoryUsedMb / 1024;
		return {
			cpu: {
				model: "未提供",
				cores: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0,
				loadAvg: [],
				usagePercent:
					typeof candidate.cpuUsage === "number"
						? candidate.cpuUsage
						: undefined,
			},
			memory: {
				totalGb,
				usedGb,
				freeGb: Math.max(0, totalGb - usedGb),
				usagePercent: totalGb > 0 ? (usedGb / totalGb) * 100 : 0,
			},
		};
	}
	return null;
}

function formatUptime(ms?: number): string {
	if (!ms || ms < 0) return "未知";
	const seconds = Math.floor(ms / 1000);
	const days = Math.floor(seconds / 86400);
	const hours = Math.floor((seconds % 86400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

function ActionButton({
	children,
	onClick,
	disabled,
	active,
}: {
	children: React.ReactNode;
	onClick: () => void;
	disabled?: boolean;
	active?: boolean;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			style={{
				padding: "6px 11px",
				borderRadius: 7,
				border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
				background: active ? "var(--accent-soft)" : "var(--bg)",
				color: active ? "var(--accent)" : "var(--text)",
				fontSize: 12,
				fontWeight: active ? 600 : 500,
				cursor: disabled ? "default" : "pointer",
				opacity: disabled ? 0.55 : 1,
			}}
		>
			{children}
		</button>
	);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Creating a ticket used to live in the chat composer, one row per control.
 * The composer now belongs to the swarm lanes, so admission lives here: one
 * textarea, one workspace path, one profile — a deliberate act, not a toolbar.
 */
function SuperagentTicketComposer({ threadId }: { threadId?: string }) {
	const [text, setText] = useState("");
	const [cwd, setCwd] = useState(() => {
		if (typeof window === "undefined") return "";
		return window.localStorage.getItem("aether.superagent.lastCwd") ?? "";
	});
	const [profileId, setProfileId] = useState<"coding" | "review">("coding");
	const [profiles, setProfiles] = useState<Array<{ id: "coding" | "review"; label: string }>>([
		{ id: "coding", label: "编码实施" },
		{ id: "review", label: "只读审查" },
	]);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<string>();
	const [error, setError] = useState<string>();

	useEffect(() => {
		let alive = true;
		void desktopApi.listSuperagentWorkerProfiles().then(({ profiles: loaded }) => {
			if (alive && Array.isArray(loaded) && loaded.length) setProfiles(loaded.map(({ id, label }) => ({ id, label })));
		}).catch(() => {});
		// Remember the workspace of the last ticket so the form is one click away next time.
		if (!window.localStorage.getItem("aether.superagent.lastCwd")) {
			void desktopApi.listSuperagentTickets().then(({ tickets }) => {
				if (!alive) return;
				const recent = tickets.at(-1);
				const lastCwd = recent?.assignment?.cwd ?? recent?.ticket.cwd;
				if (lastCwd) setCwd(current => current || lastCwd);
			}).catch(() => {});
		}
		return () => { alive = false; };
	}, []);

	const submit = async () => {
		const body = text.trim();
		const workspace = cwd.trim();
		if (!body || !workspace || busy) return;
		setBusy(true);
		setError(undefined);
		setNotice(undefined);
		try {
			const conversationId = threadId && UUID_PATTERN.test(threadId) ? threadId : crypto.randomUUID();
			const result = await desktopApi.superagentSubmit(conversationId, body, workspace, profileId);
			if (!result.accepted || !result.ticket?.id) throw new Error("工单未获得受理确认");
			window.localStorage.setItem("aether.superagent.lastCwd", workspace);
			setText("");
			setNotice(`已创建工单：${result.ticket.title}${result.routeReason ? ` · ${result.routeReason}` : ""}`);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="superagent-new-ticket">
			<textarea
				aria-label="新建 SuperAgent 工单"
				placeholder="描述要交给 SuperAgent 的后台任务：它会在隔离 worktree 里执行并回报。"
				value={text}
				rows={3}
				maxLength={32000}
				onChange={(event) => setText(event.currentTarget.value)}
			/>
			<div className="superagent-new-ticket-row">
				<input
					aria-label="执行工作区路径"
					placeholder="Git 工作区绝对路径"
					value={cwd}
					onChange={(event) => setCwd(event.currentTarget.value)}
				/>
				<select aria-label="Worker Profile" value={profileId} onChange={(event) => setProfileId(event.currentTarget.value as "coding" | "review")}>
					{profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
				</select>
				<button type="button" disabled={busy || !text.trim() || !cwd.trim()} onClick={() => void submit()}>
					{busy ? "提交中…" : "提交工单"}
				</button>
			</div>
			{notice && <p className="superagent-new-ticket-notice" role="status">{notice}</p>}
			{error && <p className="superagent-new-ticket-notice is-error" role="alert">{error}</p>}
		</div>
	);
}

function SuperagentPanel({ threadId }: { threadId?: string }) {
	return <div className="agent-superagent-panel">
		<SuperagentTicketComposer threadId={threadId} />
		<SuperagentInbox defaultOpen />
	</div>;
}

export function AgentSurface({
	safetyStatus: initialSafety,
	snapshot,
	selectedInstanceId,
	onNavigate,
}: AgentSurfaceProps) {
	const [safety, setSafety] = useState<SafetyStatus | null>(initialSafety ?? null);
	const [loading, setLoading] = useState(!initialSafety);
	const [loadError, setLoadError] = useState<string>();
	const [liveSnapshot, setLiveSnapshot] = useState<DesktopSnapshot | undefined>(snapshot);
	const [systemTelemetry, setSystemTelemetry] = useState<SystemTelemetryData | null>(null);
	const [jevStatus, setJevStatus] = useState<JevStatus | null>(null);
	const [actionBusy, setActionBusy] = useState<string>();
	const [actionNotice, setActionNotice] = useState<string>();
	const [actionError, setActionError] = useState<string>();
	// null until the stored setting loads: showing "隔离进程" before the read lands would claim a
	// state the daemon may not be in.
	const [interactiveWorker, setInteractiveWorker] = useState<boolean | null>(null);

	useEffect(() => {
		setLiveSnapshot(snapshot);
	}, [snapshot]);

	useEffect(() => {
		void desktopApi
			.getAppSettings()
			.then((settings) => setInteractiveWorker(settings?.interactiveWorker !== false))
			.catch(() => setInteractiveWorker(null));
	}, []);

	/**
	 * Where chat turns run. Applied by the daemon on the next turn, so it needs no restart — but a
	 * turn already streaming keeps the execution path it started with.
	 */
	const toggleInteractiveWorker = async () => {
		if (interactiveWorker === null || actionBusy) return;
		const next = !interactiveWorker;
		setActionBusy("interactive-worker");
		setActionError(undefined);
		setActionNotice(undefined);
		try {
			await desktopApi.updateAppSettings({ interactiveWorker: next });
			setInteractiveWorker(next);
			setActionNotice(next
				? "对话轮次将在独立进程中执行，下一轮生效。"
				: "对话轮次将在主进程中执行，下一轮生效。");
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setActionBusy(undefined);
		}
	};

	const refreshSafety = async (background = false) => {
		if (!background) setLoading(true);
		setLoadError(undefined);
		try {
			const status = await desktopApi.getSafetyStatus();
			if (!status?.circuitState?.state) throw new Error("安全状态响应为空或不完整");
			setSafety(status);
		} catch (error) {
			// A failed refresh invalidates the old reading: stale healthy data must
			// never look like a current successful health check.
			setSafety(null);
			setLoadError(error instanceof Error ? error.message : String(error));
			console.error("Failed to load safety status:", error);
		} finally {
			if (!background) setLoading(false);
		}
	};

	const toggleGlobalKillSwitch = async () => {
		if (!safety?.constraints || actionBusy) return;
		const enabled = !safety.constraints.globalKillSwitch;
		setActionBusy("kill-switch");
		setActionError(undefined);
		setActionNotice(undefined);
		try {
			const result = await desktopApi.setGlobalKillSwitch(enabled);
			setActionNotice(result.enabled
				? `全局强停已开启，已中止 ${result.abortedActions} 个运行中的 Agent turn。`
				: "全局强停已解除，新执行可以启动。");
			await refreshSafety();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setActionBusy(undefined);
		}
	};

	const refreshSnapshot = async () => {
		try {
			const next = await desktopApi.getSnapshot?.({ includeStopped: true });
			if (next) setLiveSnapshot(next);
		} catch {
			// The runtime card already has a matching "未获取运行快照" state.
		}
	};

	const refreshSystem = async () => {
		try {
			const next = normalizeSystemTelemetry(
				await desktopApi.getSystemTelemetry?.(),
			);
			// Clear the previous reading when the runtime returns an unsupported or
			// incomplete shape; keeping it would present stale resource usage as live.
			setSystemTelemetry(next);
		} catch {
			setSystemTelemetry(null);
		}
	};

	const refreshJev = async () => {
		try {
			const next = await desktopApi.getJevStatus?.();
			if (next) setJevStatus(next);
		} catch {
			// The Jev card shows 未获取 Jev 遥测.
		}
	};

	const refreshAll = async () => {
		await Promise.all([
			refreshSafety(),
			refreshSnapshot(),
			refreshSystem(),
			refreshJev(),
		]);
	};

	const runAction = async (
		key: string,
		action: () => Promise<unknown>,
		success: string | ((result: unknown) => string),
	) => {
		setActionBusy(key);
		setActionNotice(undefined);
		setActionError(undefined);
		try {
			const result = await action();
			setActionNotice(
				typeof success === "function" ? success(result) : success,
			);
			await refreshAll();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setActionBusy(undefined);
		}
	};

	useEffect(() => {
		void refreshAll();
		const timer = setInterval(() => { void refreshSafety(true); }, 5_000);
		return () => clearInterval(timer);
	}, []);

	const circuitState = loading ? "正在读取" : safety?.circuitState?.state ?? "未知";
	const isHealthy = !loading && safety?.circuitState?.state === "healthy";
	const failures = !loading && safety?.circuitState
		? safety.circuitState.state === "healthy"
			? 0
			: "consecutive_failures" in safety.circuitState
				? safety.circuitState.consecutive_failures
				: "未提供"
		: "—";
	const recovery =
		loading || !safety
			? "—"
			: safety.circuitState.state === "recovery"
				? `${safety.circuitState.probe_successes} / ${safety.circuitState.required_successes} 次成功`
				: "未处于恢复阶段";
	const budget = loading ? undefined : safety?.budgetReport;
	const committed = budget
		? budget.personal_used +
			budget.personal_reserved +
			budget.execution_used +
			budget.execution_reserved
		: 0;
	const usageRatio =
		budget && budget.total_limit > 0 ? committed / budget.total_limit : 0;
	const constraints = loading ? undefined : safety?.constraints;
	const instances = liveSnapshot?.instances ?? [];
	const online = instances.filter((instance) => instance.status === "online").length;
	const health = liveSnapshot?.health;
	const tasks = liveSnapshot?.tasks ?? [];
	const runs = liveSnapshot?.runs ?? [];
	const taskActive = tasks.filter((task) => task.status === "active").length;
	const taskPaused = tasks.filter((task) => task.status === "paused").length;
	const runQueued = runs.filter((run) => run.status === "queued").length;
	const runRunning = runs.filter((run) => run.status === "running").length;
	const runSucceeded = runs.filter((run) => run.status === "succeeded").length;
	const runFailed = runs.filter((run) => run.status === "failed").length;
	const codeSessions = instances.filter((instance) => instance.mode === "code").length;
	const chatSessions = instances.filter((instance) => instance.mode !== "code").length;
	const latestActivity = instances
		.map((instance) => instance.lastSeenAt || instance.createdAt)
		.filter((value): value is string => Boolean(value))
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	const ev = jevStatus?.telemetry;
	const cpuSummary = systemTelemetry
		? systemTelemetry.cpu.loadAvg.length > 0
			? `${systemTelemetry.cpu.cores} 核 · load ${systemTelemetry.cpu.loadAvg
					.slice(0, 3)
					.map((value) => value.toFixed(2))
					.join(" / ")}`
			: systemTelemetry.cpu.usagePercent !== undefined
				? `使用率 ${Math.round(systemTelemetry.cpu.usagePercent)}% · ${systemTelemetry.cpu.cores} 核`
				: "未提供"
		: "未提供";

	return (
		<div
			className="agent-surface-container"
			style={{
				display: "flex",
				flexDirection: "column",
				height: "100%",
				padding: "24px 32px",
				background: "var(--bg)",
				color: "var(--text)",
				overflowY: "auto",
				gap: "20px",
			}}
		>
			<div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
				<div>
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<Bot size={20} style={{ color: "var(--accent)" }} />
						<span style={{ fontSize: 20, fontWeight: 700, letterSpacing: "-0.3px" }}>
							Agent 控制中心
						</span>
						<span
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: 5,
								padding: "3px 9px",
								borderRadius: 12,
								fontSize: 11,
								fontWeight: 600,
								background: isHealthy
									? "var(--ok-soft, rgba(16, 185, 129, 0.12))"
									: "var(--warn-soft, rgba(249, 115, 22, 0.12))",
								color: isHealthy
									? "var(--ok, #10b981)"
									: "var(--warn, #d97706)",
								border: `1px solid ${isHealthy ? "var(--ok, #10b981)" : "var(--warn, #d97706)"}`,
							}}
						>
							● {circuitState}
						</span>
					</div>
					<p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-secondary)" }}>
						当前智能体的运行态、安全熔断、资源预算与硬约束
					</p>
				</div>
				<button
					type="button"
					onClick={() => void refreshAll()}
					disabled={loading}
					style={{
						display: "inline-flex",
						alignItems: "center",
						gap: 6,
						padding: "6px 12px",
						borderRadius: 8,
						background: "var(--bg-elevated)",
						border: "1px solid var(--border)",
						color: "var(--text)",
						fontSize: 12,
						cursor: loading ? "default" : "pointer",
					}}
				>
					<RefreshCw size={13} className={loading ? "spin" : ""} />
					<span>刷新状态</span>
				</button>
			</div>

			{loadError && (
				<div role="alert" style={{ color: "var(--warn, #d97706)", fontSize: 12.5 }}>
					安全状态获取失败，当前状态未知：{loadError}。请点击“刷新状态”重试。
				</div>
			)}

			{/* Durable SuperAgent work lives here, not in the composer: the chat composer belongs to
			    the swarm lanes, this page owns background tickets, worker profiles and triggers. */}
			<Card title="SuperAgent 工单" icon={<Zap size={14} color="var(--ok, #10b981)" />}>
				<p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.55 }}>
					脱离对话的后台工单：隔离 worktree 执行、Worker Profile、审批与触发规则。对话里的多智能体协同走「泳道」。
				</p>
				<SuperagentPanel threadId={selectedInstanceId} />
			</Card>

			<Card title="Controls" icon={<Zap size={14} color="var(--accent)" />}>
				<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
					<ActionButton
						disabled={Boolean(actionBusy)}
						onClick={() =>
							void runAction(
								"restart",
								() => desktopApi.restartDaemon(),
								"daemon 已重启",
							)
						}
					>
						重启 daemon
					</ActionButton>
					<ActionButton
						disabled={Boolean(actionBusy)}
						onClick={() =>
							void runAction(
								"stop",
								() => desktopApi.stopDaemon(),
								"daemon 已停止",
							)
						}
					>
						停止 daemon
					</ActionButton>
					<ActionButton
						disabled={Boolean(actionBusy)}
						onClick={() =>
							void runAction(
								"start",
								() => desktopApi.startDaemon(),
								"daemon 已启动",
							)
						}
					>
						启动 daemon
					</ActionButton>
					<ActionButton
						disabled={Boolean(actionBusy)}
						onClick={() =>
							void runAction(
								"prune",
								() => desktopApi.pruneStoppedInstances(),
								(result) => {
									const data = result as { deleted?: number };
									return `已清理 ${data.deleted ?? 0} 条已停止会话`;
								},
							)
						}
					>
						清理已停止会话
					</ActionButton>
					{selectedInstanceId && (
						<ActionButton
							disabled={Boolean(actionBusy)}
							onClick={() =>
								void runAction(
									"abort-session",
									() =>
										desktopApi.abortConversation(
											selectedInstanceId,
											"agent_control_center",
										),
									"已停止当前会话",
								)
							}
						>
							停止当前会话
						</ActionButton>
					)}
					{onNavigate && (
						<ActionButton onClick={() => onNavigate("capabilities")}>
							模型与服务设置
						</ActionButton>
					)}
				</div>

				{actionNotice && (
					<div style={{ fontSize: 12, color: "var(--ok, #10b981)" }}>
						{actionNotice}
					</div>
				)}
				{actionError && (
					<div role="alert" style={{ fontSize: 12, color: "var(--danger, #ef4444)" }}>
						{actionError}
					</div>
				)}
			</Card>

			<div
				style={{
					display: "grid",
					gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
					gap: 16,
				}}
			>
				<Card title="Runtime" icon={<Activity size={14} color="var(--accent)" />}>
					{liveSnapshot ? (
						<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
							<Row
								label="守护进程"
								value={liveSnapshot.daemonRunning ? "运行中" : "已停止"}
							/>
							<Row
								label="会话"
								value={`${instances.length} 条 · ${online} 在线 · ${codeSessions} code / ${chatSessions} chat`}
							/>
							<Row
								label="任务"
								value={`${taskActive} 活跃 · ${taskPaused} 暂停`}
							/>
							<Row
								label="任务运行"
								value={`${runRunning} 运行 · ${runQueued} 排队 · ${runSucceeded} 成功 · ${runFailed} 失败`}
							/>
							<Row
								label="最近活动"
								value={
									latestActivity
										? new Date(latestActivity).toLocaleString()
										: "未提供"
								}
							/>
							<Row
								label="会话索引"
								value={
									health?.sessionsIndexed === undefined
										? "未提供"
										: health.sessionsIndexed
											? "已索引"
											: "未索引"
								}
							/>
							<Row label="版本" value={health?.version ?? "未提供"} />
							<Row
								label="运行时长"
								value={
									health?.uptimeMs === undefined
										? "未提供"
										: formatUptime(health.uptimeMs)
								}
							/>
						</div>
					) : (
						<div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
							未获取运行快照
						</div>
					)}
				</Card>

				<Card title="Reliability" icon={<Shield size={14} color="var(--accent)" />}>
					<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						<Row
							label="熔断器状态"
							value={
								<span style={{ color: isHealthy ? "var(--ok, #10b981)" : "var(--warn, #d97706)" }}>
									{circuitState}
								</span>
							}
						/>
						<Row label="执行失败次数" value={failures} />
						<Row label="探针恢复" value={recovery} />
						<Row
							label="自主执行"
							value={
								safety
									? safety.autonomousActionAllowed
										? "允许"
										: "禁止"
									: "未获取"
							}
						/>
					</div>
				</Card>

				<Card title="Resource Budget" icon={<Cpu size={14} color="var(--accent)" />}>
					<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
						{budget?.period && <small style={{ color: "var(--text-secondary)" }}>每日运行预算 · UTC {budget.period}</small>}
						<div>
							<div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
								<span>个人智能层</span>
								<span style={{ fontFamily: "monospace", color: "var(--text-secondary)" }}>
									{budget?.personal_used?.toLocaleString() ?? "—"} /{" "}
									{budget?.personal_limit === 0 ? "不限" : budget?.personal_limit?.toLocaleString() ?? "—"} tok
								</span>
							</div>
							<div style={{ height: 6, background: "var(--border-subtle)", borderRadius: 3, overflow: "hidden" }}>
								<div
									style={{
										width: `${budget?.personal_limit ? Math.min(100, Math.round((budget.personal_used / budget.personal_limit) * 100)) : 0}%`,
										height: "100%",
										background: "var(--warn, #d97706)",
									}}
								/>
							</div>
						</div>
						<div>
							<div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
								<span>执行核心层</span>
								<span style={{ fontFamily: "monospace", color: "var(--text-secondary)" }}>
									{budget?.execution_used?.toLocaleString() ?? "—"} /{" "}
									{budget?.execution_limit?.toLocaleString() ?? "—"} tok
								</span>
							</div>
							<div style={{ height: 6, background: "var(--border-subtle)", borderRadius: 3, overflow: "hidden" }}>
								<div
									style={{
										width: `${Math.min(100, Math.round(((budget?.execution_used ?? 0) / (budget?.execution_limit || 1)) * 100))}%`,
										height: "100%",
										background: "var(--accent)",
									}}
								/>
							</div>
						</div>
						<Row
							label="剩余 / 使用率"
							value={
								budget
									? budget.total_limit === 0 ? "交互不限" : `${budget.total_remaining.toLocaleString()} tok · ${Math.round(usageRatio * 100)}%${budget.is_critical ? "（警戒）" : ""}`
									: "—"
							}
						/>
					</div>
				</Card>

				<Card title="Constraints" icon={<Terminal size={14} color="var(--accent)" />}>
					{constraints ? (
						<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
							<Row label="超时" value={`${constraints.timeoutMs}ms`} />
							<Row
								label="内存"
								value={
									constraints.memoryLimitMb > 0
										? `${constraints.memoryLimitMb}MB`
										: "未限制"
								}
							/>
							<Row label="重试上限" value={`${constraints.retryBudget} 次`} />
							<Row label="工具轮次" value={constraints.toolCallLimit} />
							<Row label="并发限制" value={constraints.concurrencyLimit} />
							{safety?.workerMemoryBudget && <Row
								label="Worker RSS 预留"
								value={`${Math.ceil(safety.workerMemoryBudget.reservedRssLimitBytes / 1048576).toLocaleString()} / ${Math.ceil(safety.workerMemoryBudget.maxReservedRssBytes / 1048576).toLocaleString()} MiB · ${safety.workerMemoryBudget.activeProcessTrees}/${safety.workerMemoryBudget.maxProcessTrees} 树`}
							/>}
							<Row
								label="对话执行位置"
								value={
									<button
										type="button"
										onClick={() => void toggleInteractiveWorker()}
										disabled={interactiveWorker === null || Boolean(actionBusy)}
										title="独立进程：某一轮崩溃或内存失控不会带走 daemon；主进程内：省掉一次进程往返"
										style={{
											border: "1px solid var(--border)",
											background: "var(--bg-elevated)",
											color: "var(--text)",
											borderRadius: 8,
											padding: "2px 10px",
											fontSize: 12,
											fontWeight: 600,
											cursor: interactiveWorker === null || actionBusy ? "default" : "pointer",
										}}
									>
										{actionBusy === "interactive-worker"
											? "保存中…"
											: interactiveWorker === null
												? "未获取"
												: interactiveWorker ? "独立进程" : "主进程内"}
									</button>
								}
							/>
							<Row
								label="输出上限"
								value={
									constraints.outputLimitBytes > 0
										? `${constraints.outputLimitBytes} bytes`
										: "未限制"
								}
							/>
							<Row label="递归深度" value={`${constraints.recursiveAgentDepth} 层`} />
							<Row
								label="全局熔断"
								value={constraints.globalKillSwitch ? "已开启" : "未开启"}
							/>
							<ActionButton
								onClick={() => { void toggleGlobalKillSwitch(); }}
								disabled={loading || actionBusy !== undefined}
								active={constraints.globalKillSwitch}
							>
								{actionBusy === "kill-switch" ? "正在切换…" : constraints.globalKillSwitch ? "解除全局强停" : "立即停止所有 Agent"}
							</ActionButton>
						</div>
					) : (
						<div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
							未获取安全约束
						</div>
					)}
				</Card>

				<Card title="System" icon={<Cpu size={14} color="var(--accent)" />}>
					{systemTelemetry ? (
						<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
							<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
								<div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
									<span>内存</span>
									<span style={{ fontFamily: "monospace", color: "var(--text-secondary)" }}>
										{systemTelemetry.memory.usedGb.toFixed(1)} /{" "}
										{systemTelemetry.memory.totalGb.toFixed(1)} GB ·{" "}
										{Math.round(systemTelemetry.memory.usagePercent)}%
									</span>
								</div>
								<div style={{ height: 6, background: "var(--border-subtle)", borderRadius: 3, overflow: "hidden" }}>
									<div
										style={{
											width: `${Math.min(100, Math.max(0, systemTelemetry.memory.usagePercent))}%`,
											height: "100%",
											background:
												systemTelemetry.memory.usagePercent >= 85
													? "var(--danger, #ef4444)"
													: "var(--accent)",
										}}
									/>
								</div>
							</div>
							<Row label="CPU" value={cpuSummary} />
							<Row
								label="处理器"
								value={systemTelemetry.cpu.model || "未提供"}
							/>
							{systemTelemetry.disk && (
								<Row
									label="磁盘"
									value={`${systemTelemetry.disk.usedGb.toFixed(0)} / ${systemTelemetry.disk.totalGb.toFixed(0)} GB · ${Math.round(systemTelemetry.disk.usagePercent)}%`}
								/>
							)}
							{systemTelemetry.battery?.hasBattery && (
								<Row
									label="电池"
									value={`${systemTelemetry.battery.percentage ?? "?"}%${systemTelemetry.battery.charging ? " · 充电中" : ""}`}
								/>
							)}
						</div>
					) : (
						<div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
							未获取系统遥测
						</div>
					)}
				</Card>

				<Card title="Jev Guard" icon={<Shield size={14} color="var(--accent)" />}>
					{jevStatus ? (
						<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
							<Row label="状态" value={jevStatus.status} />
							{ev ? (
								<>
									<Row label="拦截命令" value={ev.blockedCommands ?? "未提供"} />
									<Row label="自动修复" value={ev.autoPatchedCommands ?? "未提供"} />
									<Row label="用户确认" value={ev.userConfirmedCommands ?? "未提供"} />
									<Row label="脱敏密钥" value={ev.secretsRedacted ?? "未提供"} />
									<Row label="节省 tokens" value={ev.estimatedTokensSaved ?? "未提供"} />
									<Row label="LoopBreaker" value={`${ev.loopBreaks ?? 0} 次`} />
									<Row
										label="近期拦截 / 推演"
										value={`${ev.recentBlocks?.length ?? 0} / ${ev.recentDreams?.length ?? 0}`}
									/>
								</>
							) : (
								<div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
									未提供 Jev 遥测
								</div>
							)}
						</div>
					) : (
						<div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
							未获取 Jev 状态
						</div>
					)}
				</Card>
			</div>

			<div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, color: "var(--text-tertiary)" }}>
				<AlertCircle size={13} />
				<span>这里只展示实时状态；模型、底座与权限配置在「设置」中修改。</span>
				{onNavigate && (
					<button
						type="button"
						onClick={() => onNavigate("capabilities")}
						style={{
							border: 0,
							background: "transparent",
							color: "var(--accent)",
							cursor: "pointer",
							fontSize: 11.5,
							padding: 0,
						}}
					>
						打开设置
					</button>
				)}
			</div>
		</div>
	);
}
