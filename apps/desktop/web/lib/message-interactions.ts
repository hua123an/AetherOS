import { createContext, useContext } from "react";

export interface MessageInteractionContextValue {
	onSendPrompt?: (text: string) => void;
	onPrefillPrompt?: (text: string) => void;
	onQuoteText?: (text: string) => void;
	onOpenHtmlPreview?: (html: string) => void;
	onOpenPreviewUrl?: (url: string) => void;
	onPreviewWorkspaceFile?: (filePath: string) => void;
	onRememberText?: (text: string) => void;
}

export const MessageInteractionContext = createContext<MessageInteractionContextValue | null>(null);

export function useMessageInteraction(): MessageInteractionContextValue | null {
	return useContext(MessageInteractionContext);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 1. Declarative Aether Rich Widget Schema & Parser
 * ────────────────────────────────────────────────────────────────────────── */

export interface MetricWidgetItem {
	label: string;
	value: number | string;
	unit?: string;
	delta?: number;
	sub?: string;
	series?: number[];
	prompt?: string;
}

export interface ChartWidgetDatum {
	label: string;
	sub?: string;
	value: number;
	outline?: boolean;
}

export interface ChoiceWidgetOption {
	id?: string;
	label: string;
	description?: string;
	badge?: string;
	recommended?: boolean;
	prompt?: string;
}

export interface StepWidgetItem {
	title: string;
	description?: string;
	detail?: string;
	status?: "done" | "current" | "upcoming";
	prompt?: string;
}

export interface ComparisonCardItem {
	title: string;
	subtitle?: string;
	badge?: string;
	recommended?: boolean;
	metrics?: Array<{ label: string; value: string }>;
	points?: string[];
	actionLabel?: string;
	prompt?: string;
}

export type ParsedWidgetSpec =
	| {
			type: "metrics";
			title?: string;
			subtitle?: string;
			items: MetricWidgetItem[];
	  }
	| {
			type: "chart";
			chartType: "bar" | "donut" | "comparison";
			title?: string;
			subtitle?: string;
			unit?: string;
			yMax?: number;
			average?: boolean;
			data: ChartWidgetDatum[];
	  }
	| {
			type: "choice";
			title: string;
			subtitle?: string;
			multiSelect?: boolean;
			allowCustom?: boolean;
			options: ChoiceWidgetOption[];
	  }
	| {
			type: "steps";
			title?: string;
			subtitle?: string;
			current?: number;
			steps: StepWidgetItem[];
	  }
	| {
			type: "cards";
			title?: string;
			subtitle?: string;
			cards: ComparisonCardItem[];
	  }
	| {
			type: "html";
			title?: string;
			height?: number;
			html: string;
	  };

const WIDGET_FENCE_LANGS = new Set([
	"aether-widget",
	"aether-ui",
	"ui",
	"widget",
	"metrics",
	"chart",
	"choice",
	"steps",
	"cards",
]);

export function isWidgetFenceLang(lang?: string): boolean {
	if (!lang) return false;
	return WIDGET_FENCE_LANGS.has(lang.trim().toLowerCase());
}

/**
 * Caps a widget array at its render limit and reports what got dropped.
 * Overflow is rejected rather than silently discarded, so a spec author can
 * see that N items never made it to the card.
 */
function clampWidgetSlice<T>(label: string, items: T[], limit: number): T[] {
	if (items.length <= limit) return items;
	const dropped = items.length - limit;
	console.warn(`[aether-widget] ${label}: kept first ${limit} of ${items.length}, dropped ${dropped}`);
	return items.slice(0, limit);
}

function asString(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asFiniteNumber(v: unknown): number | undefined {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string") {
		const cleaned = v.replace(/[,_\s]/g, "");
		if (cleaned && Number.isFinite(Number(cleaned))) return Number(cleaned);
	}
	return undefined;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export function parseWidgetSpec(lang: string | undefined, rawCode: string): ParsedWidgetSpec | null {
	if (!isWidgetFenceLang(lang)) return null;
	const normalizedLang = (lang ?? "").trim().toLowerCase();
	const trimmed = rawCode.trim();
	if (!trimmed) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!isPlainRecord(parsed)) return null;

	const rawType = (
		asString(parsed.type) ??
		(normalizedLang !== "aether-widget" && normalizedLang !== "aether-ui" && normalizedLang !== "ui" && normalizedLang !== "widget"
			? normalizedLang
			: "")
	).toLowerCase();

	if (rawType === "metrics" || rawType === "kpi") {
		const rawItems = Array.isArray(parsed.items) ? parsed.items : Array.isArray(parsed.metrics) ? parsed.metrics : [];
		const items: MetricWidgetItem[] = [];
		for (const entry of rawItems) {
			if (!isPlainRecord(entry)) continue;
			const label = asString(entry.label) ?? asString(entry.title);
			const numVal = asFiniteNumber(entry.value);
			const strVal = asString(entry.value);
			if (!label || (numVal === undefined && !strVal)) continue;
			const series = Array.isArray(entry.series)
				? entry.series.map(asFiniteNumber).filter((n): n is number => n !== undefined)
				: undefined;
			items.push({
				label,
				value: numVal !== undefined ? numVal : strVal!,
				unit: asString(entry.unit),
				delta: asFiniteNumber(entry.delta),
				sub: asString(entry.sub) ?? asString(entry.caption),
				series: series && series.length > 1 ? series : undefined,
				prompt: asString(entry.prompt),
			});
		}
		if (items.length === 0) return null;
		return {
			type: "metrics",
			title: asString(parsed.title),
			subtitle: asString(parsed.subtitle),
			items: clampWidgetSlice("metrics.items", items, 8),
		};
	}

	if (rawType === "chart" || rawType === "bar" || rawType === "donut" || rawType === "comparison") {
		const rawChartType = (asString(parsed.chartType) ?? asString(parsed.kind) ?? (rawType === "chart" ? "bar" : rawType)).toLowerCase();
		const chartType: "bar" | "donut" | "comparison" =
			rawChartType === "donut" || rawChartType === "pie"
				? "donut"
				: rawChartType === "comparison" || rawChartType === "hbar" || rawChartType === "horizontal"
					? "comparison"
					: "bar";
		const rawData = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed.items) ? parsed.items : [];
		const data: ChartWidgetDatum[] = [];
		for (const entry of rawData) {
			if (!isPlainRecord(entry)) continue;
			const label = asString(entry.label) ?? asString(entry.name);
			const value = asFiniteNumber(entry.value);
			if (!label || value === undefined) continue;
			data.push({
				label,
				sub: asString(entry.sub),
				value,
				outline: entry.outline === true,
			});
		}
		if (data.length === 0) return null;
		return {
			type: "chart",
			chartType,
			title: asString(parsed.title),
			subtitle: asString(parsed.subtitle),
			unit: asString(parsed.unit),
			yMax: asFiniteNumber(parsed.yMax),
			average: typeof parsed.average === "boolean" ? parsed.average : chartType === "bar",
			data: clampWidgetSlice("chart.data", data, 24),
		};
	}

	if (rawType === "choice" || rawType === "decision" || rawType === "poll") {
		const rawOptions = Array.isArray(parsed.options) ? parsed.options : [];
		const options: ChoiceWidgetOption[] = [];
		for (const entry of rawOptions) {
			if (typeof entry === "string" && entry.trim()) {
				options.push({ label: entry.trim() });
				continue;
			}
			if (!isPlainRecord(entry)) continue;
			const label = asString(entry.label) ?? asString(entry.title);
			if (!label) continue;
			options.push({
				id: asString(entry.id),
				label,
				description: asString(entry.description) ?? asString(entry.detail),
				badge: asString(entry.badge),
				recommended: entry.recommended === true || entry.primary === true,
				prompt: asString(entry.prompt) ?? asString(entry.value),
			});
		}
		if (options.length === 0) return null;
		return {
			type: "choice",
			title: asString(parsed.title) ?? asString(parsed.question) ?? "请选择下一步方向",
			subtitle: asString(parsed.subtitle) ?? asString(parsed.description),
			multiSelect: parsed.multiSelect === true || parsed.multi === true,
			allowCustom: parsed.allowCustom !== false,
			options: clampWidgetSlice("choice.options", options, 10),
		};
	}

	if (rawType === "steps" || rawType === "roadmap" || rawType === "timeline") {
		const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : Array.isArray(parsed.items) ? parsed.items : [];
		const steps: StepWidgetItem[] = [];
		for (const entry of rawSteps) {
			if (typeof entry === "string" && entry.trim()) {
				steps.push({ title: entry.trim() });
				continue;
			}
			if (!isPlainRecord(entry)) continue;
			const title = asString(entry.title) ?? asString(entry.label);
			if (!title) continue;
			const rawStatus = asString(entry.status)?.toLowerCase();
			const status: StepWidgetItem["status"] =
				rawStatus === "done" || rawStatus === "completed"
					? "done"
					: rawStatus === "current" || rawStatus === "active" || rawStatus === "in_progress"
						? "current"
						: rawStatus === "upcoming" || rawStatus === "pending"
							? "upcoming"
							: undefined;
			steps.push({
				title,
				description: asString(entry.description) ?? asString(entry.summary),
				detail: asString(entry.detail) ?? asString(entry.content),
				status,
				prompt: asString(entry.prompt),
			});
		}
		if (steps.length === 0) return null;
		return {
			type: "steps",
			title: asString(parsed.title),
			subtitle: asString(parsed.subtitle),
			current: asFiniteNumber(parsed.current),
			steps: clampWidgetSlice("steps.steps", steps, 12),
		};
	}

	if (rawType === "cards" || rawType === "compare" || rawType === "options") {
		const rawCards = Array.isArray(parsed.cards) ? parsed.cards : Array.isArray(parsed.items) ? parsed.items : [];
		const cards: ComparisonCardItem[] = [];
		for (const entry of rawCards) {
			if (!isPlainRecord(entry)) continue;
			const title = asString(entry.title) ?? asString(entry.name);
			if (!title) continue;
			const points = Array.isArray(entry.points)
				? entry.points.map(asString).filter((p): p is string => Boolean(p))
				: undefined;
			const metrics = Array.isArray(entry.metrics)
				? entry.metrics
						.filter(isPlainRecord)
						.map((m) => ({
							label: asString(m.label) ?? "",
							value: asString(m.value) ?? (asFiniteNumber(m.value) !== undefined ? String(m.value) : ""),
						}))
						.filter((m) => m.label && m.value)
				: undefined;
			cards.push({
				title,
				subtitle: asString(entry.subtitle) ?? asString(entry.description),
				badge: asString(entry.badge),
				recommended: entry.recommended === true || entry.primary === true,
				metrics: metrics && metrics.length > 0 ? metrics : undefined,
				points: points && points.length > 0 ? points : undefined,
				actionLabel: asString(entry.actionLabel),
				prompt: asString(entry.prompt),
			});
		}
		if (cards.length === 0) return null;
		return {
			type: "cards",
			title: asString(parsed.title),
			subtitle: asString(parsed.subtitle),
			cards: clampWidgetSlice("cards.cards", cards, 6),
		};
	}

	if (rawType === "html" || rawType === "sandbox") {
		const html = typeof parsed.html === "string" ? parsed.html.trim() : typeof parsed.code === "string" ? parsed.code.trim() : "";
		if (!html) return null;
		return {
			type: "html",
			title: asString(parsed.title),
			height: asFiniteNumber(parsed.height),
			html,
		};
	}

	return null;
}

/* ──────────────────────────────────────────────────────────────────────────
 * 2. Lightweight Zero-Dependency Mermaid Flowchart Parser
 * ────────────────────────────────────────────────────────────────────────── */

export interface FlowchartNode {
	id: string;
	label: string;
	shape: "rect" | "round" | "diamond" | "pill";
}

export interface FlowchartEdge {
	from: string;
	to: string;
	label?: string;
	dashed?: boolean;
}

export interface ParsedFlowchart {
	direction: "TD" | "LR";
	nodes: FlowchartNode[];
	edges: FlowchartEdge[];
}

function parseNodeToken(raw: string): FlowchartNode | null {
	const token = raw.trim();
	if (!token) return null;
	// Stadium / pill: A([Label])
	let m = /^([A-Za-z0-9_.-]+)\(\[([^\]]+)\]\)$/.exec(token);
	if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: "pill" };
	// Diamond: A{Label}
	m = /^([A-Za-z0-9_.-]+)\{([^}]+)\}$/.exec(token);
	if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: "diamond" };
	// Rounded: A(Label)
	m = /^([A-Za-z0-9_.-]+)\(([^)]+)\)$/.exec(token);
	if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: "round" };
	// Rect: A[Label]
	m = /^([A-Za-z0-9_.-]+)\[([^\]]+)\]$/.exec(token);
	if (m) return { id: m[1]!, label: stripQuotes(m[2]!), shape: "rect" };
	// Bare identifier
	m = /^([A-Za-z0-9_.-]+)$/.exec(token);
	if (m) return { id: m[1]!, label: m[1]!, shape: "rect" };
	return null;
}

function stripQuotes(s: string): string {
	const t = s.trim();
	if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
		return t.slice(1, -1).trim();
	}
	return t;
}

export function parseMermaidFlowchart(code: string): ParsedFlowchart | null {
	const lines = code
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("%%"));
	if (lines.length < 2) return null;

	const headerMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(lines[0]!);
	if (!headerMatch) return null;
	const rawDir = headerMatch[1]!.toUpperCase();
	const direction: "TD" | "LR" = rawDir === "LR" || rawDir === "RL" ? "LR" : "TD";

	const nodeMap = new Map<string, FlowchartNode>();
	const edges: FlowchartEdge[] = [];

	const upsertNode = (node: FlowchartNode) => {
		const existing = nodeMap.get(node.id);
		if (!existing) {
			nodeMap.set(node.id, node);
		} else if (existing.label === existing.id && node.label !== node.id) {
			nodeMap.set(node.id, node);
		}
	};

	// Match edges like: A[Foo] -->|label| B{Bar}  or  A -.-> B  or  A -- text --> B
	const edgePattern = /^(.+?)\s*(-->|==>|-\.->|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/;
	const textEdgePattern = /^(.+?)\s*--\s+([^->][^-\n]*?)\s+(-->|-\.->)\s*(.+)$/;

	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!.replace(/;\s*$/, "").trim();
		if (!line || /^(?:subgraph|end|style|classDef|class|linkStyle)\b/i.test(line)) continue;

		let fromRaw = "";
		let toRaw = "";
		let label: string | undefined;
		let dashed = false;

		const textMatch = textEdgePattern.exec(line);
		if (textMatch) {
			fromRaw = textMatch[1]!;
			label = stripQuotes(textMatch[2]!);
			dashed = textMatch[3] === "-.->";
			toRaw = textMatch[4]!;
		} else {
			const arrowMatch = edgePattern.exec(line);
			if (arrowMatch) {
				fromRaw = arrowMatch[1]!;
				dashed = arrowMatch[2] === "-.->";
				label = arrowMatch[3] ? stripQuotes(arrowMatch[3]) : undefined;
				toRaw = arrowMatch[4]!;
			} else {
				const standalone = parseNodeToken(line);
				if (standalone) upsertNode(standalone);
				continue;
			}
		}

		// Handle chained arrows like A --> B --> C by splitting if needed
		const fromNode = parseNodeToken(fromRaw);
		const toNode = parseNodeToken(toRaw);
		if (!fromNode || !toNode) continue;
		upsertNode(fromNode);
		upsertNode(toNode);
		edges.push({ from: fromNode.id, to: toNode.id, label, dashed });
	}

	const nodes = Array.from(nodeMap.values());
	if (nodes.length < 2 || edges.length === 0) return null;
	return { direction, nodes, edges };
}

/* ──────────────────────────────────────────────────────────────────────────
 * 3. Numeric Table → Instant BarChart Extractor
 * ────────────────────────────────────────────────────────────────────────── */

export interface TableChartData {
	labelHeader: string;
	valueHeader: string;
	unit?: string;
	data: ChartWidgetDatum[];
}

function parseNumericCell(raw: string): { value: number; unit?: string } | null {
	const cleaned = raw.replace(/\*\*|`|__/g, "").trim();
	if (!cleaned) return null;
	// Match numbers with optional currency/unit prefix or suffix (e.g. "$120", "45.2%", "1,280 ms", "3.4K")
	const m = /^([¥$€£])?\s*(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)\s*(%|ms|s|MB|GB|KB|TB|K|M|万|亿|次|个|行|分|小时|天)?$/i.exec(
		cleaned,
	);
	if (!m) return null;
	let value = Number(m[2]!.replace(/,/g, ""));
	if (!Number.isFinite(value) || value < 0) return null;
	const unit = m[1] || m[3] || undefined;
	return { value, unit };
}

export function extractTableChartData(headers: string[], rows: string[][]): TableChartData | null {
	if (headers.length < 2 || rows.length < 2 || rows.length > 20) return null;

	// Pick first numeric column (skipping col 0 which is usually the label)
	for (let col = 1; col < headers.length; col++) {
		const parsed: Array<{ label: string; value: number; unit?: string }> = [];
		let validCount = 0;
		for (const row of rows) {
			const label = (row[0] ?? "").replace(/\*\*|`|__/g, "").trim();
			const num = parseNumericCell(row[col] ?? "");
			if (label && num !== null) {
				validCount++;
				parsed.push({ label, value: num.value, unit: num.unit });
			}
		}
		if (validCount >= Math.max(2, Math.ceil(rows.length * 0.75))) {
			const unit = parsed.find((p) => p.unit)?.unit;
			return {
				labelHeader: headers[0] ?? "项目",
				valueHeader: headers[col] ?? "数值",
				unit,
				data: parsed.map((p) => ({ label: p.label.slice(0, 18), value: p.value })),
			};
		}
	}
	return null;
}

/* ──────────────────────────────────────────────────────────────────────────
 * 4. Plain-text Option Detector (Turns "方案 A / 方案 B" prose into clickable chips)
 * ────────────────────────────────────────────────────────────────────────── */

export interface InlineOptionChip {
	label: string;
	prompt: string;
	recommended?: boolean;
}

export function detectInlineOptionChips(rawText: string): InlineOptionChip[] {
	const text = rawText.trim();
	if (text.length < 25) return [];
	// Only activate when the reply explicitly asks the user to choose / decide
	const asksForChoice =
		/(?:选择|选哪个|选哪一个|哪一条|哪一个|哪项|确认一条|确认哪|倾向|更偏向|采用哪种|希望我|要不要|决定|pick|which option|choose)/i.test(
			text.slice(-360),
		);
	if (!asksForChoice) return [];

	const chips: InlineOptionChip[] = [];
	const seen = new Set<string>();

	const pushOption = (tag: string, rawTitle: string) => {
		const key = tag.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		const recommended = /(?:推荐|recommended)/i.test(rawTitle);
		const cleanTitle = rawTitle
			.replace(/\*\*|`/g, "")
			.replace(/[（(][^）)]*(?:推荐|风险)[^）)]*[）)]/g, "")
			.replace(/[（(]\s*[）)]/g, "")
			.trim();
		const shortTitle = cleanTitle.length > 20 ? `${cleanTitle.slice(0, 19)}…` : cleanTitle;
		chips.push({
			label: shortTitle ? `${tag} · ${shortTitle}` : tag,
			prompt: `选 ${tag}${cleanTitle ? `（${cleanTitle}）` : ""}，请继续执行。`,
			recommended,
		});
	};

	// Pattern 1: 方案 A / 方向 B / 选项 1 / Option A
	const schemeRe =
		/(?:^|\n)\s*(?:[-*•]\s*|\d+[.)]\s*|#{1,4}\s*)?(?:\*\*)?((?:方案|方向|选项|路径|策略|Option)\s*[A-D1-4])(?:\*\*)?\s*[:：\-—]?\s*([^\n]{2,64})/gi;
	for (const match of text.matchAll(schemeRe)) {
		pushOption(match[1]!.replace(/\s+/g, " ").trim(), match[2]!);
		if (chips.length >= 4) break;
	}
	if (chips.length >= 2) return chips;

	// Pattern 2: Bullet lettered options like "- A: 只删 Downloads 里的两个 dmg" / "- **B**: A + brew cleanup"
	chips.length = 0;
	seen.clear();
	const letterBulletRe =
		/(?:^|\n)\s*[-*•]\s+(?:\*\*)?([A-D])(?:\*\*)?\s*[:：、.)\-—]\s*([^\n]{2,72})/g;
	for (const match of text.matchAll(letterBulletRe)) {
		pushOption(match[1]!.trim(), match[2]!);
		if (chips.length >= 4) break;
	}

	return chips.length >= 2 ? chips : [];
}

/* ──────────────────────────────────────────────────────────────────────────
 * 5. Diff line change counter (for TurnChangedFilesDrawer)
 * ────────────────────────────────────────────────────────────────────────── */

export function countDiffLineChanges(diffText: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const line of diffText.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) additions++;
		else if (line.startsWith("-")) deletions++;
	}
	return { additions, deletions };
}
