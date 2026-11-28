/**
 * Single-message export utilities:
 * 1. Markdown (.md) with optional title/model metadata header
 * 2. High-DPI (2x Retina) editorial card image (.png) rendered directly on offscreen <canvas>
 */

export interface MessageExportMeta {
	title?: string;
	assistantName?: string;
	model?: string;
	timestamp?: number;
}

function safeFilename(raw: string, ext: string): string {
	const base = raw
		.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
		.replace(/\s+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40) || "aether-reply";
	return `${base}.${ext}`;
}

function triggerDownload(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function formatMessageExportMarkdown(text: string, meta: MessageExportMeta = {}): string {
	const lines: string[] = [];
	if (meta.title?.trim()) lines.push(`# ${meta.title.trim()}`, "");
	const stamp = meta.timestamp ? new Date(meta.timestamp).toLocaleString("zh-CN") : new Date().toLocaleString("zh-CN");
	const byline = [meta.assistantName || "AetherOS", meta.model, stamp].filter(Boolean).join(" · ");
	lines.push(`> ${byline}`, "", text.trim(), "");
	return lines.join("\n");
}

export function exportMessageAsMarkdown(text: string, meta: MessageExportMeta = {}): void {
	const content = formatMessageExportMarkdown(text, meta);
	const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
	triggerDownload(blob, safeFilename(meta.title || text.slice(0, 28), "md"));
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
	if (!text) return [""];
	const lines: string[] = [];
	let current = "";
	for (const ch of Array.from(text)) {
		const candidate = current + ch;
		if (ctx.measureText(candidate).width > maxWidth && current.length > 0) {
			lines.push(current);
			current = ch === " " ? "" : ch;
		} else {
			current = candidate;
		}
	}
	if (current || lines.length === 0) lines.push(current);
	return lines;
}

/** Render a crisp 2x DPI editorial card PNG directly via Canvas 2D (zero external deps, offline safe). */
export async function exportMessageAsCardPng(text: string, meta: MessageExportMeta = {}): Promise<boolean> {
	if (typeof document === "undefined") return false;
	const isDark = document.documentElement.getAttribute("data-theme") === "dark";
	const dpr = 2;
	const cardWidth = 760;
	const padX = 44;
	const contentWidth = cardWidth - padX * 2;

	const palette = isDark
		? {
			outerBg: "#0f172a",
			cardBg: "#111827",
			border: "#1f2937",
			text: "#f3f4f6",
			secondary: "#9ca3af",
			accent: "#38bdf8",
			codeBg: "#1e293b",
			quoteBorder: "#38bdf8",
		}
		: {
			outerBg: "#f1f5f9",
			cardBg: "#ffffff",
			border: "#e2e8f0",
			text: "#0f172a",
			secondary: "#64748b",
			accent: "#0ea5e9",
			codeBg: "#f8fafc",
			quoteBorder: "#0ea5e9",
		};

	const probe = document.createElement("canvas");
	const pctx = probe.getContext("2d");
	if (!pctx) return false;

	type RenderRow =
		| { kind: "heading"; lines: string[]; level: number }
		| { kind: "para"; lines: string[] }
		| { kind: "bullet"; lines: string[] }
		| { kind: "code"; lines: string[] }
		| { kind: "spacer"; height: number };

	const bodyFont = '400 15px -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';
	const headingFont = '700 18px -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';
	const codeFont = '400 13px ui-monospace, SFMono-Regular, Menlo, monospace';

	const rows: RenderRow[] = [];
	const rawLines = text.trim().split(/\r?\n/);
	let inCode = false;
	let codeBuf: string[] = [];

	const stripInlineMd = (s: string) =>
		s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

	for (const line of rawLines) {
		if (line.trimStart().startsWith("```")) {
			if (inCode) {
				pctx.font = codeFont;
				const wrapped = codeBuf.flatMap((c) => wrapCanvasText(pctx, c, contentWidth - 28));
				rows.push({ kind: "code", lines: wrapped.slice(0, 40) });
				codeBuf = [];
				inCode = false;
			} else {
				inCode = true;
			}
			continue;
		}
		if (inCode) {
			codeBuf.push(line);
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed) {
			rows.push({ kind: "spacer", height: 10 });
			continue;
		}
		const hm = /^(#{1,6})\s+(.+)$/.exec(trimmed);
		if (hm) {
			pctx.font = headingFont;
			rows.push({ kind: "heading", level: hm[1]!.length, lines: wrapCanvasText(pctx, stripInlineMd(hm[2]!), contentWidth) });
			continue;
		}
		const bm = /^[-*+]\s+(.+)$/.exec(trimmed);
		if (bm) {
			pctx.font = bodyFont;
			rows.push({ kind: "bullet", lines: wrapCanvasText(pctx, stripInlineMd(bm[1]!), contentWidth - 20) });
			continue;
		}
		pctx.font = bodyFont;
		rows.push({ kind: "para", lines: wrapCanvasText(pctx, stripInlineMd(trimmed), contentWidth) });
	}
	if (inCode && codeBuf.length > 0) {
		pctx.font = codeFont;
		rows.push({ kind: "code", lines: codeBuf.flatMap((c) => wrapCanvasText(pctx, c, contentWidth - 28)).slice(0, 40) });
	}

	const headerH = meta.title ? 84 : 56;
	const footerH = 48;
	let bodyH = 0;
	for (const row of rows) {
		if (row.kind === "spacer") bodyH += row.height;
		else if (row.kind === "heading") bodyH += row.lines.length * 26 + 10;
		else if (row.kind === "code") bodyH += row.lines.length * 20 + 24;
		else bodyH += row.lines.length * 24 + 6;
	}

	const outerPad = 24;
	const cardHeight = Math.min(3600, Math.max(240, headerH + bodyH + footerH + 36));
	const totalW = cardWidth + outerPad * 2;
	const totalH = cardHeight + outerPad * 2;

	const canvas = document.createElement("canvas");
	canvas.width = totalW * dpr;
	canvas.height = totalH * dpr;
	const ctx = canvas.getContext("2d");
	if (!ctx) return false;
	ctx.scale(dpr, dpr);

	// Outer backdrop
	ctx.fillStyle = palette.outerBg;
	ctx.fillRect(0, 0, totalW, totalH);

	// Rounded card
	const r = 16;
	ctx.fillStyle = palette.cardBg;
	ctx.strokeStyle = palette.border;
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.roundRect(outerPad, outerPad, cardWidth, cardHeight, r);
	ctx.fill();
	ctx.stroke();

	// Header brand & optional title
	let y = outerPad + 34;
	ctx.fillStyle = palette.accent;
	ctx.beginPath();
	ctx.arc(outerPad + padX + 4, y - 4, 4, 0, Math.PI * 2);
	ctx.fill();
	ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
	ctx.fillStyle = palette.secondary;
	ctx.fillText(meta.assistantName || "AetherOS", outerPad + padX + 16, y);

	if (meta.title) {
		y += 28;
		ctx.font = '700 17px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
		ctx.fillStyle = palette.text;
		ctx.fillText(meta.title.slice(0, 42), outerPad + padX, y);
	}
	y += 18;
	ctx.strokeStyle = palette.border;
	ctx.beginPath();
	ctx.moveTo(outerPad + padX, y);
	ctx.lineTo(outerPad + cardWidth - padX, y);
	ctx.stroke();
	y += 24;

	const maxY = outerPad + cardHeight - footerH - 8;
	for (const row of rows) {
		if (y > maxY) break;
		if (row.kind === "spacer") {
			y += row.height;
			continue;
		}
		if (row.kind === "heading") {
			ctx.font = headingFont;
			ctx.fillStyle = palette.text;
			for (const l of row.lines) {
				if (y > maxY) break;
				ctx.fillText(l, outerPad + padX, y);
				y += 26;
			}
			y += 6;
		} else if (row.kind === "bullet") {
			ctx.font = bodyFont;
			ctx.fillStyle = palette.accent;
			ctx.fillText("•", outerPad + padX + 2, y);
			ctx.fillStyle = palette.text;
			for (const l of row.lines) {
				if (y > maxY) break;
				ctx.fillText(l, outerPad + padX + 18, y);
				y += 24;
			}
			y += 4;
		} else if (row.kind === "code") {
			const boxH = row.lines.length * 20 + 16;
			ctx.fillStyle = palette.codeBg;
			ctx.strokeStyle = palette.border;
			ctx.beginPath();
			ctx.roundRect(outerPad + padX, y - 14, contentWidth, boxH, 8);
			ctx.fill();
			ctx.stroke();
			ctx.font = codeFont;
			ctx.fillStyle = palette.text;
			let cy = y + 4;
			for (const l of row.lines) {
				if (cy > maxY) break;
				ctx.fillText(l, outerPad + padX + 14, cy);
				cy += 20;
			}
			y += boxH + 8;
		} else {
			ctx.font = bodyFont;
			ctx.fillStyle = palette.text;
			for (const l of row.lines) {
				if (y > maxY) break;
				ctx.fillText(l, outerPad + padX, y);
				y += 24;
			}
			y += 4;
		}
	}

	// Footer
	const footY = outerPad + cardHeight - 20;
	ctx.font = '400 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
	ctx.fillStyle = palette.secondary;
	const stamp = meta.timestamp ? new Date(meta.timestamp).toLocaleString("zh-CN") : new Date().toLocaleString("zh-CN");
	const footText = [meta.model, stamp].filter(Boolean).join(" · ");
	ctx.fillText(footText, outerPad + padX, footY);

	return new Promise<boolean>((resolve) => {
		canvas.toBlob((blob) => {
			if (!blob) { resolve(false); return; }
			triggerDownload(blob, safeFilename(meta.title || text.slice(0, 28), "png"));
			resolve(true);
		}, "image/png");
	});
}
