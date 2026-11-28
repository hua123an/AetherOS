export type AppCategory =
	| "ide"
	| "terminal"
	| "browser"
	| "social"
	| "docs"
	| "design"
	| "media"
	| "meeting"
	| "finder"
	| "other";

export type AppActivityState =
	| "coding"
	| "debugging"
	| "terminal_busy"
	| "reading"
	| "writing"
	| "chatting"
	| "searching"
	| "meeting"
	| "watching_media"
	| "browsing"
	| "idle";

export type InputActivityState = "typing" | "selecting" | "reading" | "idle";

export type FlowProtectionState =
	| "normal"
	| "typing_shield"
	| "meeting_dnd"
	| "media_dnd"
	| "sensitive_shield";

export interface ForegroundAppState {
	pid?: number;
	axTrusted?: boolean;
	category: AppCategory;
	activity: AppActivityState;
	inputState: InputActivityState;
	flowProtection: FlowProtectionState;
	isFullscreen?: boolean;
	isSecureField?: boolean;
	windowId?: number;
	windowBounds?: { x: number; y: number; width: number; height: number };
	windowCount?: number;
	windowSubrole?: string;
	documentPath?: string;
	documentName?: string;
	focusedRole?: string;
	focusedLabel?: string;
	selectedText?: string;
	selectedTextKind?: DesktopAmbientContext["clipboardKind"];
	focusedValueSnippet?: string;
	focusedTextLength?: number;
	cursorOffset?: number;
	modalAlertText?: string;
	visibleHeadings?: string[];
	terminalCommand?: string;
	terminalCwd?: string;
	terminalBusySec?: number;
	dwellSec?: number;
	summary: string;
}

export interface DesktopAmbientContext {
	capturedAt: number;
	appName: string;
	bundleId?: string;
	windowTitle: string;
	browserUrl?: string;
	browserTitle?: string;
	isBrowser: boolean;
	isSelf: boolean;
	clipboardText?: string;
	clipboardKind?: "error" | "url" | "code" | "foreign" | "text";
	clipboardHasImage: boolean;
	screenOcrText?: string;
	permissionHint?: string;
	appState?: ForegroundAppState;
}

export type ProactiveActionKind = "agent_prompt" | "open_url" | "activate_app";

export interface ProactiveAction {
	label: string;
	prompt: string;
	kind?: ProactiveActionKind;
	url?: string;
	appName?: string;
	bundleId?: string;
	attachScreen?: boolean;
	attachClipboard?: boolean;
	attachClipboardImage?: boolean;
	filePath?: string;
}

export interface ProactiveNudge {
	id: string;
	triggerKind: string;
	urgency: "low" | "medium" | "high";
	pose: "surprised" | "reading" | "thinking" | "greeting";
	badge: string;
	headline: string;
	whisper: string;
	bullets?: string[];
	copyText?: string;
	copyLabel?: string;
	saveMemoryText?: string;
	visionUsed?: boolean;
	webFetched?: boolean;
	memoryLinked?: boolean;
	primaryAction: ProactiveAction;
	secondaryAction?: ProactiveAction;
	source: "ai" | "heuristic" | "instant";
	refining?: boolean;
	createdAt: number;
	expiresAt: number;
	downloadFile?: { name: string; path: string; sizeBytes?: number };
	ambientContext?: DesktopAmbientContext;
}

export interface AmbientSuggestion {
	id: string;
	icon: string;
	label: string;
	prompt: string;
	kind?: ProactiveActionKind;
	url?: string;
	appName?: string;
	bundleId?: string;
	attachScreen?: boolean;
	attachClipboard?: boolean;
	attachClipboardImage?: boolean;
}

const DEV_APPS_RE = /\b(code|cursor|windsurf|xcode|terminal|iterm|warp|alacritty|kitty|wezterm|zed|intellij|webstorm|pycharm|ghostty)\b/i;

export function isValidSessionId(id: unknown): id is string {
	return typeof id === "string" && id.trim().length > 0 && id.trim() !== "*";
}

export function extractClipboardUrl(raw?: string): string {
	if (!raw) return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const match = /https?:\/\/[^\s<>"'`]+/i.exec(trimmed);
	if (!match?.[0]) return "";
	const cleaned = match[0].replace(/[),.;!?。，；！？》】」』”’]+$/g, "");
	try {
		const parsed = new URL(cleaned);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
	} catch {
		return "";
	}
	return "";
}

export function classifyClipboardText(raw: string): "error" | "url" | "code" | "foreign" | "text" {
	const text = raw.trim();
	if (!text) return "text";
	if (/^https?:\/\/\S+$/i.test(text)) return "url";
	if (
		/(?:Error:|TypeError:|ReferenceError:|SyntaxError:|RangeError:|Traceback \(most recent|UnhandledPromiseRejection|AssertionError|ENOENT|ECONNREFUSED|EADDRINUSE|ETIMEDOUT|exit code [1-9]|Exception in thread|panic:|FAIL\s+|npm ERR!|error TS\d+|error\[E\d+\]|command not found|FATAL|at\s+\S+:\d+:\d+)/i.test(
			text,
		)
	) {
		return "error";
	}
	if (
		/(?:function\s+\w+|const\s+\w+\s*=|let\s+\w+\s*=|import\s+.+\s+from\s+|export\s+(?:default|function|const|class|interface|type)|class\s+\w+|def\s+\w+\(|fn\s+\w+\(|SELECT\s+.+\s+FROM\s+|\{\s*"[^"]+"\s*:)/m.test(
			text,
		)
	) {
		return "code";
	}
	if (text.length <= 280 && extractClipboardUrl(text)) return "url";
	if (text.length >= 85 && text.length <= 2400) {
		const words = text.split(/\s+/).filter(Boolean);
		const latinLetters = (text.match(/[A-Za-z]/g) ?? []).length;
		const cjkChars = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
		if (words.length >= 12 && latinLetters / text.length >= 0.6 && cjkChars / text.length < 0.08) {
			return "foreign";
		}
	}
	return "text";
}

export function summarizeAmbientSource(ctx: DesktopAmbientContext): {
	icon: string;
	label: string;
	detail?: string;
} {
	if (ctx.isBrowser) {
		const pageTitle = (ctx.browserTitle || ctx.windowTitle || "").trim();
		let host = "";
		if (ctx.browserUrl) {
			try {
				host = new URL(ctx.browserUrl).hostname.replace(/^www\./, "");
			} catch {
				host = "";
			}
		}
		const shortTitle = pageTitle
			? pageTitle.length > 26
				? `${pageTitle.slice(0, 25)}…`
				: pageTitle
			: host || ctx.appName;
		return {
			icon: "🌐",
			label: `${ctx.appName} · ${shortTitle}`,
			detail: ctx.browserUrl || pageTitle || undefined,
		};
	}

	if (DEV_APPS_RE.test(ctx.appName)) {
		const win = ctx.windowTitle.trim();
		const shortWin = win.length > 24 ? `${win.slice(0, 23)}…` : win;
		return {
			icon: "💻",
			label: shortWin ? `${ctx.appName} · ${shortWin}` : ctx.appName,
			detail: win || undefined,
		};
	}

	const win = ctx.windowTitle.trim();
	const shortWin = win.length > 24 ? `${win.slice(0, 23)}…` : win;
	return {
		icon: "🖥️",
		label: shortWin ? `${ctx.appName} · ${shortWin}` : ctx.appName,
		detail: win || undefined,
	};
}

export function buildAmbientSuggestions(ctx: DesktopAmbientContext | null): AmbientSuggestion[] {
	const suggestions: AmbientSuggestion[] = [];
	if (!ctx) {
		return [
			{
				id: "look-screen",
				icon: "👁️",
				label: "看我当前屏幕",
				prompt: "帮我看看当前屏幕上的内容，直接给出最关键的信息或建议。",
				attachScreen: true,
			},
		];
	}

	const state = ctx.isSelf ? undefined : ctx.appState;
	if (state && !state.isSecureField && state.flowProtection !== "sensitive_shield") {
		if (state.modalAlertText) suggestions.push({ id: "explain-modal", icon: "⚠️", label: "看看当前提示", prompt: "帮我解释当前应用的弹窗提示，并给出下一步操作建议。" });
		if (state.selectedText?.trim()) suggestions.push({ id: "explain-selection", icon: "🔎", label: "解释选中内容", prompt: "帮我解释当前选中的内容，提炼重点和可执行的建议。" });
		if (state.category === "terminal") suggestions.push({ id: "inspect-terminal", icon: "⌨️", label: state.activity === "terminal_busy" ? "分析运行中任务" : "看看终端状态", prompt: "根据当前终端命令、目录和运行状态，帮我判断任务进展与下一步。" });
		if (state.documentName || state.documentPath) suggestions.push({ id: "help-document", icon: "📄", label: "协助当前文档", prompt: "结合当前文档信息帮我梳理下一步；如果需要读取文件内容，请先使用可用的文件工具。" });
	}

	if (ctx.clipboardText && ctx.clipboardKind === "error") {
		suggestions.push({
			id: "fix-clipboard-error",
			icon: "🩹",
			label: "排查刚复制的报错",
			prompt: "帮我快速定位我剪贴板里这段报错的根因，并给出最直接的修复办法。",
			attachClipboard: true,
		});
	}

	if (ctx.isBrowser && !ctx.isSelf) {
		if (ctx.browserUrl) {
			suggestions.push({
				id: "summarize-page",
				icon: "📄",
				label: "总结当前网页",
				prompt: "请读取并帮我精炼总结我正在看的这个网页核心内容和关键结论。",
			});
		}
		suggestions.push({
			id: "explain-screen-browser",
			icon: "👁️",
			label: "看画面讲重点",
			prompt: "直接看看我现在浏览器屏幕上的画面，告诉我重点和值得注意的地方。",
			attachScreen: true,
		});
	} else if (!ctx.isSelf && DEV_APPS_RE.test(ctx.appName)) {
		suggestions.push({
			id: "inspect-dev-screen",
			icon: "👁️",
			label: "看代码/终端状态",
			prompt: "帮我看看我当前屏幕上的代码或终端输出，有没有问题或下一步建议？",
			attachScreen: true,
		});
	}

	if (ctx.clipboardHasImage) {
		suggestions.push({
			id: "analyze-clip-img",
			icon: "🖼️",
			label: "分析剪贴板截图",
			prompt: "帮我分析我刚复制的这张截图，直接说核心结论。",
			attachClipboardImage: true,
		});
	} else if (ctx.clipboardText && ctx.clipboardKind === "foreign") {
		suggestions.push({
			id: "translate-clip-foreign",
			icon: "🌐",
			label: "翻译并划重点",
			prompt: "请将我剪贴板里的英文内容翻译成自然流畅的中文，并在最后用 2-3 条列出核心要点。",
			attachClipboard: true,
		});
	} else if (ctx.clipboardText && ctx.clipboardKind === "code") {
		suggestions.push({
			id: "explain-clip-code",
			icon: "💡",
			label: "解释剪贴板代码",
			prompt: "帮我简洁解释一下剪贴板里这段代码在做什么，有没有隐患？",
			attachClipboard: true,
		});
	} else if (ctx.clipboardText && ctx.clipboardKind === "url") {
		const cleanUrl = extractClipboardUrl(ctx.clipboardText);
		if (cleanUrl && cleanUrl !== ctx.browserUrl) {
			suggestions.push({
				id: "open-clip-url",
				icon: "🌐",
				label: "浏览器打开链接",
				prompt: "",
				kind: "open_url",
				url: cleanUrl,
			});
			suggestions.push({
				id: "read-clip-url",
				icon: "🤖",
				label: "Agent 分析链接",
				prompt: `帮我读取并深度分析剪贴板里这个链接（${cleanUrl}）的内容并提炼重点。`,
				kind: "agent_prompt",
				attachClipboard: true,
			});
		}
	}

	if (!suggestions.some((s) => s.attachScreen)) {
		suggestions.push({
			id: "look-screen-any",
			icon: "👁️",
			label: "看我当前屏幕",
			prompt: "帮我看看当前屏幕上的画面，直接给我有用的分析和建议。",
			attachScreen: true,
		});
	}

	return suggestions.slice(0, 3);
}

export function formatAmbientContextForPrompt(
	ctx: DesktopAmbientContext | null,
	opts: { includeApp: boolean; includeClipboard: boolean },
): string {
	if (!ctx) return "";
	const lines: string[] = [];

	if (opts.includeApp && !ctx.isSelf && ctx.appName) {
		lines.push(`- 当前前台应用：${ctx.appName}`);
		if (ctx.windowTitle) lines.push(`- 窗口标题：${ctx.windowTitle}`);
		if (ctx.browserTitle && ctx.browserTitle !== ctx.windowTitle) {
			lines.push(`- 网页标题：${ctx.browserTitle}`);
		}
		if (ctx.browserUrl) lines.push(`- 当前网页 URL：${ctx.browserUrl}`);
		const state = ctx.appState;
		if (state) {
			lines.push(`- 应用状态：${state.summary}`);
			lines.push(`- 活动：${state.activity}；输入状态：${state.inputState}；专注保护：${state.flowProtection}`);
			if (!state.isSecureField && state.flowProtection !== "sensitive_shield") {
				if (state.documentPath || state.documentName) lines.push(`- 当前文档：${state.documentPath || state.documentName}`);
				if (state.selectedText) lines.push(`- 用户选中文字（类型: ${state.selectedTextKind ?? "text"}）：\n${state.selectedText.slice(0, 1800)}`);
				if (state.modalAlertText) lines.push(`- 当前弹窗：${state.modalAlertText.slice(0, 1000)}`);
				if (state.visibleHeadings?.length) lines.push(`- 可见标题：${state.visibleHeadings.join(" / ").slice(0, 800)}`);
				if (state.terminalCommand) lines.push(`- 终端命令：${state.terminalCommand.slice(0, 500)}`);
				if (state.terminalCwd) lines.push(`- 终端目录：${state.terminalCwd}`);
				if (state.terminalBusySec !== undefined) lines.push(`- 终端运行时长：${state.terminalBusySec} 秒`);
			}
		}
		if (ctx.screenOcrText) {
			lines.push(`- 屏幕可见文字（本地 Vision OCR 识别）：\n\`\`\`\n${ctx.screenOcrText.slice(0, 1200)}\n\`\`\``);
		}
	}

	if (opts.includeClipboard && ctx.clipboardText) {
		const clipped = ctx.clipboardText.slice(0, 1800);
		lines.push(`- 剪贴板内容（类型: ${ctx.clipboardKind ?? "text"}）：\n\`\`\`\n${clipped}\n\`\`\``);
	}

	if (lines.length === 0) return "";
	return `<ambient_desktop_context>\n用户正通过桌面悬浮伴侣向你提问，以下是用户当前 macOS 桌面环境感知快照：\n${lines.join("\n")}\n</ambient_desktop_context>`;
}
