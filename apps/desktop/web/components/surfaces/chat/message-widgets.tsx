import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	Activity,
	ArrowRight,
	Blocks,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Copy,
	Eye,
	FileCode,
	Layers,
	Lock,
	PanelRight,
	RefreshCw,
	Send,
	Shield,
	Sparkles,
	X,
} from "../../icons";
import { BarChart } from "@/components/ui/notchset/bar-chart";
import { DonutChart } from "@/components/ui/notchset/donut-chart";
import { TextShimmer } from "@/components/ui/notchset/text-shimmer";
import type { BlockingConversationUiRequest } from "../../../lib/app-types";
import type { ConversationUiResponse } from "../../../types";
import {
	type ChartWidgetDatum,
	type ComparisonCardItem,
	type MetricWidgetItem,
	type ParsedFlowchart,
	type ParsedWidgetSpec,
	type StepWidgetItem,
	useMessageInteraction,
} from "../../../lib/message-interactions";

/* ──────────────────────────────────────────────────────────────────────────
 * Helpers
 * ────────────────────────────────────────────────────────────────────────── */

function formatCompactNumber(val: number | string, unit?: string): string {
	if (typeof val === "string") return unit && !val.endsWith(unit) ? `${val} ${unit}` : val;
	const formatted =
		Math.abs(val) >= 1_000_000
			? `${(val / 1_000_000).toFixed(1)}M`
			: Math.abs(val) >= 10_000
				? `${(val / 1_000).toFixed(1)}K`
				: Number.isInteger(val)
					? val.toLocaleString("en-US")
					: val.toFixed(2).replace(/\.?0+$/, "");
	return unit ? `${formatted}${unit.length === 1 ? unit : ` ${unit}`}` : formatted;
}

function MiniSparkline({ series }: { series: number[] }) {
	if (series.length < 2) return null;
	const min = Math.min(...series);
	const max = Math.max(...series);
	const span = Math.max(1e-9, max - min);
	const w = 84;
	const h = 24;
	const points = series.map((v, idx) => {
		const x = 2 + (idx * (w - 4)) / (series.length - 1);
		const y = h - 3 - ((v - min) / span) * (h - 6);
		return [x, y] as const;
	});
	const d = points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
	const last = points[points.length - 1]!;
	return (
		<svg className="mw-sparkline" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
			<path d={d} fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
			<circle cx={last[0]} cy={last[1]} r="2.4" fill="var(--accent)" />
		</svg>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 1. Streaming Placeholder
 * ────────────────────────────────────────────────────────────────────────── */

export function WidgetStreamingPlaceholder({ label = "正在构建交互组件…" }: { label?: string }) {
	return (
		<div className="mw-card mw-skeleton" role="status" aria-live="polite">
			<div className="mw-card-header">
				<span className="mw-badge">
					<Blocks size={11} />
					<span>WIDGET</span>
				</span>
				<span data-notchset>
					<TextShimmer className="text-[12px]">{label}</TextShimmer>
				</span>
			</div>
			<div className="mw-skeleton-bars" aria-hidden="true">
				<span style={{ width: "68%" }} />
				<span style={{ width: "44%" }} />
			</div>
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 2. Metrics KPI Grid Widget
 * ────────────────────────────────────────────────────────────────────────── */

function MetricsWidgetCard({
	title,
	subtitle,
	items,
}: {
	title?: string;
	subtitle?: string;
	items: MetricWidgetItem[];
}) {
	const interaction = useMessageInteraction();
	return (
		<div className="mw-card mw-metrics-card">
			{(title || subtitle) && (
				<div className="mw-card-header">
					<div className="mw-card-title-group">
						<span className="mw-badge">
							<Activity size={11} />
							<span>指标看板</span>
						</span>
						{title && <strong className="mw-card-title">{title}</strong>}
					</div>
					{subtitle && <span className="mw-card-subtitle">{subtitle}</span>}
				</div>
			)}
			<div className="mw-metrics-grid">
				{items.map((item, idx) => {
					const interactive = Boolean(item.prompt && interaction?.onSendPrompt);
					const up = (item.delta ?? 0) >= 0;
					const Tag = interactive ? "button" : "div";
					return (
						<Tag
							key={`${item.label}-${idx}`}
							type={interactive ? "button" : undefined}
							className={`mw-metric-tile ${interactive ? "is-interactive" : ""}`}
							onClick={
								interactive
									? (e) => {
											if (e.altKey || e.shiftKey) interaction?.onPrefillPrompt?.(item.prompt!);
											else interaction?.onSendPrompt?.(item.prompt!);
										}
									: undefined
							}
							title={interactive ? `点击深入分析：${item.prompt}` : undefined}
						>
							<div className="mw-metric-top">
								<span className="mw-metric-label">{item.label}</span>
								{item.delta !== undefined && (
									<span className={`mw-delta-pill ${up ? "up" : "down"}`}>
										{up ? "↑" : "↓"} {Math.abs(item.delta).toFixed(1)}%
									</span>
								)}
							</div>
							<div className="mw-metric-main">
								<span className="mw-metric-value">{formatCompactNumber(item.value, item.unit)}</span>
								{item.series && <MiniSparkline series={item.series} />}
							</div>
							{item.sub && <div className="mw-metric-sub">{item.sub}</div>}
						</Tag>
					);
				})}
			</div>
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 3. Interactive Chart Widget (Bar / Donut / Comparison + Table Toggle)
 * ────────────────────────────────────────────────────────────────────────── */

export function ChartWidgetCard({
	chartType,
	title,
	subtitle,
	unit,
	yMax,
	average = true,
	data,
}: {
	chartType: "bar" | "donut" | "comparison";
	title?: string;
	subtitle?: string;
	unit?: string;
	yMax?: number;
	average?: boolean;
	data: ChartWidgetDatum[];
}) {
	const [mode, setMode] = useState<"chart" | "table">("chart");
	const [sortDesc, setSortDesc] = useState(false);

	const effectiveData = useMemo(() => {
		if (!sortDesc) return data;
		return [...data].sort((a, b) => b.value - a.value);
	}, [data, sortDesc]);

	const maxValue = useMemo(() => {
		if (yMax && yMax > 0) return yMax;
		const peak = effectiveData.reduce((m, d) => (d.value > m ? d.value : m), 0);
		return peak > 0 ? peak * 1.12 : 10;
	}, [effectiveData, yMax]);

	const total = useMemo(() => effectiveData.reduce((acc, d) => acc + d.value, 0), [effectiveData]);

	return (
		<div className="mw-card mw-chart-card">
			<div className="mw-card-header">
				<div className="mw-card-title-group">
					<span className="mw-badge">
						<Activity size={11} />
						<span>{chartType === "donut" ? "占比分布" : chartType === "comparison" ? "横向对比" : "数据图表"}</span>
					</span>
					{title && <strong className="mw-card-title">{title}</strong>}
					{subtitle && <span className="mw-card-subtitle">{subtitle}</span>}
				</div>
				<div className="mw-toolbar">
					<button
						type="button"
						className={`mw-mini-btn ${sortDesc ? "active" : ""}`}
						onClick={() => setSortDesc((v) => !v)}
						title="按数值降序排列"
					>
						排序
					</button>
					<div className="mw-segmented" role="tablist" aria-label="视图切换">
						<button
							type="button"
							role="tab"
							aria-selected={mode === "chart"}
							className={mode === "chart" ? "active" : ""}
							onClick={() => setMode("chart")}
						>
							图表
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={mode === "table"}
							className={mode === "table" ? "active" : ""}
							onClick={() => setMode("table")}
						>
							数据
						</button>
					</div>
				</div>
			</div>

			{mode === "table" ? (
				<div className="mw-chart-table-wrap">
					<table className="mw-chart-table">
						<thead>
							<tr>
								<th>项目</th>
								<th className="num">数值{unit ? ` (${unit})` : ""}</th>
								<th className="num">占比</th>
							</tr>
						</thead>
						<tbody>
							{effectiveData.map((d, idx) => (
								<tr key={`${d.label}-${idx}`}>
									<td>
										<strong>{d.label}</strong>
										{d.sub && <span className="mw-muted-inline"> · {d.sub}</span>}
									</td>
									<td className="num mono">{formatCompactNumber(d.value, unit)}</td>
									<td className="num mono">{total > 0 ? `${((d.value / total) * 100).toFixed(1)}%` : "—"}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : chartType === "comparison" ? (
				<div className="mw-hbar-list">
					{effectiveData.map((d, idx) => {
						const ratio = maxValue > 0 ? Math.max(2, Math.min(100, (d.value / maxValue) * 100)) : 0;
						return (
							<div className="mw-hbar-row" key={`${d.label}-${idx}`}>
								<div className="mw-hbar-meta">
									<span className="mw-hbar-label">{d.label}</span>
									<span className="mw-hbar-val mono">{formatCompactNumber(d.value, unit)}</span>
								</div>
								<div className="mw-hbar-track">
									<div className="mw-hbar-fill" style={{ width: `${ratio}%` }} />
								</div>
							</div>
						);
					})}
				</div>
			) : (
				<div className="mw-notchset-stage" data-notchset>
					{chartType === "donut" ? (
						<DonutChart
							data={effectiveData.map((d) => ({ label: d.label, value: d.value }))}
							unit={unit ?? ""}
							aria-label={title ?? "Donut chart"}
						/>
					) : (
						<BarChart
							data={effectiveData}
							yMax={maxValue}
							unit={unit}
							average={average}
							aria-label={title ?? "Bar chart"}
						/>
					)}
				</div>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 4. Inline Choice / Decision Card
 * ────────────────────────────────────────────────────────────────────────── */

function ChoiceWidgetCard({
	title,
	subtitle,
	multiSelect = false,
	allowCustom = true,
	options,
}: {
	title: string;
	subtitle?: string;
	multiSelect?: boolean;
	allowCustom?: boolean;
	options: Array<{
		id?: string;
		label: string;
		description?: string;
		badge?: string;
		recommended?: boolean;
		prompt?: string;
	}>;
}) {
	const interaction = useMessageInteraction();
	const [selectedIndices, setSelectedIndices] = useState<number[]>([]);
	const [customText, setCustomText] = useState("");
	const [submittedLabel, setSubmittedLabel] = useState<string | null>(null);

	const submitSingle = (index: number, prefillOnly = false) => {
		const opt = options[index];
		if (!opt) return;
		const payload = opt.prompt || `我选择「${opt.label}」，请继续。`;
		if (prefillOnly) {
			interaction?.onPrefillPrompt?.(payload);
			return;
		}
		setSelectedIndices([index]);
		setSubmittedLabel(opt.label);
		interaction?.onSendPrompt?.(payload);
	};

	const toggleMulti = (index: number) => {
		setSelectedIndices((prev) => (prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index]));
	};

	const submitMulti = () => {
		const picked = selectedIndices.map((idx) => options[idx]).filter(Boolean);
		const custom = customText.trim();
		if (picked.length === 0 && !custom) return;
		const labels = picked.map((p) => p!.label);
		if (custom) labels.push(custom);
		const summary = labels.join("、");
		setSubmittedLabel(summary);
		interaction?.onSendPrompt?.(`我的选择：${summary}。请按这个方向继续。`);
	};

	const submitCustom = () => {
		const custom = customText.trim();
		if (!custom) return;
		setSubmittedLabel(custom);
		setCustomText("");
		interaction?.onSendPrompt?.(custom);
	};

	return (
		<div className={`mw-card mw-choice-card ${submittedLabel ? "is-submitted" : ""}`}>
			<div className="mw-card-header">
				<div className="mw-card-title-group">
					<span className="mw-badge accent">
						<Sparkles size={11} />
						<span>{multiSelect ? "多选决策" : "请选择"}</span>
					</span>
					<strong className="mw-card-title">{title}</strong>
				</div>
				{submittedLabel && (
					<button type="button" className="mw-mini-btn" onClick={() => setSubmittedLabel(null)}>
						重选
					</button>
				)}
			</div>
			{subtitle && <p className="mw-choice-subtitle">{subtitle}</p>}

			{submittedLabel ? (
				<div className="mw-choice-settled">
					<CheckCircle2 size={14} className="mw-choice-settled-icon" />
					<span>
						已选择：<strong>{submittedLabel}</strong>
					</span>
				</div>
			) : (
				<>
					<div className="mw-choice-options">
						{options.map((opt, idx) => {
							const isSelected = selectedIndices.includes(idx);
							return (
								<button
									key={`${opt.id ?? opt.label}-${idx}`}
									type="button"
									className={`mw-choice-option ${opt.recommended ? "is-recommended" : ""} ${isSelected ? "is-selected" : ""}`}
									onClick={(e) => {
										if (multiSelect) toggleMulti(idx);
										else submitSingle(idx, e.altKey || e.shiftKey);
									}}
									title={multiSelect ? "点击勾选/取消" : "点击直接发送（按住 Option/Shift 填入输入框）"}
								>
									<span className="mw-choice-index">{multiSelect && isSelected ? <Check size={11} /> : idx + 1}</span>
									<span className="mw-choice-body">
										<span className="mw-choice-label-row">
											<span className="mw-choice-label">{opt.label}</span>
											{opt.recommended && <span className="mw-rec-pill">推荐</span>}
											{opt.badge && <span className="mw-tag-pill">{opt.badge}</span>}
										</span>
										{opt.description && <span className="mw-choice-desc">{opt.description}</span>}
									</span>
									{!multiSelect && <ChevronRight size={14} className="mw-choice-arrow" />}
								</button>
							);
						})}
					</div>

					{(allowCustom || multiSelect) && (
						<div className="mw-choice-footer">
							{allowCustom && (
								<div className="mw-choice-custom-row">
									<input
										type="text"
										className="mw-choice-input"
										value={customText}
										placeholder="输入其他想法或补充说明…"
										onChange={(e) => setCustomText(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing) {
												e.preventDefault();
												if (multiSelect) submitMulti();
												else submitCustom();
											}
										}}
									/>
									{!multiSelect && (
										<button
											type="button"
											className="mw-primary-btn"
											disabled={!customText.trim()}
											onClick={submitCustom}
										>
											<Send size={12} />
											<span>发送</span>
										</button>
									)}
								</div>
							)}
							{multiSelect && (
								<button
									type="button"
									className="mw-primary-btn"
									disabled={selectedIndices.length === 0 && !customText.trim()}
									onClick={submitMulti}
								>
									<Check size={12} />
									<span>确认选择{selectedIndices.length > 0 ? ` (${selectedIndices.length})` : ""}</span>
								</button>
							)}
						</div>
					)}
				</>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 5. Interactive Steps / Roadmap Card
 * ────────────────────────────────────────────────────────────────────────── */

function StepsWidgetCard({
	title,
	subtitle,
	current,
	steps,
}: {
	title?: string;
	subtitle?: string;
	current?: number;
	steps: StepWidgetItem[];
}) {
	const interaction = useMessageInteraction();
	const inferredCurrent = useMemo(() => {
		if (current !== undefined && current >= 0 && current < steps.length) return current;
		const idx = steps.findIndex((s) => s.status === "current");
		return idx >= 0 ? idx : 0;
	}, [current, steps]);
	const [activeIndex, setActiveIndex] = useState(inferredCurrent);
	const activeStep = steps[activeIndex] ?? steps[0];

	return (
		<div className="mw-card mw-steps-card">
			<div className="mw-card-header">
				<div className="mw-card-title-group">
					<span className="mw-badge">
						<Layers size={11} />
						<span>实施路线</span>
					</span>
					{title && <strong className="mw-card-title">{title}</strong>}
				</div>
				{subtitle && <span className="mw-card-subtitle">{subtitle}</span>}
			</div>

			<div className="mw-steps-strip" role="tablist" aria-label={title ?? "步骤"}>
				{steps.map((step, idx) => {
					const status =
						step.status ??
						(idx < inferredCurrent ? "done" : idx === inferredCurrent ? "current" : "upcoming");
					const isActive = idx === activeIndex;
					return (
						<button
							key={`${step.title}-${idx}`}
							type="button"
							role="tab"
							aria-selected={isActive}
							className={`mw-step-pill status-${status} ${isActive ? "is-active" : ""}`}
							onClick={() => setActiveIndex(idx)}
						>
							<span className="mw-step-dot">{status === "done" ? <Check size={10} /> : idx + 1}</span>
							<span className="mw-step-pill-title">{step.title}</span>
						</button>
					);
				})}
			</div>

			{activeStep && (
				<div className="mw-step-detail-panel">
					<div className="mw-step-detail-head">
						<strong>
							{activeIndex + 1}. {activeStep.title}
						</strong>
						{interaction?.onSendPrompt && (
							<button
								type="button"
								className="mw-mini-btn accent"
								onClick={() =>
									interaction.onSendPrompt?.(
										activeStep.prompt || `请开始推进第 ${activeIndex + 1} 步：${activeStep.title}`,
									)
								}
							>
								<span>推进这一步</span>
								<ArrowRight size={11} />
							</button>
						)}
					</div>
					{activeStep.description && <p className="mw-step-desc">{activeStep.description}</p>}
					{activeStep.detail && <p className="mw-step-extra">{activeStep.detail}</p>}
				</div>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 6. Side-by-Side Comparison Cards Widget
 * ────────────────────────────────────────────────────────────────────────── */

function ComparisonCardsWidget({
	title,
	subtitle,
	cards,
}: {
	title?: string;
	subtitle?: string;
	cards: ComparisonCardItem[];
}) {
	const interaction = useMessageInteraction();
	const [pickedIdx, setPickedIdx] = useState<number | null>(null);

	return (
		<div className="mw-card mw-compare-card">
			{(title || subtitle) && (
				<div className="mw-card-header">
					<div className="mw-card-title-group">
						<span className="mw-badge">
							<Layers size={11} />
							<span>方案对比</span>
						</span>
						{title && <strong className="mw-card-title">{title}</strong>}
					</div>
					{subtitle && <span className="mw-card-subtitle">{subtitle}</span>}
				</div>
			)}
			<div className="mw-compare-grid">
				{cards.map((card, idx) => {
					const isPicked = pickedIdx === idx;
					return (
						<div
							key={`${card.title}-${idx}`}
							className={`mw-compare-item ${card.recommended ? "is-recommended" : ""} ${isPicked ? "is-picked" : ""}`}
						>
							<div className="mw-compare-item-head">
								<strong>{card.title}</strong>
								<div className="mw-compare-badges">
									{card.recommended && <span className="mw-rec-pill">推荐</span>}
									{card.badge && <span className="mw-tag-pill">{card.badge}</span>}
								</div>
							</div>
							{card.subtitle && <p className="mw-compare-sub">{card.subtitle}</p>}
							{card.metrics && card.metrics.length > 0 && (
								<div className="mw-compare-metrics">
									{card.metrics.map((m, mi) => (
										<div className="mw-compare-metric" key={`${m.label}-${mi}`}>
											<span>{m.label}</span>
											<strong>{m.value}</strong>
										</div>
									))}
								</div>
							)}
							{card.points && card.points.length > 0 && (
								<ul className="mw-compare-points">
									{card.points.map((pt, pi) => (
										<li key={pi}>{pt}</li>
									))}
								</ul>
							)}
							{interaction?.onSendPrompt && (
								<button
									type="button"
									className={`mw-compare-cta ${card.recommended ? "primary" : ""}`}
									onClick={(e) => {
										const prompt = card.prompt || `采用「${card.title}」，请展开实施。`;
										if (e.altKey || e.shiftKey) {
											interaction.onPrefillPrompt?.(prompt);
										} else {
											setPickedIdx(idx);
											interaction.onSendPrompt?.(prompt);
										}
									}}
								>
									{isPicked ? <Check size={12} /> : <ArrowRight size={12} />}
									<span>{isPicked ? "已选择" : card.actionLabel || "采用此方案"}</span>
								</button>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 7. Sandboxed Inline HTML / SVG Preview Widget
 * ────────────────────────────────────────────────────────────────────────── */

function buildInlineSandboxDoc(rawHtml: string, widgetId: string, isDark: boolean, isSvg: boolean): string {
	const themeVars = isDark
		? `
			--bg: #171b21;
			--bg-elevated: #1b1f25;
			--bg-subtle: #14171b;
			--bg-muted: #21262e;
			--border: rgba(255, 255, 255, 0.1);
			--text: #f3f5f8;
			--text-secondary: #a1aab6;
			--accent: #2dd4bf;
			--accent-soft: rgba(45, 212, 191, 0.14);
			--ok: #2dd4bf;
			--warn: #fbbf24;
			--danger: #f87171;
			color-scheme: dark;
		`
		: `
			--bg: #ffffff;
			--bg-elevated: #ffffff;
			--bg-subtle: #f7f9fb;
			--bg-muted: #f3f5f8;
			--border: rgba(15, 23, 42, 0.1);
			--text: #111827;
			--text-secondary: #4b5563;
			--accent: #0f766e;
			--accent-soft: rgba(15, 118, 110, 0.1);
			--ok: #0f766e;
			--warn: #d97706;
			--danger: #dc2626;
			color-scheme: light;
		`;

	const bridgeScript = `
<script>
(function(){
	var WIDGET_ID = ${JSON.stringify(widgetId)};
	window.aetherSend = function(prompt) {
		if (typeof prompt === "string" && prompt.trim()) {
			window.parent.postMessage({ type: "AETHER_WIDGET_SEND", widgetId: WIDGET_ID, prompt: prompt.trim() }, "*");
		}
	};
	function reportHeight() {
		var h = Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0);
		window.parent.postMessage({ type: "AETHER_WIDGET_HEIGHT", widgetId: WIDGET_ID, height: Math.min(Math.max(h, 80), 620) }, "*");
	}
	window.addEventListener("load", reportHeight);
	if (typeof ResizeObserver !== "undefined") {
		var ro = new ResizeObserver(reportHeight);
		ro.observe(document.documentElement);
		if (document.body) ro.observe(document.body);
	}
	setTimeout(reportHeight, 60);
	setTimeout(reportHeight, 300);
})();
</script>`;

	const hasFullDoc = /<!doctype\s+html|<html[\s>]/i.test(rawHtml);
	if (hasFullDoc) {
		if (/<\/body>/i.test(rawHtml)) {
			return rawHtml.replace(/<\/body>/i, `${bridgeScript}</body>`);
		}
		return `${rawHtml}${bridgeScript}`;
	}

	const bodyContent = isSvg
		? `<div style="display:flex;align-items:center;justify-content:center;width:100%;min-height:100px;">${rawHtml}</div>`
		: rawHtml;

	return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${isDark ? "dark" : "light"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
	:root { ${themeVars} --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; --font-mono: "SF Mono", ui-monospace, Menlo, monospace; }
	* { box-sizing: border-box; }
	html, body {
		margin: 0;
		padding: 14px;
		background: var(--bg);
		color: var(--text);
		font-family: var(--font);
		font-size: 13.5px;
		line-height: 1.55;
		overflow-x: auto;
	}
	button {
		font: inherit;
		cursor: pointer;
	}
	svg { max-width: 100%; height: auto; }
</style>
</head>
<body>
${bodyContent}
${bridgeScript}
</body>
</html>`;
}

export function HtmlSandboxWidget({
	html,
	title,
	lang = "html",
	initialHeight = 220,
	defaultView = "preview",
}: {
	html: string;
	title?: string;
	lang?: string;
	initialHeight?: number;
	defaultView?: "preview" | "code";
}) {
	const widgetId = useId();
	const interaction = useMessageInteraction();
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const [view, setView] = useState<"preview" | "code">(defaultView);
	const [copied, setCopied] = useState(false);
	const [reloadTick, setReloadTick] = useState(0);
	const [height, setHeight] = useState(Math.min(Math.max(initialHeight, 120), 560));
	const [isDark, setIsDark] = useState(false);

	useEffect(() => {
		if (typeof document === "undefined") return;
		const syncTheme = () => {
			setIsDark(document.documentElement.getAttribute("data-theme") === "dark");
		};
		syncTheme();
		const observer = new MutationObserver(syncTheme);
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const onMessage = (event: MessageEvent) => {
			if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
			const data = event.data as Record<string, unknown> | null;
			if (!data || data.widgetId !== widgetId) return;
			if (data.type === "AETHER_WIDGET_HEIGHT" && typeof data.height === "number" && Number.isFinite(data.height)) {
				setHeight(Math.min(Math.max(Math.ceil(data.height) + 4, 96), 620));
			} else if (data.type === "AETHER_WIDGET_SEND" && typeof data.prompt === "string") {
				interaction?.onSendPrompt?.(data.prompt);
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [widgetId, interaction]);

	const isSvg = lang.toLowerCase() === "svg";
	const srcDoc = useMemo(() => buildInlineSandboxDoc(html, widgetId, isDark, isSvg), [html, widgetId, isDark, isSvg]);

	const handleCopy = () => {
		void navigator.clipboard.writeText(html).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};

	return (
		<div className="mw-card mw-html-card">
			<div className="mw-card-header">
				<div className="mw-card-title-group">
					<span className="mw-badge accent">
						<Eye size={11} />
						<span>{isSvg ? "SVG 预览" : "交互预览"}</span>
					</span>
					{title && <strong className="mw-card-title">{title}</strong>}
				</div>
				<div className="mw-toolbar">
					<div className="mw-segmented" role="tablist" aria-label="预览或源码">
						<button
							type="button"
							role="tab"
							aria-selected={view === "preview"}
							className={view === "preview" ? "active" : ""}
							onClick={() => setView("preview")}
						>
							预览
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={view === "code"}
							className={view === "code" ? "active" : ""}
							onClick={() => setView("code")}
						>
							源码
						</button>
					</div>
					{view === "preview" && (
						<button
							type="button"
							className="mw-mini-btn"
							title="刷新预览"
							aria-label="刷新预览"
							onClick={() => setReloadTick((n) => n + 1)}
						>
							<RefreshCw size={11} />
						</button>
					)}
					{interaction?.onOpenHtmlPreview && (
						<button
							type="button"
							className="mw-mini-btn"
							title="在右侧画布展开预览"
							onClick={() => interaction.onOpenHtmlPreview?.(html)}
						>
							<PanelRight size={11} />
							<span>画布</span>
						</button>
					)}
					<button type="button" className="mw-mini-btn" onClick={handleCopy} title="复制源码">
						{copied ? <Check size={11} /> : <Copy size={11} />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>

			{view === "preview" ? (
				<div className="mw-html-stage">
					<iframe
						key={`${widgetId}-${reloadTick}`}
						ref={iframeRef}
						srcDoc={srcDoc}
						sandbox="allow-scripts"
						title={title ?? "Aether 交互组件预览"}
						className="mw-html-iframe"
						style={{ height: `${height}px` }}
					/>
				</div>
			) : (
				<pre className="mw-raw-code">
					<code>{html}</code>
				</pre>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 8. Zero-Dependency Interactive Mermaid Flowchart Renderer
 * ────────────────────────────────────────────────────────────────────────── */

export function MermaidFlowchartBlock({ flow, rawCode }: { flow: ParsedFlowchart; rawCode: string }) {
	const interaction = useMessageInteraction();
	const [view, setView] = useState<"diagram" | "code">("diagram");
	const [hoveredId, setHoveredId] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	const layout = useMemo(() => {
		const inDegree = new Map<string, number>();
		const adj = new Map<string, string[]>();
		for (const n of flow.nodes) {
			inDegree.set(n.id, 0);
			adj.set(n.id, []);
		}
		for (const e of flow.edges) {
			adj.get(e.from)?.push(e.to);
			inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
		}

		// Longest-path topological rank assignment (bounded against cycles)
		const rank = new Map<string, number>();
		const queue: string[] = [];
		for (const n of flow.nodes) {
			if ((inDegree.get(n.id) ?? 0) === 0) {
				rank.set(n.id, 0);
				queue.push(n.id);
			}
		}
		if (queue.length === 0 && flow.nodes[0]) {
			rank.set(flow.nodes[0].id, 0);
			queue.push(flow.nodes[0].id);
		}
		const maxSteps = flow.nodes.length * flow.nodes.length + 10;
		let steps = 0;
		while (queue.length > 0 && steps < maxSteps) {
			steps++;
			const id = queue.shift()!;
			const curRank = rank.get(id) ?? 0;
			for (const next of adj.get(id) ?? []) {
				const prevRank = rank.get(next);
				if (prevRank === undefined || (prevRank < curRank + 1 && curRank + 1 < flow.nodes.length)) {
					rank.set(next, curRank + 1);
					queue.push(next);
				}
			}
		}
		for (const n of flow.nodes) {
			if (!rank.has(n.id)) rank.set(n.id, 0);
		}

		const layers = new Map<number, typeof flow.nodes>();
		for (const n of flow.nodes) {
			const r = rank.get(n.id) ?? 0;
			const bucket = layers.get(r) ?? [];
			bucket.push(n);
			layers.set(r, bucket);
		}
		const sortedRanks = Array.from(layers.keys()).sort((a, b) => a - b);

		const nodeW = 148;
		const nodeH = 44;
		const gapX = flow.direction === "LR" ? 68 : 34;
		const gapY = flow.direction === "LR" ? 28 : 54;
		const pad = 24;

		const positions = new Map<string, { x: number; y: number; w: number; h: number }>();
		let maxCols = 1;
		for (const bucket of layers.values()) {
			if (bucket.length > maxCols) maxCols = bucket.length;
		}

		let width = 320;
		let height = 160;

		if (flow.direction === "TD") {
			width = Math.max(340, maxCols * nodeW + (maxCols - 1) * gapX + pad * 2);
			height = sortedRanks.length * nodeH + Math.max(0, sortedRanks.length - 1) * gapY + pad * 2;
			sortedRanks.forEach((r, rowIdx) => {
				const bucket = layers.get(r) ?? [];
				const rowW = bucket.length * nodeW + Math.max(0, bucket.length - 1) * gapX;
				const startX = (width - rowW) / 2;
				const y = pad + rowIdx * (nodeH + gapY);
				bucket.forEach((node, colIdx) => {
					positions.set(node.id, { x: startX + colIdx * (nodeW + gapX), y, w: nodeW, h: nodeH });
				});
			});
		} else {
			width = sortedRanks.length * nodeW + Math.max(0, sortedRanks.length - 1) * gapX + pad * 2;
			height = Math.max(160, maxCols * nodeH + Math.max(0, maxCols - 1) * gapY + pad * 2);
			sortedRanks.forEach((r, colIdx) => {
				const bucket = layers.get(r) ?? [];
				const colH = bucket.length * nodeH + Math.max(0, bucket.length - 1) * gapY;
				const startY = (height - colH) / 2;
				const x = pad + colIdx * (nodeW + gapX);
				bucket.forEach((node, rowIdx) => {
					positions.set(node.id, { x, y: startY + rowIdx * (nodeH + gapY), w: nodeW, h: nodeH });
				});
			});
		}

		return { positions, width, height };
	}, [flow]);

	const connectedIds = useMemo(() => {
		if (!hoveredId) return null;
		const set = new Set<string>([hoveredId]);
		for (const e of flow.edges) {
			if (e.from === hoveredId) set.add(e.to);
			if (e.to === hoveredId) set.add(e.from);
		}
		return set;
	}, [hoveredId, flow.edges]);

	const markerId = useId().replace(/:/g, "");

	const handleCopy = () => {
		void navigator.clipboard.writeText(rawCode).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};

	return (
		<div className="mw-card mw-flow-card">
			<div className="mw-card-header">
				<div className="mw-card-title-group">
					<span className="mw-badge accent">
						<Layers size={11} />
						<span>流程图 · {flow.nodes.length} 节点</span>
					</span>
					{hoveredId && (
						<span className="mw-card-subtitle">
							点击节点可直接向助手追问该环节
						</span>
					)}
				</div>
				<div className="mw-toolbar">
					<div className="mw-segmented" role="tablist" aria-label="流程图或源码">
						<button
							type="button"
							role="tab"
							aria-selected={view === "diagram"}
							className={view === "diagram" ? "active" : ""}
							onClick={() => setView("diagram")}
						>
							流程图
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={view === "code"}
							className={view === "code" ? "active" : ""}
							onClick={() => setView("code")}
						>
							源码
						</button>
					</div>
					<button type="button" className="mw-mini-btn" onClick={handleCopy}>
						{copied ? <Check size={11} /> : <Copy size={11} />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>

			{view === "code" ? (
				<pre className="mw-raw-code">
					<code>{rawCode}</code>
				</pre>
			) : (
				<div className="mw-flow-stage">
					<svg
						className="mw-flow-svg"
						viewBox={`0 0 ${layout.width} ${layout.height}`}
						width={layout.width}
						height={layout.height}
						role="img"
						aria-label="Mermaid 流程图"
					>
						<defs>
							<marker
								id={`arrow-${markerId}`}
								viewBox="0 0 10 10"
								refX="8.5"
								refY="5"
								markerWidth="6"
								markerHeight="6"
								orient="auto-start-reverse"
							>
								<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="currentColor" />
							</marker>
						</defs>

						{flow.edges.map((edge, idx) => {
							const a = layout.positions.get(edge.from);
							const b = layout.positions.get(edge.to);
							if (!a || !b) return null;
							const isLit = hoveredId ? edge.from === hoveredId || edge.to === hoveredId : false;
							const isDim = hoveredId ? !isLit : false;

							let x1 = a.x + a.w / 2;
							let y1 = a.y + a.h;
							let x2 = b.x + b.w / 2;
							let y2 = b.y;
							if (flow.direction === "LR") {
								x1 = a.x + a.w;
								y1 = a.y + a.h / 2;
								x2 = b.x;
								y2 = b.y + b.h / 2;
							}
							const mx = (x1 + x2) / 2;
							const my = (y1 + y2) / 2;
							const pathD =
								flow.direction === "TD"
									? `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`
									: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;

							return (
								<g key={`${edge.from}-${edge.to}-${idx}`} className={`mw-flow-edge ${isLit ? "lit" : ""} ${isDim ? "dim" : ""}`}>
									<path
										d={pathD}
										fill="none"
										stroke="currentColor"
										strokeWidth={isLit ? 2 : 1.4}
										strokeDasharray={edge.dashed ? "5 4" : undefined}
										markerEnd={`url(#arrow-${markerId})`}
									/>
									{edge.label && (
										<g transform={`translate(${mx}, ${my})`}>
											<rect x={-Math.min(54, edge.label.length * 5 + 10)} y={-10} width={Math.min(108, edge.label.length * 10 + 20)} height={20} rx={6} className="mw-flow-edge-label-bg" />
											<text textAnchor="middle" dominantBaseline="central" className="mw-flow-edge-label">
												{edge.label.length > 14 ? `${edge.label.slice(0, 13)}…` : edge.label}
											</text>
										</g>
									)}
								</g>
							);
						})}

						{flow.nodes.map((node) => {
							const pos = layout.positions.get(node.id);
							if (!pos) return null;
							const isHovered = hoveredId === node.id;
							const isDim = connectedIds ? !connectedIds.has(node.id) : false;
							const rx = node.shape === "pill" ? 22 : node.shape === "round" ? 12 : 8;
							const labelText = node.label.length > 16 ? `${node.label.slice(0, 15)}…` : node.label;
							const cx = pos.x + pos.w / 2;
							const cy = pos.y + pos.h / 2;

							return (
								<g
									key={node.id}
									className={`mw-flow-node ${isHovered ? "hovered" : ""} ${isDim ? "dim" : ""}`}
									onMouseEnter={() => setHoveredId(node.id)}
									onMouseLeave={() => setHoveredId(null)}
									onClick={() => {
										if (interaction?.onPrefillPrompt) {
											interaction.onPrefillPrompt(`关于流程中的「${node.label}」环节，`);
										}
									}}
									style={{ cursor: interaction?.onPrefillPrompt ? "pointer" : "default" }}
								>
									<title>{node.label}</title>
									{node.shape === "diamond" ? (
										<polygon
											points={`${cx},${pos.y - 3} ${pos.x + pos.w + 4},${cy} ${cx},${pos.y + pos.h + 3} ${pos.x - 4},${cy}`}
											className="mw-flow-node-shape diamond"
										/>
									) : (
										<rect
											x={pos.x}
											y={pos.y}
											width={pos.w}
											height={pos.h}
											rx={rx}
											className="mw-flow-node-shape"
										/>
									)}
									<text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="mw-flow-node-text">
										{labelText}
									</text>
								</g>
							);
						})}
					</svg>
				</div>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 9. Dispatcher for RichWidgetBlock
 * ────────────────────────────────────────────────────────────────────────── */

export function RichWidgetBlock({ spec }: { spec: ParsedWidgetSpec }) {
	switch (spec.type) {
		case "metrics":
			return <MetricsWidgetCard title={spec.title} subtitle={spec.subtitle} items={spec.items} />;
		case "chart":
			return (
				<ChartWidgetCard
					chartType={spec.chartType}
					title={spec.title}
					subtitle={spec.subtitle}
					unit={spec.unit}
					yMax={spec.yMax}
					average={spec.average}
					data={spec.data}
				/>
			);
		case "choice":
			return (
				<ChoiceWidgetCard
					title={spec.title}
					subtitle={spec.subtitle}
					multiSelect={spec.multiSelect}
					allowCustom={spec.allowCustom}
					options={spec.options}
				/>
			);
		case "steps":
			return (
				<StepsWidgetCard
					title={spec.title}
					subtitle={spec.subtitle}
					current={spec.current}
					steps={spec.steps}
				/>
			);
		case "cards":
			return <ComparisonCardsWidget title={spec.title} subtitle={spec.subtitle} cards={spec.cards} />;
		case "html":
			return (
				<HtmlSandboxWidget
					html={spec.html}
					title={spec.title}
					initialHeight={spec.height ?? 240}
					defaultView="preview"
				/>
			);
	}
}

/* ──────────────────────────────────────────────────────────────────────────
 * 10. Inline Agent UI Request Card (Replaces Blocking Modal in Active Chat)
 * ────────────────────────────────────────────────────────────────────────── */

export function InlineUiRequestCard({
	request,
	busy,
	onRespond,
}: {
	request: BlockingConversationUiRequest;
	busy: boolean;
	onRespond(response: ConversationUiResponse): Promise<void>;
}) {
	const [inputValue, setInputValue] = useState(request.method === "editor" ? (request.prefill ?? "") : "");
	const [selectedMulti, setSelectedMulti] = useState<string[]>([]);
	const [customReply, setCustomReply] = useState("");
	const cardRef = useRef<HTMLFormElement | null>(null);

	const optionItems = useMemo(() => {
		if (request.method !== "select") return [];
		if (request.optionDetails && request.optionDetails.length === request.options.length) {
			return request.optionDetails;
		}
		return request.options.map((label) => ({ label, description: undefined, recommended: false }));
	}, [request]);

	const cancel = () => {
		const payload: ConversationUiResponse =
			request.method === "confirm" ? { id: request.id, confirmed: false } : { id: request.id, cancelled: true };
		void onRespond(payload);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
		if (busy) return;
		if (event.key === "Escape") {
			event.preventDefault();
			cancel();
			return;
		}
		if (
			request.method === "select" &&
			!request.multiSelect &&
			/^[1-9]$/.test(event.key) &&
			(event.target as HTMLElement)?.tagName !== "INPUT" &&
			(event.target as HTMLElement)?.tagName !== "TEXTAREA"
		) {
			const idx = Number(event.key) - 1;
			if (idx < request.options.length) {
				event.preventDefault();
				void onRespond({ id: request.id, value: request.options[idx]! });
			}
		}
	};

	const blockedKind = request.blockedKind ?? (request.method === "confirm" ? "permission" : "question");
	const badgeLabel =
		blockedKind === "permission"
			? "需要授权确认"
			: blockedKind === "auth"
				? "需要登录认证"
				: "等待你的决定";

	return (
		<form
			ref={cardRef}
			className={`mw-card mw-inline-ui-request is-kind-${blockedKind}`}
			role="region"
			aria-label={request.title}
			onKeyDown={handleKeyDown}
			onSubmit={(e) => {
				e.preventDefault();
				if (busy) return;
				if (request.method === "confirm") {
					void onRespond({ id: request.id, confirmed: true });
				} else if (request.method === "input" || request.method === "editor") {
					void onRespond({ id: request.id, value: inputValue });
				} else if (request.method === "select" && request.multiSelect) {
					const items = [...selectedMulti];
					if (customReply.trim()) items.push(customReply.trim());
					if (items.length > 0) void onRespond({ id: request.id, value: items.join("、") });
				}
			}}
		>
			<div className="mw-card-header">
				<div className="mw-card-title-group">
					<span className={`mw-badge ${blockedKind === "permission" ? "warn" : blockedKind === "auth" ? "auth" : "accent"}`}>
						{blockedKind === "permission" ? <Shield size={11} /> : blockedKind === "auth" ? <Lock size={11} /> : <Sparkles size={11} />}
						<span>{badgeLabel}</span>
					</span>
					<strong className="mw-card-title">{request.title}</strong>
				</div>
				<button
					type="button"
					className="mw-mini-btn"
					disabled={busy}
					onClick={cancel}
					title="跳过 / 取消 (Esc)"
					aria-label="取消请求"
				>
					<X size={12} />
					<span>跳过</span>
				</button>
			</div>

			{request.method === "select" && request.description && (
				<p className="mw-choice-subtitle">{request.description}</p>
			)}
			{request.method === "input" && request.description && (
				<p className="mw-choice-subtitle">{request.description}</p>
			)}

			{request.method === "select" && (
				<>
					<div className="mw-choice-options">
						{optionItems.map((opt, idx) => {
							const isSelected = selectedMulti.includes(opt.label);
							return (
								<button
									key={`${opt.label}-${idx}`}
									type="button"
									disabled={busy}
									className={`mw-choice-option ${opt.recommended ? "is-recommended" : ""} ${isSelected ? "is-selected" : ""}`}
									onClick={() => {
										if (request.multiSelect) {
											setSelectedMulti((prev) =>
												prev.includes(opt.label)
													? prev.filter((item) => item !== opt.label)
													: [...prev, opt.label],
											);
										} else {
											void onRespond({ id: request.id, value: opt.label });
										}
									}}
								>
									<span className="mw-choice-index">{request.multiSelect && isSelected ? <Check size={11} /> : idx + 1}</span>
									<span className="mw-choice-body">
										<span className="mw-choice-label-row">
											<span className="mw-choice-label">{opt.label}</span>
											{opt.recommended && <span className="mw-rec-pill">推荐</span>}
										</span>
										{opt.description && <span className="mw-choice-desc">{opt.description}</span>}
									</span>
									{!request.multiSelect && <ChevronRight size={14} className="mw-choice-arrow" />}
								</button>
							);
						})}
					</div>

					{(request.allowCustom || request.multiSelect) && (
						<div className="mw-choice-footer">
							{request.allowCustom && (
								<div className="mw-choice-custom-row">
									<input
										type="text"
										className="mw-choice-input"
										value={customReply}
										disabled={busy}
										placeholder="或者输入你的自定义想法…"
										onChange={(e) => setCustomReply(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing && !request.multiSelect && customReply.trim()) {
												e.preventDefault();
												void onRespond({ id: request.id, value: customReply.trim() });
											}
										}}
									/>
									{!request.multiSelect && (
										<button
											type="button"
											className="mw-primary-btn"
											disabled={busy || !customReply.trim()}
											onClick={() => void onRespond({ id: request.id, value: customReply.trim() })}
										>
											<Send size={12} />
											<span>回复</span>
										</button>
									)}
								</div>
							)}
							{request.multiSelect && (
								<button
									type="submit"
									className="mw-primary-btn"
									disabled={busy || (selectedMulti.length === 0 && !customReply.trim())}
								>
									<Check size={12} />
									<span>确认提交{selectedMulti.length > 0 ? ` (${selectedMulti.length})` : ""}</span>
								</button>
							)}
						</div>
					)}
				</>
			)}

			{request.method === "confirm" && (
				<div className="mw-inline-confirm-body">
					<p className="mw-choice-subtitle">{request.message}</p>
					<div className="mw-inline-confirm-actions">
						<button type="button" className="mw-mini-btn" disabled={busy} onClick={cancel}>
							拒绝 / 取消
						</button>
						<button type="submit" className="mw-primary-btn" disabled={busy}>
							<Check size={12} />
							<span>确认执行</span>
						</button>
					</div>
				</div>
			)}

			{request.method === "input" && (
				<div className="mw-choice-custom-row">
					<input
						type="text"
						className="mw-choice-input"
						autoFocus
						value={inputValue}
						disabled={busy}
						placeholder={request.placeholder || "输入回复…"}
						onChange={(e) => setInputValue(e.target.value)}
					/>
					<button type="submit" className="mw-primary-btn" disabled={busy || !inputValue.trim()}>
						<Send size={12} />
						<span>提交</span>
					</button>
				</div>
			)}

			{request.method === "editor" && (
				<div className="mw-inline-editor-body">
					<textarea
						className="mw-choice-textarea"
						rows={4}
						autoFocus
						value={inputValue}
						disabled={busy}
						onChange={(e) => setInputValue(e.target.value)}
					/>
					<div className="mw-inline-confirm-actions">
						<button type="button" className="mw-mini-btn" disabled={busy} onClick={cancel}>
							取消
						</button>
						<button type="submit" className="mw-primary-btn" disabled={busy}>
							<Send size={12} />
							<span>提交内容</span>
						</button>
					</div>
				</div>
			)}
		</form>
	);
}

/* Re-export icons used externally if needed */
export { ChevronDown, FileCode };
