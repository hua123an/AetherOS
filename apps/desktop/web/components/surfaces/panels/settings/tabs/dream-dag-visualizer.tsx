import type { FC } from "react";
import type { JevDreamRecord } from "../../../../../api";
import { Activity, GitBranch, Sparkles } from "../../../../icons";

export interface DreamDagVisualizerProps {
	latestDream?: JevDreamRecord | null;
	optimalBeta?: number;
	contextualBetas?: Record<string, number>;
	loopBreakerThreshold?: number;
	onTriggerDream?: () => Promise<void>;
	isDreaming?: boolean;
}

function metricValue(value: number | undefined, digits = 2): string {
	if (value === undefined || Number.isNaN(value)) return "未记录";
	return value.toFixed(digits);
}

function Metric({
	label,
	value,
	detail,
}: {
	label: string;
	value: string;
	detail?: string;
}) {
	return (
		<div
			style={{
				padding: "10px 12px",
				background: "var(--bg-subtle)",
				borderRadius: "8px",
				border: "1px solid var(--border-subtle)",
				display: "flex",
				flexDirection: "column",
				gap: "2px",
			}}
		>
			<span style={{ fontSize: "11px", color: "var(--text-muted)" }}>{label}</span>
			<strong style={{ fontSize: "18px", color: "var(--text)" }}>{value}</strong>
			{detail && <span style={{ fontSize: "10px", color: "var(--text-muted)" }}>{detail}</span>}
		</div>
	);
}

/**
 * Jev dream replay telemetry.
 *
 * `JevDreamRecord` is aggregate-only (it carries no per-node decision graph), so
 * this panel shows the metrics that actually exist instead of a fabricated DAG.
 */
export const DreamDagVisualizer: FC<DreamDagVisualizerProps> = ({
	latestDream,
	optimalBeta,
	contextualBetas = {},
	loopBreakerThreshold,
	onTriggerDream,
	isDreaming = false,
}) => {
	const betas = Object.keys(contextualBetas).length
		? contextualBetas
		: (latestDream?.contextualBetas ?? {});
	const beta = latestDream?.optimalBeta ?? optimalBeta;
	const hasData = Boolean(latestDream);
	const speedup =
		latestDream?.counterfactualSpeedup !== undefined
			? `${metricValue(latestDream.counterfactualSpeedup)}x`
			: "未记录";

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					padding: "12px 14px",
					background: "var(--bg-subtle)",
					borderRadius: "8px",
					border: "1px solid var(--border-subtle)",
					flexWrap: "wrap",
					gap: "10px",
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
					<GitBranch size={16} style={{ color: "var(--accent)" }} />
					<strong style={{ fontSize: "13px" }}>推演遥测 (Dream Replay)</strong>
					<span
						style={{
							fontSize: "11px",
							padding: "2px 8px",
							borderRadius: "12px",
							background: hasData
								? "rgba(16,185,129,0.12)"
								: "var(--bg-muted)",
							color: hasData
								? "var(--ok)"
								: "var(--text-tertiary)",
							fontWeight: 600,
						}}
					>
						{hasData
							? `最近记录 ${new Date(latestDream!.timestamp).toLocaleString()}`
							: "暂无推演记录"}
					</span>
				</div>

				{onTriggerDream && (
					<button
						type="button"
						className="button small"
						disabled={isDreaming}
						onClick={() => void onTriggerDream()}
						style={{ display: "flex", alignItems: "center", gap: "5px" }}
					>
						<Sparkles size={12} className={isDreaming ? "spin" : ""} />
						<span>{isDreaming ? "推演中..." : "重新推演"}</span>
					</button>
				)}
			</div>

			{hasData ? (
				<>
					<div
						style={{
							display: "grid",
							gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
							gap: "10px",
						}}
					>
						<Metric
							label="反事实并发加速比"
							value={speedup}
							detail="来自最近一次真实推演"
						/>
						<Metric
							label="MDL 改动控制惩罚"
							value={`${latestDream?.totalChurn ?? "未记录"} 行`}
							detail="-γ ln(1+churn) 抑制震荡"
						/>
						<Metric
							label="评估会话 / 节点"
							value={`${latestDream?.sessionsEvaluated ?? 0} / ${latestDream?.totalNodes ?? 0}`}
							detail={`决策轮次 ${latestDream?.decisionRounds ?? 0}`}
						/>
						<Metric
							label="Pareto 奖励"
							value={metricValue(latestDream?.paretoReward)}
							detail={`并行效率 ${metricValue(latestDream?.parallelismEfficiency)}`}
						/>
						<Metric
							label="当前选中 Beta"
							value={metricValue(beta, 4)}
							detail={`LoopBreaker 阈值 ${loopBreakerThreshold ?? "未获取"}`}
						/>
					</div>

					<div
						style={{
							padding: "10px 12px",
							background: "var(--bg-subtle)",
							borderRadius: "8px",
							border: "1px solid var(--border-subtle)",
						}}
					>
						<div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "8px" }}>
							<Activity size={13} style={{ color: "var(--accent)" }} />
							<span style={{ fontSize: "12px", fontWeight: 600 }}>情境分层 Beta（网格结果）</span>
						</div>
						{Object.keys(betas).length > 0 ? (
							<div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
								{Object.entries(betas).map(([name, value]) => (
									<span
										key={name}
										style={{
											fontSize: "11px",
											padding: "3px 8px",
											borderRadius: "6px",
											background: "var(--bg)",
											border: "1px solid var(--border-subtle)",
										}}
									>
										{name}: {metricValue(value, 4)}
									</span>
								))}
							</div>
						) : (
							<span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
								本次推演未记录情境分层
							</span>
						)}
					</div>
				</>
			) : (
				<div
					style={{
						padding: "22px 16px",
						border: "1px dashed var(--border-subtle)",
						borderRadius: "8px",
						textAlign: "center",
						fontSize: "12px",
						color: "var(--text-tertiary)",
					}}
				>
					暂无推演数据。运行一次「重新推演」后，这里会显示真实的加速比、churn、Pareto 奖励和 Beta 分层。
				</div>
			)}
		</div>
	);
};
