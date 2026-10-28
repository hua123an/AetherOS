import { type FC, useCallback, useEffect, useState } from "react";
import { desktopApi, type AgentBackendStatus } from "../../../../../api";
import {
	capabilitiesFor,
	capabilityChips,
	effectiveBackendId,
	effectiveCapabilities,
	resetBackendCapabilityCache,
	unsupportedLabels,
} from "../../../../../lib/backend-capabilities";
import { Check, Cpu, Terminal } from "../../../../icons";

interface Choice {
	id: "pi" | "codex" | "native";
	title: string;
	subtitle: string;
	detail: string;
	available: (status: AgentBackendStatus) => boolean;
	path: (status: AgentBackendStatus) => string;
}

const CHOICES: Choice[] = [
	{
		id: "pi",
		title: "pi（RPC 底座）",
		subtitle: "常驻进程 · 完整历史 / 取消 / 工具",
		detail:
			"随应用打包的 pi，以 RPC 模式长驻。对话历史存在 pi 自己的 session 文件里，工具与取消由 pi 执行。",
		available: (s) => s.available.pi,
		path: (s) => s.paths.pi ?? "未安装",
	},
	{
		id: "codex",
		title: "codex（app-server 底座）",
		subtitle: "JSON-RPC 线程 · 可打断 · 流式工具输出",
		detail:
			"随应用打包的 codex app-server，通过 unix socket 通信。历史按 thread 保存在隔离的 CODEX_HOME 里。",
		available: (s) => s.available.codex,
		path: (s) => s.paths.codex ?? "未安装",
	},
	{
		id: "native",
		title: "OpenPI 原生循环（Rust）",
		subtitle: "内置执行核心 · 无外部依赖",
		detail: "由 openpi-engine 自己的 agent loop 执行，工具、审查与记忆完全在 OpenPI 内部。",
		available: () => true,
		path: () => "内置",
	},
];

/**
 * Which agent runtime executes a turn. The switch is read by the engine on every
 * prompt, so it applies to the next message — no daemon restart.
 */
export const BackendTab: FC = () => {
	const [status, setStatus] = useState<AgentBackendStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [toast, setToast] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			setStatus(await desktopApi.agentBackendStatus());
		} catch {
			/* daemon offline */
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const flash = (message: string) => {
		setToast(message);
		setTimeout(() => setToast(null), 2600);
	};

	const select = async (id: string) => {
		setBusy(true);
		try {
			setStatus(await desktopApi.agentBackendSet(id));
			// The composer caches the capability answer; a switch invalidates it.
			resetBackendCapabilityCache();
			flash("已切换，下一条指令即生效");
		} catch (err) {
			flash(`切换失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="settings-scroll-wrapper">
			{toast && (
				<div
					style={{
						padding: "10px 16px",
						borderRadius: "8px",
						background: "color-mix(in srgb, var(--accent) 15%, transparent)",
						color: "var(--accent)",
						fontSize: "13px",
						fontWeight: 550,
						display: "flex",
						alignItems: "center",
						gap: "8px",
					}}
				>
					<Check size={14} />
					<span>{toast}</span>
				</div>
			)}

			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon">
							<Cpu size={18} />
						</div>
						<div>
							<strong>执行底座</strong>
							<p>决定由哪套智能体运行时执行指令。两套底座都自带完整工具链与历史。</p>
						</div>
					</div>
				</div>

				<div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "4px 0 8px" }}>
					{CHOICES.map((choice) => {
						const available = status ? choice.available(status) : true;
						const selected = status?.configured === choice.id;
						const effective = status?.effective === choice.id;
						return (
							<button
								key={choice.id}
								type="button"
								disabled={busy || !available}
								onClick={() => void select(choice.id)}
								style={{
									textAlign: "left",
									padding: "14px 16px",
									borderRadius: "10px",
									cursor: available && !busy ? "pointer" : "not-allowed",
									opacity: available ? 1 : 0.55,
									border: `1px solid ${
										selected ? "var(--accent)" : "var(--border)"
									}`,
									background: selected
										? "color-mix(in srgb, var(--accent) 10%, var(--bg-elevated))"
										: "var(--bg-elevated)",
									color: "var(--text)",
									display: "flex",
									gap: "12px",
									alignItems: "flex-start",
								}}
							>
								<div style={{ flex: 1 }}>
									<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
										<strong style={{ fontSize: "14px" }}>{choice.title}</strong>
										{effective && (
											<span
												style={{
													fontSize: "11px",
													padding: "1px 7px",
													borderRadius: "999px",
													background: "color-mix(in srgb, var(--accent) 20%, transparent)",
													color: "var(--accent)",
												}}
											>
												当前生效
											</span>
										)}
										{!available && (
											<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
												未安装
											</span>
										)}
									</div>
									<div style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "2px" }}>
										{choice.subtitle}
									</div>
									<div style={{ fontSize: "12px", color: "var(--text-tertiary)", marginTop: "6px" }}>
										{choice.detail}
									</div>
									{status && (
										<div
											style={{
												display: "flex",
												flexWrap: "wrap",
												gap: "6px",
												marginTop: "8px",
											}}
										>
											{capabilityChips(capabilitiesFor(status, choice.id)).map((chip) => (
												<span
													key={chip.label}
													title={chip.hint}
													style={{
														fontSize: "11px",
														padding: "1px 8px",
														borderRadius: "999px",
														border: `1px solid ${
															chip.supported
																? "var(--border)"
																: "color-mix(in srgb, var(--text-tertiary) 45%, transparent)"
														}`,
														color: chip.supported
															? "var(--text-secondary)"
															: "var(--text-tertiary)",
														textDecoration: chip.supported ? "none" : "line-through",
													}}
												>
													{chip.label}
												</span>
											))}
										</div>
									)}
									<div
										style={{
											fontSize: "11px",
											color: "var(--text-tertiary)",
											marginTop: "6px",
											display: "flex",
											alignItems: "center",
											gap: "6px",
										}}
									>
										<Terminal size={12} />
										<span style={{ fontFamily: "var(--font-mono, monospace)" }}>
											{status ? choice.path(status) : ""}
										</span>
									</div>
								</div>
								{selected && <Check size={16} style={{ color: "var(--accent)" }} />}
							</button>
						);
					})}
				</div>

				{status && unsupportedLabels(effectiveCapabilities(status)).length > 0 && (
					<div
						style={{
							fontSize: "12px",
							color: "var(--text-secondary)",
							padding: "8px 12px",
							borderRadius: "8px",
							background: "var(--bg-muted)",
						}}
					>
						当前生效底座（{effectiveBackendId(status)}）不支持：
						{unsupportedLabels(effectiveCapabilities(status)).join("、")}
						。相关入口已按底座能力禁用，切到支持的底座后立即恢复。
					</div>
				)}

				<div style={{ display: "flex", gap: "8px", alignItems: "center", paddingTop: "4px" }}>
					<button
						type="button"
						disabled={busy}
						onClick={() => void select("auto")}
						style={{
							padding: "7px 14px",
							borderRadius: "8px",
							border: "1px solid var(--border)",
							background: "var(--bg-elevated)",
							color: "var(--text-secondary)",
							cursor: busy ? "not-allowed" : "pointer",
							fontSize: "12px",
						}}
					>
						自动（优先使用已安装的底座）
					</button>
					{status?.configured === "auto" && (
						<span style={{ fontSize: "12px", color: "var(--text-tertiary)" }}>
							当前为自动，实际使用 {status.effective}
						</span>
					)}
				</div>

				{status?.envWins && (
					<div
						style={{
							fontSize: "12px",
							color: "var(--text-secondary)",
							padding: "8px 12px",
							borderRadius: "8px",
							background: "var(--bg-muted)",
						}}
					>
						环境变量 <code>OPENPI_BACKEND={status.envOverride}</code> 优先于这里的设置，切换不会生效。
					</div>
				)}

				<div style={{ fontSize: "12px", color: "var(--text-tertiary)", paddingTop: "6px" }}>
					切换在<strong>下一条指令</strong>生效；已有对话会由新底座接管上下文摘要，不会重复执行历史。
				</div>
			</section>
		</div>
	);
};
