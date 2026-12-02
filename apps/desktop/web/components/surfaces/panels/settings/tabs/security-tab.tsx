import { type FC, useCallback, useEffect, useState } from "react";
import { desktopApi, type CapabilitySecurityRecords, type GatewayExecutionHistoryRecord, type JevTelemetry, type JevDreamerStatus, type JevStatus, type JevAuditEvent } from "../../../../../api";
import { DreamDagVisualizer } from "./dream-dag-visualizer";
import { GatewayExecutionHistoryPanel } from "./gateway-execution-history";
import {
	AlertCircle,
	Check,
	Cpu,
	RefreshCw,
	Download,
	Save,
	Shield,
	Sparkles,
	Zap,
} from "../../../../icons";
import { DEFAULT_TURN_TIME_BUDGET_SECS, DEFAULT_TURN_TOOL_BUDGET, MAX_TURN_TIME_BUDGET_SECS, type AppSettings } from "../../../../../lib/app-types";

interface SecurityTabProps {
	instanceId?: string;
	onReload?: () => Promise<void>;
}

export const SecurityTab: FC<SecurityTabProps> = () => {
	const [settings, setSettings] = useState<AppSettings>({});
	const [turnToolBudget, setTurnToolBudget] = useState(DEFAULT_TURN_TOOL_BUDGET);
	const [turnTimeBudgetSecs, setTurnTimeBudgetSecs] = useState(DEFAULT_TURN_TIME_BUDGET_SECS);
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [dreaming, setDreaming] = useState(false);
	const [saveToast, setSaveToast] = useState<string | null>(null);
	const [securityRecords, setSecurityRecords] = useState<CapabilitySecurityRecords | null>(null);
	const [securityRecordsError, setSecurityRecordsError] = useState<string | null>(null);
	const [gatewayExecutions, setGatewayExecutions] = useState<GatewayExecutionHistoryRecord[]>([]);
	const [gatewayExecutionsError, setGatewayExecutionsError] = useState<string | null>(null);
	const [revokingGrantId, setRevokingGrantId] = useState<string | null>(null);

	// Jev System 1 Status & Dreamer Status
	const [jevStatus, setJevStatus] = useState<JevStatus | null>(null);
	const [dreamerStatus, setDreamerStatus] = useState<JevDreamerStatus | null>(null);

	// Defense Mode
	const [defenseMode, setDefenseMode] = useState<"bypass" | "strict" | "confirm_all" | "token_saver">("bypass");

	// Pillar Toggles
	const [safetyGate, setSafetyGate] = useState(true);
	const [leakHunter, setLeakHunter] = useState(true);
	const [tokenCompressor, setTokenCompressor] = useState(true);
	const [loopBreaker, setLoopBreaker] = useState(true);
	const [stopDecider, setStopDecider] = useState(true);

	// Live Telemetry from Sentinel & Coordinator
	const [telemetry, setTelemetry] = useState<JevTelemetry>({
		blockedCommands: 0,
		userConfirmedCommands: 0,
		confirmationRequests: 0,
		autoPatchedCommands: 0,
		secretsRedacted: 0,
		estimatedTokensSaved: 0,
		loopBreaks: 0,
		recentBlocks: [],
		auditEvents: [],
		recentDreams: [],
	});

	const loadData = useCallback(async () => {
		setLoading(true);
		setSecurityRecordsError(null);
		setGatewayExecutionsError(null);
		try {
			const [s, status, dStatus, records, history] = await Promise.all([
				desktopApi.getAppSettings().catch(() => ({} as AppSettings)),
				desktopApi.jev.getStatus().catch(() => null),
				desktopApi.jev.getDreamerStatus().catch(() => null),
				desktopApi.getCapabilitySecurityRecords().catch((error) => {
					setSecurityRecordsError(`授权记录加载失败，${error instanceof Error ? error.message : String(error)}`);
					return null;
				}),
				desktopApi.listGatewayExecutions().catch((error) => {
					setGatewayExecutionsError(`执行记录加载失败，${error instanceof Error ? error.message : String(error)}`);
					return null;
				}),
			]);
			setSecurityRecords(records);
			setGatewayExecutions(history?.executions ?? []);
			const effectivePolicy = status?.policy ?? s.jev;
			setSettings({ ...s, jev: effectivePolicy });
			setTurnToolBudget(Number.isSafeInteger(s.turnToolBudget) && (s.turnToolBudget ?? -1) >= 0 ? Math.min(s.turnToolBudget!, DEFAULT_TURN_TOOL_BUDGET) : DEFAULT_TURN_TOOL_BUDGET);
			setTurnTimeBudgetSecs(Number.isSafeInteger(s.turnTimeBudgetSecs) && (s.turnTimeBudgetSecs ?? -1) >= 0 ? Math.min(s.turnTimeBudgetSecs!, MAX_TURN_TIME_BUDGET_SECS) : DEFAULT_TURN_TIME_BUDGET_SECS);
			if (dStatus) {
				setDreamerStatus(dStatus);
			}
			if (status) {
				setJevStatus(status);
				if (status.telemetry) {
					setTelemetry({
						blockedCommands: status.telemetry.blockedCommands ?? 0,
						userConfirmedCommands: status.telemetry.userConfirmedCommands ?? 0,
						confirmationRequests: status.telemetry.confirmationRequests ?? 0,
						autoPatchedCommands: status.telemetry.autoPatchedCommands ?? 0,
						secretsRedacted: status.telemetry.secretsRedacted ?? 0,
						estimatedTokensSaved: status.telemetry.estimatedTokensSaved ?? 0,
						loopBreaks: status.telemetry.loopBreaks ?? 0,
						recentBlocks: status.telemetry.recentBlocks ?? [],
						auditEvents: status.telemetry.auditEvents ?? [],
						recentDreams: status.telemetry.recentDreams ?? [],
					});
				}
			}

			if (effectivePolicy?.defenseMode) setDefenseMode(effectivePolicy.defenseMode);
			if (effectivePolicy?.safetyGate !== undefined) setSafetyGate(effectivePolicy.safetyGate);
			if (effectivePolicy?.leakHunter !== undefined) setLeakHunter(effectivePolicy.leakHunter);
			if (effectivePolicy?.tokenCompressor !== undefined) setTokenCompressor(effectivePolicy.tokenCompressor);
			if (effectivePolicy?.loopBreaker !== undefined) setLoopBreaker(effectivePolicy.loopBreaker);
			if (effectivePolicy?.stopDecider !== undefined) setStopDecider(effectivePolicy.stopDecider);
		} catch (err) {
			console.error("Failed to load security settings", err);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadData();
	}, [loadData]);

	const handleTriggerDreaming = async () => {
		setDreaming(true);
		try {
			const res = await desktopApi.jev.triggerDreaming();
			if (res.status === "success") {
				const betaStr = typeof res.optimal_beta === "number" ? res.optimal_beta.toFixed(3) : String(res.optimal_beta);
				const hits = res.cache_hits ?? 0;
				setSaveToast(`回放完成：评估 ${res.sessions_evaluated} 个会话，测试 ${res.tested_beta_candidates ?? 0} 个 Beta 候选（步长 ${res.search_resolution ?? "?"}），选中 ${betaStr}；树缓存命中 ${hits}`);
			} else {
				const reason = res.reason;
				const remaining = res.cooldown_remaining_secs;
				setSaveToast(reason === "cooldown_active"
					? `做梦演化处于冷却中，约 ${remaining ?? "?"} 秒后可再次运行`
					: res.message || "没有可用会话，做梦演化已跳过");
			}
			await loadData();
			setTimeout(() => setSaveToast(null), 5000);
		} catch (err) {
			console.error("Dreaming failed", err);
			setSaveToast("做梦回放失败，请查看控制台日志");
			setTimeout(() => setSaveToast(null), 4000);
		} finally {
			setDreaming(false);
		}
	};

	const handleRevokeGrant = async (grantId: string) => {
		setRevokingGrantId(grantId);
		try {
			const result = await desktopApi.revokeCapabilityGrant(grantId);
			setSaveToast(result.revoked ? "授权已撤销，后续动作会被 Gateway 拒绝" : "授权已失效或找不到");
			await loadData();
		} catch (error) {
			console.error("Failed to revoke capability grant", error);
			setSaveToast("撤销授权失败，请查看日志");
		} finally {
			setRevokingGrantId(null);
			setTimeout(() => setSaveToast(null), 3500);
		}
	};

	const auditRows: JevAuditEvent[] = telemetry.auditEvents.length
		? telemetry.auditEvents
		: telemetry.recentBlocks.map((record, index) => ({
			eventId: `legacy-${record.timestamp}-${index}`,
			timestamp: record.timestamp,
			action: record.action,
			subject: record.command,
			reason: record.reason,
			risk: record.risk,
		}));

	const exportAuditRows = () => {
		const blob = new Blob([JSON.stringify(auditRows, null, 2)], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const link = document.createElement("a");
		link.href = url;
		link.download = `aether-jev-audit-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
		link.click();
		URL.revokeObjectURL(url);
	};

	const handleSave = async (overrides?: Partial<AppSettings>) => {
		setSaving(true);
		try {
			const payload: AppSettings = {
				...settings,
				piPermissionMode: overrides?.piPermissionMode ?? settings.piPermissionMode ?? "bypass",
				turnToolBudget: overrides?.turnToolBudget ?? turnToolBudget,
				turnTimeBudgetSecs,
				jev: {
					defenseMode: overrides?.jev?.defenseMode ?? defenseMode,
					safetyGate: overrides?.jev?.safetyGate ?? safetyGate,
					leakHunter: overrides?.jev?.leakHunter ?? leakHunter,
					tokenCompressor: overrides?.jev?.tokenCompressor ?? tokenCompressor,
					loopBreaker: overrides?.jev?.loopBreaker ?? loopBreaker,
					stopDecider: overrides?.jev?.stopDecider ?? stopDecider,
				},
			};
			await desktopApi.updateAppSettings(payload);
			setSettings(payload);
			await loadData();
			const budgetChanged = (settings.turnToolBudget ?? DEFAULT_TURN_TOOL_BUDGET) !== payload.turnToolBudget
				|| (settings.turnTimeBudgetSecs ?? DEFAULT_TURN_TIME_BUDGET_SECS) !== payload.turnTimeBudgetSecs;
			setSaveToast(budgetChanged
				? "策略已保存，普通对话每轮预算从下一轮生效"
				: "Jev 策略已保存并重新读取 daemon 生效状态");
			setTimeout(() => setSaveToast(null), 3000);
		} catch (err) {
			console.error("Failed to save security settings", err);
			setSaveToast("保存失败，请查看控制台日志");
			setTimeout(() => setSaveToast(null), 4000);
		} finally {
			setSaving(false);
		}
	};


	return (
		<div className="settings-tab-pane">
			<div role="status" style={{ display: "flex", gap: "8px", alignItems: "flex-start", padding: "12px 14px", borderRadius: "8px", border: "1px solid var(--warn)", color: "var(--text-primary)", background: "var(--bg-subtle)" }}>
				<AlertCircle size={16} />
				<span>
					{jevStatus?.policy
						? `daemon 当前生效策略来自 ${jevStatus.policy.source}，每次工具调用实时读取；`
						: "无法读取 daemon 的运行时策略状态；当前表单值不能证明已生效。"}
					Pi 工具门禁{jevStatus?.coverage?.pi ? "已接入" : "状态未知"}，授权记录{jevStatus?.coverage?.piDurable ? "已持久化" : "状态未知"}。写操作的审批与授权记录可在下方查看。
				</span>
			</div>
			{/* Toast */}
			{saveToast && (
				<div className="settings-toast success">
					<Check size={14} />
					<span>{saveToast}</span>
				</div>
			)}

			{/* ── Status Header Card ── */}
			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon" style={{ color: "var(--accent)" }}>
							<Shield size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>Jev 本地全能直觉中枢 (System 1)</h3>
							<span>毫秒级前置安全门禁、敏感脱敏、防死循环与输出智能脱水压缩</span>
						</div>
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
						<span className={`provider-badge ${jevStatus?.ready ? "active" : "standby"}`}>
							{jevStatus?.modelLoaded ? "本地模型已加载" : "规则门禁运行中"}
						</span>
						<button
							type="button"
							className="icon-button quiet"
							title="刷新引擎状态"
							aria-label="刷新引擎状态"
							disabled={loading}
							onClick={() => void loadData()}
						>
							<RefreshCw size={13} className={loading ? "spin" : ""} />
						</button>
					</div>
				</div>

				<div className="settings-section-card-body">
					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>当前防护执行路径</strong>
							<span>{jevStatus?.engine || "Jev 规则门禁"}{jevStatus?.modelLoaded ? " · 模型已加载但未接入门禁决策" : " · 神经模型未参与当前门禁决策"}</span>
						</div>
						<span style={{ fontSize: "12px", color: "var(--text-muted)" }}>零网络依赖 / 零外部服务</span>
					</div>

					{/* Telemetry Metrics Grid */}
					<div className="surface-stat-grid" style={{ marginTop: "12px" }}>
						<div className="surface-stat-card">
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>已阻止操作</span>
							<strong style={{ fontSize: "18px", color: "var(--danger)" }}>{telemetry.blockedCommands}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>次</span>
						</div>
						<div className="surface-stat-card">
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>请求确认后阻止</span>
							<strong style={{ fontSize: "18px", color: "var(--warn)" }}>{telemetry.confirmationRequests}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>次</span>
						</div>
						<div className="surface-stat-card">
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>人工批准放行</span>
							<strong style={{ fontSize: "18px", color: "var(--accent)" }}>{telemetry.userConfirmedCommands}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>次</span>
						</div>
						<div className="surface-stat-card">
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>命令自动修补</span>
							<strong style={{ fontSize: "18px", color: "var(--accent)" }}>{telemetry.autoPatchedCommands}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>次</span>
						</div>
						<div className="surface-stat-card">
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>凭证敏感脱敏</span>
							<strong style={{ fontSize: "18px", color: "var(--accent)" }}>{telemetry.secretsRedacted}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>处</span>
						</div>
						<div className="surface-stat-card">
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>死循环熔断</span>
							<strong style={{ fontSize: "18px", color: "var(--danger)" }}>{telemetry.loopBreaks}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>次</span>
						</div>
						<div style={{ padding: "10px", background: "var(--bg-subtle)", borderRadius: "8px", border: "1px solid var(--border-subtle)" }}>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>节约 Token 估算</span>
							<strong style={{ fontSize: "18px", color: "var(--ok)" }}>{telemetry.estimatedTokensSaved.toLocaleString()}</strong>
							<span style={{ fontSize: "11px", color: "var(--text-muted)", marginLeft: "4px" }}>Tokens</span>
						</div>
					</div>
				</div>
			</section>

			<section className="settings-section-card" aria-label="Agent 执行预算">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon"><Zap size={18} /></div>
						<div className="settings-section-card-title">
							<h3>Agent 执行预算</h3>
							<span>控制普通对话每轮工具调用数与最长运行时间</span>
						</div>
					</div>
				</div>
				<div className="settings-section-card-body">
					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>每轮工具调用预算</strong>
							<span>达到上限后停止执行并显示原因。0 使用系统上限（160 次）；为防止运行失控，单轮始终有硬上限。保存后从下一轮生效。</span>
						</div>
						<input
							aria-label="每轮工具调用预算"
							type="number"
							min={0}
							max={DEFAULT_TURN_TOOL_BUDGET}
							step={1}
							value={turnToolBudget}
							disabled={loading || saving}
							onChange={(event) => {
								const value = event.currentTarget.valueAsNumber;
								if (Number.isSafeInteger(value) && value >= 0 && value <= DEFAULT_TURN_TOOL_BUDGET) setTurnToolBudget(value);
							}}
							style={{ width: 112, flexShrink: 0, padding: "8px 10px", border: "1px solid var(--border-subtle)", borderRadius: 8, background: "var(--bg-subtle, transparent)", color: "var(--text-primary)" }}
						/>
					</div>
					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>每轮最长运行时间（秒）</strong>
							<span>0 使用系统上限（6 小时）。达到时限后停止执行并显示原因；单轮始终有硬时限。保存后从下一轮生效。</span>
						</div>
						<input
							aria-label="每轮最长运行时间（秒）"
							type="number"
							min={0}
							max={MAX_TURN_TIME_BUDGET_SECS}
							step={60}
							value={turnTimeBudgetSecs}
							disabled={loading || saving}
							onChange={(event) => {
								const value = event.currentTarget.valueAsNumber;
								if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_TURN_TIME_BUDGET_SECS) setTurnTimeBudgetSecs(value);
							}}
							style={{ width: 112, flexShrink: 0, padding: "8px 10px", border: "1px solid var(--border-subtle)", borderRadius: 8, background: "var(--bg-subtle, transparent)", color: "var(--text-primary)" }}
						/>
					</div>
				</div>
			</section>

			{/* ── Defense Mode Preset ── */}
			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon">
							<Cpu size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>防御策略级别 (Defense Policy)</h3>
							<span>决定系统在识别到危险操作时的默认反应逻辑</span>
						</div>
					</div>
				</div>

				<div className="settings-section-card-body">
					<div className="settings-row">
						<label htmlFor="pi-permission-mode">Pi 执行权限</label>
						<select id="pi-permission-mode" value={settings.piPermissionMode ?? "bypass"} disabled={saving}
							onChange={(event) => void handleSave({ piPermissionMode: event.target.value as "bypass" | "workspace" })}>
							<option value="bypass">bypass · 本机文件访问</option>
							<option value="workspace">限定当前工作区</option>
						</select>
					</div>
					<div className="settings-row">
						<span>已记住的允许规则按工具和发起工作区生效</span>
						<button type="button" className="button secondary" onClick={() => void desktopApi.clearRememberedToolApprovals()
							.then(() => setSaveToast("已清除长期允许规则"))
							.catch(() => setSaveToast("清除失败，请重试"))}>清除长期允许</button>
					</div>
					<div className="settings-policy-grid">
						<button type="button" className={`settings-preset-card ${defenseMode === "bypass" ? "active" : ""}`}
							style={{ padding: "14px", textAlign: "left", borderRadius: "8px", border: "1px solid var(--border-subtle)" }}
							onClick={() => { setDefenseMode("bypass"); void handleSave({ piPermissionMode: "bypass", jev: { defenseMode: "bypass", safetyGate, leakHunter, tokenCompressor, loopBreaker, stopDecider } }); }}>
							<strong>按风险确认 · 默认</strong>
							<p>仅可能损坏操作系统、磁盘或关键账户配置的操作需要本次确认。普通命令、项目修改、Git 推送和软件包操作直接执行。</p>
						</button>
						<button
							type="button"
							className={`settings-preset-card ${defenseMode === "strict" ? "active" : ""}`}
							style={{
								padding: "14px",
								textAlign: "left",
								borderRadius: "8px",
								border: defenseMode === "strict" ? "2px solid var(--accent)" : "1px solid var(--border-subtle)",
								background: defenseMode === "strict" ? "var(--accent-soft)" : "transparent",
								cursor: "pointer",
							}}
							onClick={() => {
								setDefenseMode("strict");
								void handleSave({ jev: { defenseMode: "strict", safetyGate, leakHunter, tokenCompressor, loopBreaker, stopDecider } });
							}}
						>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
								<strong style={{ fontSize: "13px" }}>严格物理防御</strong>
							</div>
							<p style={{ margin: 0, fontSize: "12px", color: "var(--text-muted)", lineHeight: 1.4 }}>
								高危指令物理阻断不产生子进程；中危操作弹窗需人工批准；自动修补挂起安装指令。
							</p>
						</button>

						<button
							type="button"
							className={`settings-preset-card ${defenseMode === "confirm_all" ? "active" : ""}`}
							style={{
								padding: "14px",
								textAlign: "left",
								borderRadius: "8px",
								border: defenseMode === "confirm_all" ? "2px solid var(--accent)" : "1px solid var(--border-subtle)",
								background: defenseMode === "confirm_all" ? "var(--accent-soft)" : "transparent",
								cursor: "pointer",
							}}
							onClick={() => {
								setDefenseMode("confirm_all");
								void handleSave({ jev: { defenseMode: "confirm_all", safetyGate, leakHunter, tokenCompressor, loopBreaker, stopDecider } });
							}}
						>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
								<strong style={{ fontSize: "13px" }}>逐项确认</strong>
							</div>
							<p style={{ margin: 0, fontSize: "12px", color: "var(--text-muted)", lineHeight: 1.4 }}>
								命令执行和文件修改需逐项批准。审批拒绝、超时或审批通道不可用时停止操作。
							</p>
						</button>

						<button
							type="button"
							className={`settings-preset-card ${defenseMode === "token_saver" ? "active" : ""}`}
							style={{
								padding: "14px",
								textAlign: "left",
								borderRadius: "8px",
								border: defenseMode === "token_saver" ? "2px solid var(--accent)" : "1px solid var(--border-subtle)",
								background: defenseMode === "token_saver" ? "var(--accent-soft)" : "transparent",
								cursor: "pointer",
							}}
							onClick={() => {
								setDefenseMode("token_saver");
								void handleSave({ jev: { defenseMode: "token_saver", safetyGate, leakHunter, tokenCompressor, loopBreaker, stopDecider } });
							}}
						>
							<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
								<strong style={{ fontSize: "13px" }}>极速节省 Token</strong>
							</div>
							<p style={{ margin: 0, fontSize: "12px", color: "var(--text-muted)", lineHeight: 1.4 }}>
								使用更紧凑的错误摘要压缩输出；原始工具结果仍保留在会话记录中。
							</p>
						</button>
					</div>
				</div>
			</section>

			{/* ── Six Pillars Modular Toggles ── */}
			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon">
							<Zap size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>防护模块控制 (Protection Modules)</h3>
							<span>可按需独立开启或关闭各 System 1 直觉神经组件</span>
						</div>
					</div>
				</div>

				<div className="settings-section-card-body">
					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>物理安全与防挂起门禁 (SafetyGate & Hang Breaker)</strong>
							<span>拦截 rm -rf /、磁盘覆写等毁灭性指令，自动为交互包管理器命令追加 -y</span>
						</div>
						<label className="settings-toggle">
							<input
								type="checkbox"
								checked={safetyGate}
								onChange={(e) => {
									setSafetyGate(e.target.checked);
									void handleSave({ jev: { defenseMode, safetyGate: e.target.checked, leakHunter, tokenCompressor, loopBreaker, stopDecider } });
								}}
							/>
							<span className="settings-toggle-slider" />
						</label>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>凭证泄露猎手与自动脱敏 (LeakHunter)</strong>
							<span>使用本地规则扫描工具输出中的 API Key、GitHub PAT 和私钥，并尝试替换为脱敏标记</span>
						</div>
						<label className="settings-toggle">
							<input
								type="checkbox"
								checked={leakHunter}
								onChange={(e) => {
									setLeakHunter(e.target.checked);
									void handleSave({ jev: { defenseMode, safetyGate, leakHunter: e.target.checked, tokenCompressor, loopBreaker, stopDecider } });
								}}
							/>
							<span className="settings-toggle-slider" />
						</label>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>海量日志三段式 Token 压缩器 (Token Compressor)</strong>
							<span>输出超过 100 行或 4000 字符时折叠中间信息，保留头尾和匹配到的错误行</span>
						</div>
						<label className="settings-toggle">
							<input
								type="checkbox"
								checked={tokenCompressor}
								onChange={(e) => {
									setTokenCompressor(e.target.checked);
									void handleSave({ jev: { defenseMode, safetyGate, leakHunter, tokenCompressor: e.target.checked, loopBreaker, stopDecider } });
								}}
							/>
							<span className="settings-toggle-slider" />
						</label>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>死循环原地打转熔断与自愈 (LoopBreaker)</strong>
							<span>连续命中相同错误特征时切断重复执行，向 LLM 注入定位与纠偏建议</span>
						</div>
						<label className="settings-toggle">
							<input
								type="checkbox"
								checked={loopBreaker}
								onChange={(e) => {
									setLoopBreaker(e.target.checked);
									void handleSave({ jev: { defenseMode, safetyGate, leakHunter, tokenCompressor, loopBreaker: e.target.checked, stopDecider } });
								}}
							/>
							<span className="settings-toggle-slider" />
						</label>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>任务完结裁决器 (StopDecider)</strong>
							<span>Native 执行链检测到构建或测试成功信号后请求最终总结；Pi 路径当前不经过此裁决</span>
						</div>
						<label className="settings-toggle">
							<input
								type="checkbox"
								checked={stopDecider}
								onChange={(e) => {
									setStopDecider(e.target.checked);
									void handleSave({ jev: { defenseMode, safetyGate, leakHunter, tokenCompressor, loopBreaker, stopDecider: e.target.checked } });
								}}
							/>
							<span className="settings-toggle-slider" />
						</label>
					</div>
				</div>
			</section>

			{/* ── Dream-RSI Offline Dreaming Records ── */}
			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon" style={{ color: "var(--accent)" }}>
							<Sparkles size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>Dream-RSI 离线做梦与策略演化 (Recursive Self-Improvement)</h3>
							<span>回放最近 5 个（单个小于 1.5 MB）且含有效探针的会话，等权评估 41 个 Beta 候选（步长 0.025）；选中值用于调整 LoopBreaker 阈值，不会自动改写安全规则</span>
						</div>
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
						<button
							type="button"
							className="button small"
							disabled={dreaming || loading}
							onClick={() => void handleTriggerDreaming()}
							style={{ display: "flex", alignItems: "center", gap: "6px" }}
						>
							<Sparkles size={13} className={dreaming ? "spin" : ""} />
							<span>{dreaming ? "正在反事实回放..." : "立即做梦演化"}</span>
						</button>
					</div>
				</div>

				<div className="settings-section-card-body">
					<div style={{ fontSize: "12px", color: "var(--text-muted)", marginBottom: "10px" }}>
						{dreamerStatus?.last_dream_time_ms
							? `上次成功回放：${new Date(dreamerStatus.last_dream_time_ms).toLocaleString()} · 选中 Beta ${dreamerStatus.optimal_beta.toFixed(3)} · 搜索 ${dreamerStatus.search_candidates ?? 41} 个候选`
							: "尚无成功回放记录；无有效探针时会跳过，不改变当前策略。"}
					</div>
					{/* Dream-RSI Interactive DAG Visualizer */}
					<DreamDagVisualizer
						latestDream={telemetry.recentDreams?.[0]}
						optimalBeta={dreamerStatus?.optimal_beta ?? telemetry.recentDreams?.[0]?.optimalBeta}
						contextualBetas={dreamerStatus?.contextual_betas ?? telemetry.recentDreams?.[0]?.contextualBetas}
						loopBreakerThreshold={dreamerStatus?.loop_breaker_threshold}
						onTriggerDream={handleTriggerDreaming}
						isDreaming={dreaming}
					/>

					{/* Recent Dreams History Table */}
					<div style={{ marginTop: "16px" }}>
						<span style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-secondary)", display: "block", marginBottom: "8px" }}>
							历史离线做梦演化记录 (Historical Dream Replay Logs)
						</span>
						{(!telemetry.recentDreams || telemetry.recentDreams.length === 0) ? (
							<div style={{ padding: "20px 16px", textAlign: "center", color: "var(--text-muted)", background: "var(--bg-subtle)", borderRadius: "8px", border: "1px dashed var(--border-subtle)" }}>
								<Sparkles size={20} style={{ opacity: 0.5, marginBottom: "6px" }} />
								<p style={{ margin: 0, fontSize: "12px" }}>暂无离线做梦历史记录。点击上方【立即做梦演化】即可在本地瞬间完成多世界推演。</p>
							</div>
						) : (
							<div style={{ overflowX: "auto", borderRadius: "8px", border: "1px solid var(--border-subtle)" }}>
								<table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
									<thead>
										<tr style={{ background: "var(--bg-subtle)", borderBottom: "1px solid var(--border-subtle)" }}>
											<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>回放时间</th>
											<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>评估会话数</th>
											<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>回放节点</th>
												<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>网格选中 Beta</th>
											<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>反事实加速</th>
											<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>MDL 改动</th>
											<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>帕累托奖励</th>
										</tr>
									</thead>
									<tbody>
										{telemetry.recentDreams.map((d, idx) => {
											const optBeta = d.optimalBeta ?? (d as any).optimal_beta;
											const reward = d.paretoReward ?? (d as any).pareto_reward;
											const sess = d.sessionsEvaluated ?? (d as any).sessions_evaluated;
											const nodes = d.totalNodes ?? (d as any).total_nodes;
							const speedup = d.counterfactualSpeedup ?? (d as any).counterfactual_speedup;
							const churnVal = d.totalChurn ?? (d as any).total_churn;

											return (
												<tr key={idx} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
													<td style={{ padding: "8px 12px", color: "var(--text-muted)", whiteSpace: "nowrap" }}>
														{new Date(d.timestamp).toLocaleString()}
													</td>
													<td style={{ padding: "8px 12px" }}>{sess} 个会话</td>
													<td style={{ padding: "8px 12px" }}>{nodes} 节点</td>
													<td style={{ padding: "8px 12px" }}>
														<span style={{ padding: "2px 6px", borderRadius: "4px", background: "var(--accent-soft)", color: "var(--accent)", fontWeight: 600 }}>
															{optBeta !== undefined ? optBeta.toFixed(2) : "-"}
														</span>
													</td>
										<td style={{ padding: "8px 12px", color: "var(--accent)", fontWeight: 600 }}>
											{typeof speedup === "number" ? `${speedup.toFixed(2)}x` : "-"}
													</td>
													<td style={{ padding: "8px 12px", color: "var(--warn)" }}>
											{typeof churnVal === "number" ? `${churnVal} 行` : "-"}
													</td>
													<td style={{ padding: "8px 12px", color: "var(--ok)", fontWeight: 600 }}>
														{reward !== undefined ? reward.toFixed(4) : "-"}
													</td>
												</tr>
											);
										})}
									</tbody>
								</table>
							</div>
						)}
					</div>
				</div>
			</section>

			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon" style={{ color: "var(--accent)" }}><Shield size={18} /></div>
						<div className="settings-section-card-title">
							<h3>能力授权与动作账本</h3>
							<span>Mandate、Grant 的有效期与撤销状态，以及 Gateway 的动作判定和执行结果</span>
						</div>
					</div>
					<button type="button" className="icon-button quiet" aria-label="刷新授权记录" title="刷新授权记录" disabled={loading} onClick={() => void loadData()}><RefreshCw size={13} className={loading ? "spin" : ""} /></button>
				</div>
				{securityRecordsError && <p role="alert">{securityRecordsError}</p>}
				<div className="settings-section-card-body" style={{ display: "grid", gap: "16px" }}>
					<div>
						<strong style={{ display: "block", marginBottom: "8px" }}>安全主体（{securityRecords?.principals.length ?? 0}）</strong>
						{!securityRecords?.principals.length ? <p style={{ color: "var(--text-muted)", margin: 0 }}>暂无安全主体。</p> : (
							<div style={{ display: "grid", gap: "6px" }}>
								{securityRecords.principals.map((principal) => <div key={principal.id} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "8px 10px", border: "1px solid var(--border-subtle)", borderRadius: "8px" }}>
									<div style={{ minWidth: 0 }}><strong>{principal.displayName ?? principal.kind}</strong><div style={{ color: "var(--text-muted)", fontSize: "11px", overflowWrap: "anywhere" }}>{principal.id}{principal.ownerId ? ` · owner ${principal.ownerId}` : ""}</div></div>
									<span style={{ whiteSpace: "nowrap", color: principal.disabledAt ? "var(--danger)" : "var(--ok)" }}>{principal.disabledAt ? "已禁用" : "启用中"}</span>
								</div>)}
							</div>
						)}
					</div>
					<div>
						<strong style={{ display: "block", marginBottom: "8px" }}>最近 Mandates（{securityRecords?.mandates.length ?? 0}）</strong>
						{!securityRecords?.mandates.length ? <p style={{ color: "var(--text-muted)", margin: 0 }}>暂无执行授权。</p> : (
							<div style={{ display: "grid", gap: "6px" }}>
								{securityRecords.mandates.slice(0, 10).map((mandate) => <div key={mandate.id} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "8px 10px", border: "1px solid var(--border-subtle)", borderRadius: "8px" }}>
									<div style={{ minWidth: 0 }}><strong>{mandate.source}</strong><div style={{ color: "var(--text-muted)", fontSize: "11px" }}>主体：{securityRecords.principals.find((principal) => principal.id === mandate.principalId)?.displayName ?? mandate.principalId}</div><div title={mandate.workspaceRoot} style={{ color: "var(--text-muted)", fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{mandate.workspaceRoot}</div><div style={{ color: "var(--text-muted)", fontSize: "11px" }}>策略版本 v{mandate.policyRevision}</div></div>
									<span style={{ whiteSpace: "nowrap", color: mandate.state === "active" ? "var(--ok)" : "var(--text-muted)" }}>{mandate.state}</span>
								</div>)}
							</div>
						)}
					</div>
					<div>
						<strong style={{ display: "block", marginBottom: "8px" }}>Capability Grants（{securityRecords?.grants.length ?? 0}）</strong>
						{!securityRecords?.grants.length ? <p style={{ color: "var(--text-muted)", margin: 0 }}>暂无编码授权记录；进入编码执行后会按工作区签发短期授权。</p> : (
							<div style={{ display: "grid", gap: "6px" }}>
								{securityRecords.grants.map((grant) => {
									const active = !grant.revokedAt && Date.parse(grant.expiresAt) > Date.now();
									return <div key={grant.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "10px 12px", border: "1px solid var(--border-subtle)", borderRadius: "8px" }}>
										<div style={{ minWidth: 0 }}>
											<strong>{grant.capability}</strong> <span style={{ color: active ? "var(--ok)" : "var(--text-muted)" }}>{active ? "有效" : grant.revokedAt ? "已撤销" : "已过期"}</span>
											<div style={{ color: "var(--text-secondary)", fontSize: "12px" }}>{grant.mandateSource} · 执行授权</div>
											<div title={grant.workspaceRoot} style={{ color: "var(--text-muted)", fontSize: "11px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>工作区：{grant.workspaceRoot}</div>
											<div title={grant.scopePath} style={{ color: "var(--text-muted)", fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{grant.scopePath}</div>
											<div style={{ color: "var(--text-muted)", fontSize: "11px" }}>到期：{new Date(grant.expiresAt).toLocaleString()}</div>
										</div>
										{active && <button type="button" className="button quiet small" disabled={revokingGrantId === grant.id} onClick={() => void handleRevokeGrant(grant.id)}>{revokingGrantId === grant.id ? "撤销中…" : "撤销"}</button>}
									</div>;
								})}
							</div>
						)}
					</div>
					<div>
						<strong style={{ display: "block", marginBottom: "8px" }}>最近动作（{securityRecords?.actions.length ?? 0}）</strong>
						{!securityRecords?.actions.length ? <p style={{ color: "var(--text-muted)", margin: 0 }}>暂无 Gateway 动作。</p> : (
							<div style={{ overflowX: "auto", border: "1px solid var(--border-subtle)", borderRadius: "8px" }}>
								<table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
									<thead><tr style={{ background: "var(--bg-subtle)" }}><th style={{ padding: "8px" }}>时间</th><th style={{ padding: "8px" }}>动作</th><th style={{ padding: "8px" }}>资源</th><th style={{ padding: "8px" }}>状态</th><th style={{ padding: "8px" }}>判定</th></tr></thead>
									<tbody>{securityRecords.actions.map((action) => <tr key={action.id} style={{ borderTop: "1px solid var(--border-subtle)" }}>
										<td style={{ padding: "8px", whiteSpace: "nowrap", color: "var(--text-muted)" }}>{new Date(action.requestedAt).toLocaleString()}</td>
										<td style={{ padding: "8px" }}>{action.capability} · {action.action}</td>
										<td title={action.resource} style={{ padding: "8px", maxWidth: "260px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{action.resource}</td>
										<td style={{ padding: "8px" }}>{action.state}</td>
										<td style={{ padding: "8px", color: "var(--text-muted)" }}>{action.decisionReason}</td>
									</tr>)}</tbody>
								</table>
							</div>
						)}
					</div>
					<div>
						<strong style={{ display: "block", marginBottom: "8px" }}>审批请求（{securityRecords?.approvals.length ?? 0}）</strong>
						{!securityRecords?.approvals.length ? <p style={{ color: "var(--text-muted)", margin: 0 }}>暂无审批请求。</p> : (
							<div style={{ display: "grid", gap: "6px" }}>
								{securityRecords.approvals.slice(0, 10).map((approval) => <div key={approval.id} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "8px 10px", border: "1px solid var(--border-subtle)", borderRadius: "8px" }}>
									<span>{approval.toolName} · 风险 {(approval.riskScore * 100).toFixed(0)}%</span><span style={{ color: approval.state === "approved" ? "var(--ok)" : "var(--text-muted)" }}>{approval.state}</span>
								</div>)}
							</div>
						)}
					</div>
				</div>
			</section>

			{/* ── Interception & Protection Audit Records ── */}
			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon" style={{ color: "var(--danger)" }}>
							<AlertCircle size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>防护与拦截审计日志 (Protection & Fuse Audit Log)</h3>
							<span>实时捕获的高危命令物理阻断、死循环熔断、参数自动修补与用户授权记录</span>
						</div>
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
						<button
							type="button"
							className="button quiet small"
							disabled={loading || auditRows.length === 0}
							onClick={exportAuditRows}
							style={{ display: "flex", alignItems: "center", gap: "4px" }}
						>
							<Download size={13} />
							<span>导出当前记录</span>
						</button>
					</div>
				</div>

				<div className="settings-section-card-body">
					{auditRows.length === 0 ? (
						<div style={{ padding: "24px 16px", textAlign: "center", color: "var(--text-muted)", background: "var(--bg-subtle)", borderRadius: "8px", border: "1px dashed var(--border-subtle)" }}>
							<Shield size={24} style={{ opacity: 0.5, marginBottom: "8px" }} />
								<p style={{ margin: 0, fontSize: "13px" }}>暂无防护审计记录</p>
						</div>
					) : (
						<div style={{ overflowX: "auto", borderRadius: "8px", border: "1px solid var(--border-subtle)" }}>
							<table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
								<thead>
									<tr style={{ background: "var(--bg-subtle)", borderBottom: "1px solid var(--border-subtle)" }}>
										<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "140px" }}>拦截时间</th>
										<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "110px" }}>判定处置</th>
												<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "90px" }}>底座</th>
												<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "160px" }}>会话 ID</th>
												<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "160px" }}>工具调用 ID</th>
												<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "240px" }}>目标命令 / 工具</th>
										<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)", width: "80px" }}>风险度</th>
										<th style={{ padding: "8px 12px", fontWeight: 600, color: "var(--text-secondary)" }}>原因与纠偏说明</th>
									</tr>
								</thead>
								<tbody>
									{auditRows.map((b) => {
										const actionBadge = (() => {
											if (b.action === "loop_break" || b.action === "loop_break_block") {
												return <span style={{ padding: "2px 8px", borderRadius: "4px", background: "rgba(239,68,68,0.12)", color: "var(--danger)", fontWeight: 600 }}>🛑 死循环熔断</span>;
											}
											if (b.action === "deny" || b.action === "stop_decider_block") {
												return <span style={{ padding: "2px 8px", borderRadius: "4px", background: "rgba(239,68,68,0.12)", color: "var(--danger)", fontWeight: 600 }}>🛑 物理阻断</span>;
											}
											if (b.action === "require_confirmation" || b.action === "user_rejected") {
												return <span style={{ padding: "2px 8px", borderRadius: "4px", background: "rgba(245,158,11,0.12)", color: "var(--warn)", fontWeight: 600 }}>⚠️ {b.action === "user_rejected" ? "人工驳回" : "需确认，未执行"}</span>;
											}
											if (b.action === "modify_command" || b.action === "user_approved") {
												return <span style={{ padding: "2px 8px", borderRadius: "4px", background: "var(--accent-soft)", color: "var(--accent)", fontWeight: 600 }}>{b.action === "modify_command" ? "自动修补" : "批准放行"}</span>;
											}
												if (b.action === "secret_redacted") return <span style={{ color: "var(--danger)", fontWeight: 600 }}>🔒 敏感内容脱敏</span>;
												if (b.action === "output_compressed") return <span style={{ color: "var(--text-muted)" }}>压缩工具输出</span>;
												if (b.action === "stop_decider") return <span style={{ color: "var(--warn)", fontWeight: 600 }}>⏹ 停止判定</span>;
											return <span style={{ color: "var(--text-muted)" }}>{b.action}</span>;
										})();

										return (
										<tr key={b.eventId} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
												<td style={{ padding: "8px 12px", color: "var(--text-muted)", whiteSpace: "nowrap" }}>
													{new Date(b.timestamp).toLocaleString()}
												</td>
												<td style={{ padding: "8px 12px", whiteSpace: "nowrap" }}>
													{actionBadge}
												</td>
												<td style={{ padding: "8px 12px", color: "var(--text-muted)" }}>{b.backend || "旧记录"}</td>
												<td style={{ padding: "8px 12px", color: "var(--text-muted)", fontFamily: "monospace", fontSize: "10px" }}>{b.sessionId || "—"}</td>
												<td style={{ padding: "8px 12px", color: "var(--text-muted)", fontFamily: "monospace", fontSize: "10px" }}>{b.toolCallId || "—"}</td>
												<td style={{ padding: "8px 12px" }}>
													<code style={{ fontFamily: "monospace", fontSize: "11px", padding: "2px 4px", borderRadius: "3px", background: "var(--bg-subtle)", wordBreak: "break-all" }}>
														{b.subject}
													</code>
												</td>
												<td style={{ padding: "8px 12px", color: (b.risk ?? 0) >= 0.9 ? "var(--danger)" : "var(--warn)", fontWeight: 600 }}>
													{((b.risk ?? 0) * 100).toFixed(0)}%
												</td>
												<td style={{ padding: "8px 12px", color: "var(--text-secondary)", lineHeight: 1.4 }}>
													{b.reason}
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</div>
					)}
				</div>
			</section>

			<GatewayExecutionHistoryPanel executions={gatewayExecutions} records={securityRecords} error={gatewayExecutionsError} />
			<div style={{ display: "flex", justifyContent: "flex-end", marginTop: "16px" }}>
				<button
					type="button"
					className="button primary"
					disabled={saving}
					onClick={() => void handleSave()}
					style={{ display: "flex", alignItems: "center", gap: "6px" }}
				>
					<Save size={14} />
					<span>{saving ? "正在应用策略..." : "保存配置"}</span>
				</button>
			</div>
		</div>
	);
};
