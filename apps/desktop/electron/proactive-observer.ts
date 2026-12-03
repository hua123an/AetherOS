import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import type { MacRawForegroundInspection, MacWindowBounds } from "./mac-app-inspector.js";

const execFile = promisify(execFileCallback);

export type ClipboardKind = "error" | "url" | "code" | "foreign" | "text";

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

export interface TerminalTaskDoneSignal {
	appName: string;
	bundleId?: string;
	command: string;
	cwd?: string;
	durationSec: number;
	finishedAt: number;
}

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
	windowBounds?: MacWindowBounds;
	windowCount?: number;
	windowSubrole?: string;
	documentPath?: string;
	documentName?: string;
	focusedRole?: string;
	focusedLabel?: string;
	selectedText?: string;
	selectedTextKind?: ClipboardKind;
	focusedValueSnippet?: string;
	focusedTextLength?: number;
	cursorOffset?: number;
	modalAlertText?: string;
	visibleHeadings?: string[];
	terminalCommand?: string;
	terminalCwd?: string;
	terminalProbeStatus?: "busy" | "idle";
	terminalBusySec?: number;
	dwellSec?: number;
	summary: string;
}

export type ProactiveTriggerKind =
	| "clipboard_error"
	| "clipboard_code"
	| "clipboard_foreign"
	| "clipboard_url"
	| "clipboard_text"
	| "clipboard_image"
	| "selection_spotlight"
	| "app_modal_alert"
	| "terminal_task_done"
	| "social_notification"
	| "browser_dwell"
	| "app_context_enter"
	| "context_bounce"
	| "download_arrived"
	| "system_pressure"
	| "manual_scan";

export type ProactivePose = "surprised" | "reading" | "thinking" | "greeting";
export type ProactiveUrgency = "low" | "medium" | "high";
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

export interface SocialNotificationSignal {
	appName: string;
	displayName: string;
	bundleId: string;
	sender?: string;
	title?: string;
	body?: string;
	unreadCount?: number;
	unreadDelta?: number;
	importanceHint?: "low" | "medium" | "high";
	shouldOpenHint?: boolean;
	reasonHint?: string;
	source: "banner_ax" | "banner_ocr" | "dock_badge";
	observedAt: number;
}

export interface DesktopAmbientSnapshot {
	capturedAt: number;
	appName: string;
	bundleId?: string;
	windowTitle: string;
	browserUrl?: string;
	browserTitle?: string;
	isBrowser: boolean;
	isSelf: boolean;
	clipboardText?: string;
	clipboardKind?: ClipboardKind;
	clipboardHasImage: boolean;
	clipboardImageKey?: string;
	screenOcrText?: string;
	permissionHint?: string;
	appState?: ForegroundAppState;
}

export interface ProactiveNudgeRecord {
	id: string;
	triggerKind: ProactiveTriggerKind;
	urgency: ProactiveUrgency;
	pose: ProactivePose;
	badge: string;
	headline: string;
	whisper: string;
	bullets?: string[];
	copyText?: string;
	copyLabel?: string;
	saveMemoryText?: string;
	primaryAction: ProactiveAction;
	secondaryAction?: ProactiveAction;
	source: "ai" | "heuristic" | "instant";
	refining?: boolean;
	visionUsed?: boolean;
	webFetched?: boolean;
	memoryLinked?: boolean;
	createdAt: number;
	expiresAt: number;
	downloadFile?: { name: string; path: string; sizeBytes?: number };
	ambientContext?: DesktopAmbientSnapshot;
}

export interface ProactiveTriggerCandidate {
	triggerKind: ProactiveTriggerKind;
	fingerprint: string;
	priority: "high" | "medium" | "passive";
	dwellSec?: number;
	bounceCount?: number;
	recentTrail: string[];
	episodicStory?: string[];
	userPreferenceHint?: string;
	urlIntentBias?: "open_url" | "agent_prompt";
	selectionText?: string;
	selectionKind?: ClipboardKind;
	modalAlertText?: string;
	terminalTask?: TerminalTaskDoneSignal;
	downloadFile?: { name: string; path: string; ext: string; sizeBytes: number };
	systemAlert?: { kind: "memory" | "battery" | "disk"; summary: string; detail?: string };
	socialNotification?: SocialNotificationSignal;
	context: DesktopAmbientSnapshot;
}

export interface ProactivePreferenceEntry {
	accepted: number;
	dismissed: number;
	updatedAt: number;
}

export type ProactivePreferenceState = Record<string, ProactivePreferenceEntry>;

/**
 * Lightweight adaptive preference learner: tracks which triggers, apps, and web domains
 * the user accepts/copies vs repeatedly dismisses, damping noisy surfaces automatically.
 */
export class ProactivePreferenceLearner {
	private stats: ProactivePreferenceState;

	constructor(initial: ProactivePreferenceState = {}) {
		this.stats = { ...initial };
	}

	exportState(): ProactivePreferenceState {
		return { ...this.stats };
	}

	private keysFor(triggerKind: string, context?: DesktopAmbientSnapshot): string[] {
		const keys = [`trigger:${triggerKind}`];
		if (context?.appName && !context.isSelf) {
			keys.push(`app:${triggerKind}:${context.appName.toLowerCase()}`);
		}
		const host = safeHost(context?.browserUrl);
		if (host) {
			keys.push(`host:${triggerKind}:${host.toLowerCase()}`);
		}
		return keys;
	}

	record(triggerKind: string, outcome: "accepted" | "dismissed", context?: DesktopAmbientSnapshot, now = Date.now()): void {
		for (const key of this.keysFor(triggerKind, context)) {
			const prev = this.stats[key] ?? { accepted: 0, dismissed: 0, updatedAt: now };
			this.stats[key] = {
				accepted: prev.accepted + (outcome === "accepted" ? 1 : 0),
				dismissed: prev.dismissed + (outcome === "dismissed" ? 1 : 0),
				updatedAt: now,
			};
		}
	}

	shouldSuppressPassive(triggerKind: string, context?: DesktopAmbientSnapshot): boolean {
		if (
			triggerKind !== "browser_dwell"
			&& triggerKind !== "app_context_enter"
			&& triggerKind !== "context_bounce"
		) {
			return false;
		}
		const checkKeys = this.keysFor(triggerKind, context);

		for (const key of checkKeys) {
			const entry = this.stats[key];
			if (!entry) continue;
			if (entry.dismissed >= 3 && entry.accepted === 0) return true;
			if (entry.dismissed >= entry.accepted * 3 + 4) return true;
		}
		return false;
	}

	recordUrlIntent(intent: "open_url" | "agent_prompt", url?: string, now = Date.now()): void {
		const host = safeHost(url).toLowerCase();
		const bump = (key: string, chosen: boolean) => {
			const prev = this.stats[key] ?? { accepted: 0, dismissed: 0, updatedAt: now };
			this.stats[key] = {
				accepted: prev.accepted + (chosen ? 1 : 0),
				dismissed: prev.dismissed + (chosen ? 0 : 1),
				updatedAt: now,
			};
		};
		// accepted = open_url preference, dismissed = agent_prompt preference under `url_intent:*`
		bump("url_intent:__global__", intent === "open_url");
		if (host) bump(`url_intent:${host}`, intent === "open_url");
	}

	getPreferredUrlIntent(url?: string): "open_url" | "agent_prompt" | undefined {
		const host = safeHost(url).toLowerCase();
		const candidates = host ? [`url_intent:${host}`, "url_intent:__global__"] : ["url_intent:__global__"];
		for (const key of candidates) {
			const entry = this.stats[key];
			if (!entry) continue;
			const openCount = entry.accepted;
			const analyzeCount = entry.dismissed;
			if (openCount >= 2 && openCount >= analyzeCount + 1) return "open_url";
			if (analyzeCount >= 2 && analyzeCount >= openCount + 1) return "agent_prompt";
		}
		return undefined;
	}

	summarizeForPrompt(): string {
		const liked: string[] = [];
		const muted: string[] = [];
		const urlPref = this.getPreferredUrlIntent();
		for (const [key, entry] of Object.entries(this.stats)) {
			if (key.startsWith("url_intent:")) continue;
			const label = key.replace(/^(?:trigger|app|host):/, "");
			if (entry.accepted >= 2 && entry.accepted > entry.dismissed) liked.push(label);
			else if (entry.dismissed >= 2 && entry.dismissed > entry.accepted * 2) muted.push(label);
		}
		const parts: string[] = [];
		if (liked.length > 0) parts.push(`常采纳: ${liked.slice(0, 4).join("、")}`);
		if (muted.length > 0) parts.push(`常忽略: ${muted.slice(0, 4).join("、")}`);
		if (urlPref) parts.push(`复制链接习惯: ${urlPref === "open_url" ? "偏好直接浏览器打开" : "偏好让 Agent 分析"}`);
		return parts.join("；");
	}
}

export const CHROMIUM_BROWSERS = new Set([
	"Google Chrome",
	"Google Chrome Canary",
	"Brave Browser",
	"Microsoft Edge",
	"Arc",
	"Chromium",
	"Opera",
	"Vivaldi",
	"Dia",
	"Comet",
]);

export const SAFARI_BROWSERS = new Set([
	"Safari",
	"Safari Technology Preview",
]);

const DEV_APP_RE = /\b(code|cursor|windsurf|xcode|terminal|iterm|iterm2|warp|alacritty|kitty|wezterm|zed|intellij|webstorm|pycharm|ghostty|antigravity|sublime)\b/i;
const WORK_APP_RE = /\b(code|cursor|windsurf|xcode|terminal|iterm|iterm2|warp|alacritty|kitty|wezterm|zed|intellij|webstorm|pycharm|ghostty|antigravity|preview|figma|notion|obsidian|notes|pages|numbers|keynote|excel|word|powerpoint|mail|slack|wechat|feishu|lark|dingtalk|linear|postman|tableplus|docker)\b|预览|备忘录|微信|飞书|钉钉|邮件/i;
const SENSITIVE_APP_RE = /\b(1password|keychain|bitwarden|keepass|lastpass|dashlane|passwords|loginwindow|securityagent|system settings|system preferences)\b|钥匙串|系统设置|密码/i;
const SENSITIVE_URL_RE = /^(?:chrome|edge|arc|brave|about|file|vivaldi|opera):|\/(?:login|signin|sign-in|sign_in|oauth|sso|authorize|checkout|payment|banking|wallet)\b|(?:accounts\.google\.com|appleid\.apple\.com|alipay\.com|paypal\.com|checkout\.stripe\.com|id\.apple\.com)/i;
const SENSITIVE_SECRET_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b|\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,}\b|^\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*\S+/im;
const TRIVIAL_BROWSER_URL_RE = /^https?:\/\/(?:www\.)?(?:google\.[^/]+\/?$|bing\.com\/?$|baidu\.com\/?$|duckduckgo\.com\/?$|newtab\/?)/i;
const GENERIC_BROWSER_TITLE_RE = /^(?:new tab|untitled|新标签页|起始页|start page|google chrome|safari|arc|brave|microsoft edge|blank)$/i;

const DOWNLOAD_INTERESTING_EXTS = new Set([
	".pdf", ".docx", ".doc", ".xlsx", ".xls", ".csv", ".pptx", ".md", ".txt",
	".json", ".log", ".png", ".jpg", ".jpeg", ".webp", ".zip", ".tar", ".gz", ".tgz", ".dmg", ".pkg",
]);
const IGNORED_DOWNLOAD_SUFFIXES = [".crdownload", ".download", ".part", ".tmp"];

function shortHash(value: string): string {
	return createHash("sha1").update(value).digest("hex").slice(0, 14);
}

function clamp(text: string, maxLen: number): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	return [...cleaned].length > maxLen ? `${[...cleaned].slice(0, maxLen - 1).join("")}…` : cleaned;
}

function safeHost(url?: string): string {
	if (!url) return "";
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
}

function formatFileSize(bytes?: number): string {
	if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}

const BROWSER_FIRST_URL_RE = /(?:meeting\.tencent\.com|zoom\.us|meet\.google\.com|teams\.microsoft\.com|figma\.com|linear\.app|notion\.so|docs\.google\.com|feishu\.cn|larksuite\.com|bilibili\.com|youtube\.com|youtu\.be|douyin\.com|xiaohongshu\.com|taobao\.com|jd\.com|t\.cn\/|bit\.ly\/|dwz\.cn\/|^https?:\/\/(?:localhost|127\.0\.0\.1|192\.168\.|10\.))/i;
const ANALYZE_FIRST_URL_RE = /(?:github\.com\/[^/]+\/[^/]+\/(?:pull|issues|commit|blob|releases)|arxiv\.org|huggingface\.co\/papers|stackoverflow\.com|developer\.mozilla\.org|docs\.|mp\.weixin\.qq\.com|zhuanlan\.zhihu\.com|medium\.com|substack\.com|news\.ycombinator\.com)/i;
const SOCIAL_URGENT_RE = /(@我|@你|\[有人@我\]|提到了你|@all|@所有人|紧急|加急|马上|尽快|立刻|线上|故障|报错|崩溃|报警|挂了|P0|P1|生产|回电|电话|语音通话|视频通话|开会|会议|审批|待办|确认一下|付款|转账|验证码|截止|deadline|urgent|asap|incident|outage|production|call me)/i;
const SOCIAL_NOISE_RE = /(广告|优惠券|促销|抽奖|订阅号|服务通知|营销|红包提醒|签到|打卡|每日推送|热搜|推荐内容|newsletter|unsubscribe|promotion|noreply)/i;

export interface SocialAppDescriptor {
	bundleId: string;
	appName: string;
	displayName: string;
	aliases: string[];
}

export const SOCIAL_APP_CATALOG: SocialAppDescriptor[] = [
	{ bundleId: "com.tencent.xinWeChat", appName: "WeChat", displayName: "微信", aliases: ["微信", "wechat", "weixin"] },
	{ bundleId: "com.tencent.qq", appName: "QQ", displayName: "QQ", aliases: ["qq", "腾讯qq"] },
	{ bundleId: "com.electron.lark", appName: "Lark", displayName: "飞书", aliases: ["飞书", "feishu", "lark"] },
	{ bundleId: "com.bytedance.feishu", appName: "Feishu", displayName: "飞书", aliases: ["飞书", "feishu"] },
	{ bundleId: "com.larksuite.larkApp", appName: "Lark", displayName: "飞书", aliases: ["飞书", "lark"] },
	{ bundleId: "com.alibaba.DingTalkMac", appName: "DingTalk", displayName: "钉钉", aliases: ["钉钉", "dingtalk"] },
	{ bundleId: "com.tencent.WeWorkMac", appName: "WeCom", displayName: "企业微信", aliases: ["企业微信", "wecom", "wework", "wxwork"] },
	{ bundleId: "com.tinyspeck.slackmacgap", appName: "Slack", displayName: "Slack", aliases: ["slack"] },
	{ bundleId: "com.hnc.Discord", appName: "Discord", displayName: "Discord", aliases: ["discord"] },
	{ bundleId: "ru.keepcoder.Telegram", appName: "Telegram", displayName: "Telegram", aliases: ["telegram"] },
	{ bundleId: "org.telegram.desktop", appName: "Telegram", displayName: "Telegram", aliases: ["telegram"] },
	{ bundleId: "com.apple.MobileSMS", appName: "Messages", displayName: "信息", aliases: ["信息", "messages", "imessage"] },
	{ bundleId: "com.apple.mail", appName: "Mail", displayName: "邮件", aliases: ["邮件", "mail"] },
	{ bundleId: "net.whatsapp.WhatsApp", appName: "WhatsApp", displayName: "WhatsApp", aliases: ["whatsapp"] },
];

export function matchSocialApp(nameOrBundleId?: string): SocialAppDescriptor | undefined {
	if (!nameOrBundleId) return undefined;
	const lower = nameOrBundleId.trim().toLowerCase();
	if (!lower) return undefined;
	return SOCIAL_APP_CATALOG.find(
		(entry) =>
			entry.bundleId.toLowerCase() === lower
			|| entry.appName.toLowerCase() === lower
			|| entry.displayName.toLowerCase() === lower
			|| entry.aliases.some((alias) => lower === alias.toLowerCase()),
	);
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

export function inferClipboardUrlIntent(
	url: string,
	ctx: DesktopAmbientSnapshot,
	bias?: "open_url" | "agent_prompt",
): { prefer: "open_url" | "agent_prompt"; reason: string; analyzePrompt: string } {
	const host = safeHost(url) || "这个链接";
	const isGithub = /github\.com/i.test(url);
	const isPaper = /arxiv\.org|huggingface\.co\/papers/i.test(url);
	const analyzePrompt = isGithub
		? `请读取并深度分析剪贴板里的这个 GitHub 链接（${url}），总结核心改动、设计思路和值得关注的风险或用法。`
		: isPaper
			? `请读取并速读剪贴板里的这篇论文链接（${url}），提炼研究问题、核心方法与关键结论。`
			: `请帮我读取并分析剪贴板里的这个链接（${url}），精炼总结核心内容、关键观点和可执行要点。`;

	if (bias === "open_url") {
		return { prefer: "open_url", reason: `你平时常直接在浏览器打开 ${host}`, analyzePrompt };
	}
	if (bias === "agent_prompt") {
		return { prefer: "agent_prompt", reason: `你平时常先让我分析 ${host} 内容`, analyzePrompt };
	}
	if (BROWSER_FIRST_URL_RE.test(url)) {
		return { prefer: "open_url", reason: "像是会议/应用/视频或本地开发地址，更适合直接浏览器打开", analyzePrompt };
	}
	if (ANALYZE_FIRST_URL_RE.test(url)) {
		return { prefer: "agent_prompt", reason: "像是技术文档/文章/PR，可以先让我快速提炼重点", analyzePrompt };
	}
	if (!ctx.isBrowser && ctx.appName && /(wechat|微信|qq|feishu|飞书|lark|dingtalk|钉钉|slack|telegram|discord|terminal|iterm|warp|notes|备忘录)/i.test(ctx.appName)) {
		return { prefer: "open_url", reason: `刚从 ${ctx.appName} 复制，可直接浏览器打开或先让 Agent 分析`, analyzePrompt };
	}
	return { prefer: "open_url", reason: "可以直接浏览器打开，或让 Agent 先帮你读完分析", analyzePrompt };
}

export function assessSocialNotificationImportance(notif: {
	sender?: string;
	title?: string;
	body?: string;
	unreadDelta?: number;
	source?: string;
}): { importance: "low" | "medium" | "high"; shouldOpen: boolean; reason: string } {
	const combined = [notif.sender, notif.title, notif.body].filter(Boolean).join(" ");
	if (SOCIAL_URGENT_RE.test(combined)) {
		return {
			importance: "high",
			shouldOpen: true,
			reason: /@我|@你|有人@我|提到了你/i.test(combined)
				? "有人直接 @ 了你，建议切过去看"
				: "内容含紧急/待办/线上关键信息，建议立刻打开确认",
		};
	}
	if (combined && SOCIAL_NOISE_RE.test(combined)) {
		return {
			importance: "low",
			shouldOpen: false,
			reason: "疑似推广、订阅号或低优先级通知，无需打断当前工作",
		};
	}
	if ((notif.unreadDelta ?? 0) >= 3) {
		return {
			importance: "high",
			shouldOpen: true,
			reason: `短时间连续收到 +${notif.unreadDelta} 条消息，可能有急事找你`,
		};
	}
	return {
		importance: "medium",
		shouldOpen: Boolean(notif.body),
		reason: notif.body ? "收到新消息，可先看摘要决定是否切换过去" : "检测到未读消息增加，可按当前专注度决定是否打开",
	};
}

export function classifyClipboardText(raw: string): ClipboardKind {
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
	if (text.length <= 280 && extractClipboardUrl(text)) {
		return "url";
	}
	if (text.length >= 65 && text.length <= 2400) {
		const words = text.split(/\s+/).filter(Boolean);
		const latinLetters = (text.match(/[A-Za-z]/g) ?? []).length;
		const cjkChars = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
		if (words.length >= 10 && latinLetters / text.length >= 0.58 && cjkChars / text.length < 0.08) {
			return "foreign";
		}
	}
	return "text";
}

const IDE_APP_RE = /\b(code|cursor|windsurf|xcode|zed|intellij|webstorm|pycharm|antigravity|sublime|android studio|nova)\b/i;
const TERMINAL_APP_RE = /\b(terminal|iterm|iterm2|warp|alacritty|kitty|wezterm|ghostty|hyper)\b|终端/i;
const DOCS_APP_RE = /\b(preview|obsidian|notion|notes|pages|numbers|keynote|word|excel|powerpoint|typora|craft|bear|ulysses|textedit|linear|jira)\b|预览|备忘录|文本编辑/i;
const DESIGN_APP_RE = /\b(figma|sketch|photoshop|illustrator|blender|canva|framer|pixelmator)\b/i;
const MEETING_APP_RE = /\b(zoom\.us|zoom|facetime|tencentmeeting|wemeet|voov|teams|webex)\b|腾讯会议|飞书会议/i;
const MEETING_URL_RE = /(?:meet\.google\.com|zoom\.us\/j\/|meeting\.tencent\.com|teams\.microsoft\.com\/l\/meetup|vc\.feishu\.cn|huddle)/i;
const MEDIA_APP_RE = /\b(iina|vlc|quicktime|spotify|music|tv|netflix|mpv)\b|音乐|网易云音乐|爱奇艺|腾讯视频/i;
const MEDIA_URL_RE = /(?:youtube\.com\/watch|bilibili\.com\/video|netflix\.com\/watch|twitch\.tv\/|v\.qq\.com|iqiyi\.com)/i;
const FINDER_APP_RE = /^(?:finder|访达)$/i;
const TEXT_INPUT_ROLE_RE = /^AX(?:TextField|TextArea|SearchField|ComboBox|TextEditor)$/i;
const MODAL_ACTIONABLE_RE = /(error|failed|failure|unable|cannot|can't|denied|permission|conflict|crash|exception|timeout|timed out|invalid|missing|corrupt|warning|alert|错误|失败|无法|拒绝|权限|冲突|崩溃|异常|超时|警告|未找到|不可用|断开|无响应)/i;
const MODAL_BENIGN_PICKER_RE = /^(?:open|save|save as|export|import|打开|存储|另存为|导出|导入|选择文件)$/i;

export function classifyAppCategory(appName?: string, bundleId?: string, isBrowser?: boolean, browserUrl?: string): AppCategory {
	const name = (appName ?? "").trim();
	const bid = (bundleId ?? "").trim();
	const combined = `${name} ${bid}`;
	if (MEETING_APP_RE.test(combined) || (browserUrl && MEETING_URL_RE.test(browserUrl))) return "meeting";
	if (isBrowser) return "browser";
	if (TERMINAL_APP_RE.test(combined)) return "terminal";
	if (IDE_APP_RE.test(combined)) return "ide";
	if (matchSocialApp(bid) || matchSocialApp(name)) return "social";
	if (FINDER_APP_RE.test(name) || bid === "com.apple.finder") return "finder";
	if (DESIGN_APP_RE.test(combined)) return "design";
	if (MEDIA_APP_RE.test(combined)) return "media";
	if (DOCS_APP_RE.test(combined)) return "docs";
	return "other";
}

export function isActionableModalAlert(text?: string): boolean {
	if (!text) return false;
	const trimmed = text.trim();
	if (trimmed.length < 12) return false;
	if (MODAL_BENIGN_PICKER_RE.test(trimmed)) return false;
	return MODAL_ACTIONABLE_RE.test(trimmed);
}

function normalizeFocusedRole(rawRole?: string, category?: AppCategory): string | undefined {
	if (!rawRole) return undefined;
	if (rawRole === "AXSearchField") return "search";
	if (rawRole === "AXTextArea" && category === "ide") return "code_editor";
	if (TEXT_INPUT_ROLE_RE.test(rawRole)) return "text_input";
	if (rawRole === "AXWebArea") return "web_content";
	if (rawRole === "AXOutline" || rawRole === "AXList" || rawRole === "AXTable") return "list";
	if (rawRole === "AXButton" || rawRole === "AXMenuButton") return "button";
	if (rawRole === "AXSheet" || rawRole === "AXDialog") return "dialog";
	return rawRole.replace(/^AX/, "").toLowerCase();
}

export interface ForegroundStateInput {
	appName: string;
	bundleId?: string;
	pid?: number;
	axTrusted?: boolean;
	windowId?: number;
	windowTitle: string;
	windowSubrole?: string;
	windowBounds?: MacWindowBounds;
	windowCount?: number;
	isFullscreen?: boolean;
	isSecureField?: boolean;
	isBrowser: boolean;
	isSelf: boolean;
	browserUrl?: string;
	browserTitle?: string;
	documentPath?: string;
	focusedRole?: string;
	focusedLabel?: string;
	selectedText?: string;
	focusedValueSnippet?: string;
	focusedTextLength?: number;
	cursorOffset?: number;
	modalAlertText?: string;
	visibleHeadings?: string[];
	terminalCommand?: string;
	terminalCwd?: string;
	terminalProbeStatus?: "busy" | "idle";
}

/**
 * Stateful foreground app tracker that turns raw macOS inspections into semantic activity state,
 * typing/meeting/media/sensitive flow shields, and long-running terminal completion events.
 */
export class ForegroundAppStateTracker {
	private currentAppKey = "";
	private appEnteredAt = 0;
	private lastFocusSig = "";
	private lastTextLen: number | undefined;
	private lastCursorOffset: number | undefined;
	private lastTypingAt = Number.NEGATIVE_INFINITY;
	private activeTerminalTasks = new Map<string, { appName: string; bundleId?: string; command: string; cwd?: string; startedAt: number }>();

	private readonly typingShieldMs: number;
	private readonly terminalTaskMinSec: number;

	constructor(opts: { typingShieldMs?: number; terminalTaskMinSec?: number } = {}) {
		this.typingShieldMs = opts.typingShieldMs ?? 4_200;
		this.terminalTaskMinSec = opts.terminalTaskMinSec ?? 12;
	}

	update(input: ForegroundStateInput, now = Date.now()): { appState: ForegroundAppState; completedTerminalTask?: TerminalTaskDoneSignal } {
		const category = classifyAppCategory(input.appName, input.bundleId, input.isBrowser, input.browserUrl);
		const appKey = `${input.bundleId || input.appName}|${input.documentPath || input.browserUrl || input.windowTitle}`;
		if (appKey !== this.currentAppKey) {
			this.currentAppKey = appKey;
			this.appEnteredAt = now;
		}
		const dwellSec = Math.max(0, Math.round((now - this.appEnteredAt) / 1000));

		const sensitive =
			input.isSecureField === true
			|| (Boolean(input.appName) && SENSITIVE_APP_RE.test(input.appName))
			|| (Boolean(input.bundleId) && SENSITIVE_APP_RE.test(input.bundleId!))
			|| (Boolean(input.windowTitle) && SENSITIVE_APP_RE.test(input.windowTitle))
			|| (Boolean(input.browserUrl) && SENSITIVE_URL_RE.test(input.browserUrl!))
			|| (Boolean(input.selectedText) && SENSITIVE_SECRET_RE.test(input.selectedText!));

		const focusedRole = normalizeFocusedRole(input.focusedRole, category);
		const isEditableRole = focusedRole === "text_input" || focusedRole === "code_editor" || focusedRole === "search";
		const focusSig = `${appKey}|${input.focusedRole || ""}|${input.focusedLabel || ""}`;

		if (!sensitive && isEditableRole) {
			const sameControl = focusSig === this.lastFocusSig;
			if (!sameControl) this.lastTypingAt = Number.NEGATIVE_INFINITY;
			const lenChanged =
				typeof input.focusedTextLength === "number"
				&& typeof this.lastTextLen === "number"
				&& input.focusedTextLength !== this.lastTextLen;
			const cursorMoved =
				typeof input.cursorOffset === "number"
				&& typeof this.lastCursorOffset === "number"
				&& input.cursorOffset !== this.lastCursorOffset
				&& !input.selectedText;
			if (sameControl && (lenChanged || cursorMoved)) {
				this.lastTypingAt = now;
			}
		}
		this.lastFocusSig = focusSig;
		this.lastTextLen = input.focusedTextLength;
		this.lastCursorOffset = input.cursorOffset;

		const safeSelectedText = !sensitive && input.selectedText && input.selectedText.trim().length >= 2
			? input.selectedText.trim()
			: undefined;
		const selectedTextKind = safeSelectedText ? classifyClipboardText(safeSelectedText) : undefined;
		const isTypingNow = !sensitive && isEditableRole && now - this.lastTypingAt <= this.typingShieldMs && !safeSelectedText;

		const inputState: InputActivityState = isTypingNow
			? "typing"
			: safeSelectedText
				? "selecting"
				: dwellSec >= 2
					? "reading"
					: "idle";

		const isWatchingFullscreenMedia =
			!sensitive
			&& input.isFullscreen === true
			&& (category === "media" || (input.isBrowser && Boolean(input.browserUrl) && MEDIA_URL_RE.test(input.browserUrl!)));

		const flowProtection: FlowProtectionState = sensitive
			? "sensitive_shield"
			: category === "meeting"
				? "meeting_dnd"
				: isWatchingFullscreenMedia
					? "media_dnd"
					: inputState === "typing"
						? "typing_shield"
						: "normal";

		// Track foreground terminal commands and detect long-running task completion
		let completedTerminalTask: TerminalTaskDoneSignal | undefined;
		let terminalBusySec: number | undefined;
		if (category === "terminal" && !input.isSelf) {
			const termKey = String(input.pid ?? input.bundleId ?? input.appName);
			const prevTask = this.activeTerminalTasks.get(termKey);
			const currentCmd = input.terminalCommand?.trim();
			if (currentCmd) {
				if (prevTask && prevTask.command === currentCmd) {
					terminalBusySec = Math.max(1, Math.round((now - prevTask.startedAt) / 1000));
				} else {
					this.activeTerminalTasks.set(termKey, {
						appName: input.appName,
						bundleId: input.bundleId,
						command: currentCmd,
						cwd: input.terminalCwd,
						startedAt: now,
					});
					terminalBusySec = 1;
				}
			} else if (prevTask && input.terminalProbeStatus === "idle") {
				this.activeTerminalTasks.delete(termKey);
				const dur = Math.round((now - prevTask.startedAt) / 1000);
				if (dur >= this.terminalTaskMinSec) {
					completedTerminalTask = {
						appName: prevTask.appName,
						bundleId: prevTask.bundleId,
						command: prevTask.command,
						cwd: prevTask.cwd,
						durationSec: dur,
						finishedAt: now,
					};
				}
			} else if (prevTask) {
				// An unknown/failed probe breaks continuity; do not infer a later completion.
				this.activeTerminalTasks.delete(termKey);
			}
		}

		const documentName = input.documentPath ? basename(input.documentPath) : undefined;
		const activity: AppActivityState = (() => {
			if (category === "meeting") return "meeting";
			if (isWatchingFullscreenMedia || category === "media") return "watching_media";
			if (category === "terminal") return input.terminalCommand ? "terminal_busy" : "debugging";
			if (focusedRole === "search") return "searching";
			if (category === "ide") return inputState === "typing" ? "coding" : selectedTextKind === "error" ? "debugging" : "coding";
			if (category === "social") return "chatting";
			if (category === "docs") return inputState === "typing" ? "writing" : "reading";
			if (category === "browser") return inputState === "typing" ? "writing" : dwellSec >= 4 ? "reading" : "browsing";
			return inputState === "typing" ? "writing" : "idle";
		})();

		const summary = this.formatSummary({
			appName: input.appName,
			category,
			activity,
			inputState,
			flowProtection,
			windowTitle: input.windowTitle,
			browserTitle: input.browserTitle,
			documentName,
			terminalCommand: input.terminalCommand,
			terminalBusySec,
			selectedLen: safeSelectedText?.length ?? 0,
			hasModal: isActionableModalAlert(input.modalAlertText),
		});

		const appState: ForegroundAppState = {
			...(input.pid ? { pid: input.pid } : {}),
			...(typeof input.axTrusted === "boolean" ? { axTrusted: input.axTrusted } : {}),
			category,
			activity,
			inputState,
			flowProtection,
			...(input.isFullscreen ? { isFullscreen: true } : {}),
			...(input.isSecureField ? { isSecureField: true } : {}),
			...(input.windowId ? { windowId: input.windowId } : {}),
			...(input.windowBounds ? { windowBounds: input.windowBounds } : {}),
			...(typeof input.windowCount === "number" ? { windowCount: input.windowCount } : {}),
			...(input.windowSubrole ? { windowSubrole: input.windowSubrole } : {}),
			...(input.documentPath ? { documentPath: input.documentPath } : {}),
			...(documentName ? { documentName } : {}),
			...(focusedRole ? { focusedRole } : {}),
			...(input.focusedLabel && !sensitive ? { focusedLabel: input.focusedLabel } : {}),
			...(safeSelectedText ? { selectedText: safeSelectedText, selectedTextKind } : {}),
			...(input.focusedValueSnippet && !sensitive ? { focusedValueSnippet: input.focusedValueSnippet } : {}),
			...(typeof input.focusedTextLength === "number" && !sensitive ? { focusedTextLength: input.focusedTextLength } : {}),
			...(typeof input.cursorOffset === "number" && !sensitive ? { cursorOffset: input.cursorOffset } : {}),
			...(input.modalAlertText && !sensitive ? { modalAlertText: input.modalAlertText } : {}),
			...(input.visibleHeadings?.length && !sensitive ? { visibleHeadings: input.visibleHeadings } : {}),
			...(input.terminalCommand && !sensitive ? { terminalCommand: input.terminalCommand } : {}),
			...(input.terminalCwd && !sensitive ? { terminalCwd: input.terminalCwd } : {}),
			...(typeof terminalBusySec === "number" ? { terminalBusySec } : {}),
			dwellSec,
			summary,
		};

		return { appState, ...(completedTerminalTask ? { completedTerminalTask } : {}) };
	}

	private formatSummary(p: {
		appName: string;
		category: AppCategory;
		activity: AppActivityState;
		inputState: InputActivityState;
		flowProtection: FlowProtectionState;
		windowTitle: string;
		browserTitle?: string;
		documentName?: string;
		terminalCommand?: string;
		terminalBusySec?: number;
		selectedLen: number;
		hasModal: boolean;
	}): string {
		if (!p.appName) return "";
		if (p.flowProtection === "sensitive_shield") return `🔒 ${clamp(p.appName, 14)} · 隐私保护中`;
		if (p.flowProtection === "meeting_dnd") return `🎥 ${clamp(p.appName, 14)} · 会议勿扰`;
		if (p.flowProtection === "media_dnd") return `🎬 ${clamp(p.appName, 14)} · 观影勿扰`;
		if (p.hasModal) return `⚠️ ${clamp(p.appName, 12)} · 检测到弹窗`;
		if (p.category === "terminal" && p.terminalCommand) {
			return `⌨️ ${clamp(p.appName, 10)} · 运行 ${clamp(p.terminalCommand, 16)}${p.terminalBusySec && p.terminalBusySec >= 3 ? ` (${p.terminalBusySec}s)` : ""}`;
		}
		if (p.selectedLen >= 4) {
			return `✨ ${clamp(p.appName, 12)} · 已划选 ${p.selectedLen} 字`;
		}
		if (p.documentName) {
			const verb = p.inputState === "typing" ? "编辑" : "查看";
			return `${p.category === "ide" ? "💻" : "📄"} ${clamp(p.appName, 11)} · ${verb} ${clamp(p.documentName, 16)}`;
		}
		if (p.category === "browser") {
			const title = clamp(p.browserTitle || p.windowTitle || "", 18);
			const verb = p.activity === "searching" ? "搜索" : p.inputState === "typing" ? "输入" : "浏览";
			return title ? `🌐 ${clamp(p.appName, 10)} · ${verb} ${title}` : `🌐 ${clamp(p.appName, 14)}`;
		}
		if (p.category === "social") {
			const verb = p.inputState === "typing" ? "正在回复" : "查看聊天";
			const win = clamp(p.windowTitle || "", 14);
			return win && win !== p.appName ? `💬 ${clamp(p.appName, 10)} · ${verb} ${win}` : `💬 ${clamp(p.appName, 12)} · ${verb}`;
		}
		const icon = p.category === "ide" ? "💻" : p.category === "terminal" ? "⌨️" : p.category === "docs" ? "📄" : p.category === "design" ? "🎨" : p.category === "finder" ? "📁" : "🖥️";
		const win = clamp(p.windowTitle || "", 18);
		return win && win !== p.appName ? `${icon} ${clamp(p.appName, 12)} · ${win}` : `${icon} ${clamp(p.appName, 16)}`;
	}
}

export function isSensitiveSnapshot(snap: DesktopAmbientSnapshot): boolean {
	if (snap.appState?.isSecureField || snap.appState?.flowProtection === "sensitive_shield") return true;
	if (snap.appName && SENSITIVE_APP_RE.test(snap.appName)) return true;
	if (snap.windowTitle && SENSITIVE_APP_RE.test(snap.windowTitle)) return true;
	if (snap.browserUrl && SENSITIVE_URL_RE.test(snap.browserUrl)) return true;
	if (snap.clipboardText && SENSITIVE_SECRET_RE.test(snap.clipboardText)) return true;
	if (snap.appState?.selectedText && SENSITIVE_SECRET_RE.test(snap.appState.selectedText)) return true;
	return false;
}

function appCategory(snap: DesktopAmbientSnapshot): "dev" | "browser" | "self" | "other" {
	if (snap.isSelf) return "self";
	if (snap.isBrowser) return "browser";
	if (DEV_APP_RE.test(snap.appName)) return "dev";
	return "other";
}

function surfaceLabel(snap: DesktopAmbientSnapshot): string {
	if (snap.isBrowser) {
		const title = (snap.browserTitle || snap.windowTitle || "").trim();
		return title ? `${snap.appName}: ${title.slice(0, 32)}` : snap.appName;
	}
	return snap.windowTitle ? `${snap.appName}: ${snap.windowTitle.slice(0, 28)}` : snap.appName;
}

/**
 * Build a zero-latency (<5ms) contextual proactive nudge right inside Electron so
 * Sakurana responds immediately while the Pi SDK AI Brain refines it in parallel!
 */
export function buildInstantProactiveNudge(
	candidate: ProactiveTriggerCandidate,
	now = Date.now(),
): ProactiveNudgeRecord | null {
	const ctx = candidate.context;
	const make = (
		urgency: ProactiveUrgency,
		pose: ProactivePose,
		badge: string,
		headline: string,
		whisper: string,
		primaryAction: ProactiveAction,
		secondaryAction?: ProactiveAction,
	): ProactiveNudgeRecord => ({
		id: `nudge-${randomUUID().slice(0, 8)}`,
		triggerKind: candidate.triggerKind,
		urgency,
		pose,
		badge,
		headline: clamp(headline, 20),
		whisper: clamp(whisper, 76),
		primaryAction,
		...(secondaryAction ? { secondaryAction } : {}),
		source: "instant",
		refining: true,
		createdAt: now,
		expiresAt: now + 24_000,
		...(candidate.downloadFile ? { downloadFile: candidate.downloadFile } : {}),
		ambientContext: ctx,
	});

	switch (candidate.triggerKind) {
		case "clipboard_error": {
			const firstLine = (ctx.clipboardText ?? "")
				.split(/\r?\n/)
				.map((l) => l.trim())
				.find((l) => l.length > 4) ?? "报错信息";
			return make(
				"high",
				"surprised",
				"📋 剪贴板报错",
				"抓到一条报错",
				`看到「${clamp(firstLine, 28)}」，要我直接定位根因并给修法吗？`,
				{
					label: "🩹 立即排查",
					prompt: "帮我快速定位我剪贴板里这段报错的根本原因，并给出最直接可执行的修复步骤。",
					attachClipboard: true,
				},
				{
					label: "👁️ 顺便看屏",
					prompt: "结合我当前屏幕画面和剪贴板里的报错，一起定位问题并给出修法。",
					attachClipboard: true,
					attachScreen: true,
				},
			);
		}
		case "clipboard_image":
			return make(
				"high",
				"greeting",
				"🖼️ 刚复制截图",
				"看到你刚截了图",
				"要我直接帮你分析这张截图的重点、找问题，还是提取里面文字？",
				{
					label: "🖼️ 分析截图",
					prompt: "帮我分析刚复制的这张截图，直接说出最关键的结论、问题点或建议。",
					attachClipboardImage: true,
				},
				{
					label: "📝 提取文字",
					prompt: "请准确提取刚复制的这张截图里的全部关键文字，并做简洁整理。",
					attachClipboardImage: true,
				},
			);
		case "clipboard_foreign": {
			const preview = clamp(ctx.clipboardText ?? "", 26);
			return make(
				"medium",
				"reading",
				"🌐 剪贴板英文",
				"复制了一段英文",
				`看到「${preview}」，要我直接翻成地道中文并划出重点吗？`,
				{
					label: "🌐 翻译划重点",
					prompt: "请将我剪贴板里的英文内容翻译成自然流畅的中文，并在最后用 2-3 条列出核心要点。",
					attachClipboard: true,
				},
				{
					label: "💡 深入解读",
					prompt: "帮我用中文通俗解释剪贴板这段英文背后的概念和关键逻辑。",
					attachClipboard: true,
				},
			);
		}
		case "clipboard_code":
			return make(
				"medium",
				"thinking",
				"💻 剪贴板代码",
				"看到一段代码",
				"刚复制了一段代码，要我帮你速览逻辑、找潜在坑还是优化写法？",
				{
					label: "💡 解释查漏",
					prompt: "请简洁解释剪贴板这段代码的逻辑，顺便指出潜在 bug 或边界风险。",
					attachClipboard: true,
				},
				{
					label: "🛠️ 优化改写",
					prompt: "帮我审查并优化剪贴板里这段代码，给出更清晰稳健的版本。",
					attachClipboard: true,
				},
			);
		case "clipboard_url": {
			const cleanUrl = extractClipboardUrl(ctx.clipboardText) || (ctx.clipboardText ?? "").trim();
			const host = safeHost(cleanUrl) || "网页链接";
			const intent = inferClipboardUrlIntent(cleanUrl, ctx, candidate.urlIntentBias);
			const openAction: ProactiveAction = {
				label: "🌐 浏览器打开",
				prompt: "",
				kind: "open_url",
				url: cleanUrl,
			};
			const analyzeAction: ProactiveAction = {
				label: "🤖 Agent 分析",
				prompt: intent.analyzePrompt,
				kind: "agent_prompt",
				attachClipboard: true,
			};
			const primary = intent.prefer === "open_url" ? openAction : analyzeAction;
			const secondary = intent.prefer === "open_url" ? analyzeAction : openAction;
			return make(
				"medium",
				"reading",
				`🔗 ${clamp(host, 14)}`,
				intent.prefer === "open_url" ? "要直接打开这个链接吗？" : "要我先帮你分析这个链接吗？",
				`${intent.reason}（${clamp(host, 22)}）`,
				primary,
				secondary,
			);
		}
		case "social_notification": {
			const notif = candidate.socialNotification;
			if (!notif) return null;
			const assessment = assessSocialNotificationImportance(notif);
			const appLabel = clamp(notif.displayName || notif.appName, 10);
			const senderPart = notif.sender ? `「${clamp(notif.sender, 12)}」` : "";
			const bodyPart = notif.body
				? `：${clamp(notif.body, 32)}`
				: notif.unreadDelta && notif.unreadDelta > 0
					? `新增 ${notif.unreadDelta} 条未读`
					: "有新消息";
			const openAppAction: ProactiveAction = {
				label: `💬 打开${appLabel}`,
				prompt: "",
				kind: "activate_app",
				appName: notif.appName,
				bundleId: notif.bundleId,
			};
			const analyzeAction: ProactiveAction = {
				label: notif.body ? "✍️ 分析/拟回复" : "✨ 帮我判断",
				prompt: notif.body
					? `我在「${notif.displayName}」收到一条新消息（发送方：${notif.sender || notif.title || "未知"}，内容：${notif.body}）。请分析是否重要、是否需要现在处理，并帮我拟 2 条简洁回复草稿。`
					: `我在「${notif.displayName}」新增了 ${notif.unreadDelta ?? 1} 条未读消息，当前我正在用 ${ctx.appName}。请帮我判断现在是否需要切过去看。`,
				kind: "agent_prompt",
			};
			return make(
				assessment.importance,
				assessment.importance === "high" ? "surprised" : "greeting",
				`💬 ${appLabel}新通知`,
				assessment.importance === "high" ? `${appLabel}重要消息 · 建议看` : `${appLabel}有新消息`,
				`${senderPart}${bodyPart} · ${assessment.reason}`,
				assessment.shouldOpen ? openAppAction : analyzeAction,
				assessment.shouldOpen ? analyzeAction : openAppAction,
			);
		}
		case "clipboard_text": {
			const preview = clamp(ctx.clipboardText ?? "", 24);
			return make(
				"medium",
				"thinking",
				"📋 刚复制文本",
				"看到你刚复制了内容",
				`关于「${preview}」，要我帮你提炼重点、回答问题还是润色？`,
				{
					label: "✨ 帮我分析",
					prompt: "结合我当前上下文，帮我分析、解答或提炼我刚复制的这段剪贴板内容。",
					attachClipboard: true,
				},
				{
					label: "✍️ 润色整理",
					prompt: "帮我把我剪贴板里这段文字梳理清晰并润色得更专业自然。",
					attachClipboard: true,
				},
			);
		}
		case "download_arrived": {
			const file = candidate.downloadFile;
			if (!file?.name) return null;
			const sizeStr = formatFileSize(file.sizeBytes);
			return make(
				"high",
				"greeting",
				"📥 新下载文件",
				"刚下载完一个文件",
				`检测到 ${clamp(file.name, 22)}${sizeStr ? ` (${sizeStr})` : ""}，要我直接帮你速读或检查内容吗？`,
				{
					label: "📑 帮我分析",
					prompt: `我刚刚下载了文件「${file.name}」（完整路径：${file.path}）。请读取或检查这个文件，帮我提炼核心内容、关键发现或下一步建议。`,
					filePath: file.path,
				},
				{
					label: "👁️ 结合当前屏",
					prompt: `结合我当前屏幕画面，帮我处理刚下载的文件「${file.name}」（路径：${file.path}）。`,
					attachScreen: true,
					filePath: file.path,
				},
			);
		}
		case "context_bounce": {
			const count = candidate.bounceCount ?? 3;
			return make(
				"medium",
				"thinking",
				"🔁 频繁切屏",
				"好像卡在某个问题上了？",
				`看你在开发工具和浏览器间来回切了 ${count} 次，要我直接看屏帮你定位吗？`,
				{
					label: "👁️ 看屏帮查",
					prompt: "我刚才在开发工具和浏览器之间反复切换查问题。请看看我当前屏幕，帮我快速理清卡点并给出直接方案。",
					attachScreen: true,
				},
				{
					label: "🩹 查剪贴板",
					prompt: "帮我看看当前上下文和剪贴板里的线索，定位我刚才在排查的问题。",
					attachClipboard: true,
				},
			);
		}
		case "browser_dwell": {
			const url = ctx.browserUrl ?? "";
			const title = (ctx.browserTitle || ctx.windowTitle || "").trim();
			const host = safeHost(url);
			const shortTitle = clamp(title || host || ctx.appName, 24);
			const isGithub = /github\.com/i.test(url);
			const isPaper = /arxiv\.org|huggingface\.co\/papers|scholar\.google/i.test(url);
			const isVideo = /youtube\.com\/watch|bilibili\.com\/video/i.test(url);
			const badge = `🌐 ${clamp(ctx.appName, 12)}`;
			const whisper = isGithub
				? `看到你在看 GitHub「${shortTitle}」，要我帮你拆解要点或对照本地代码吗？`
				: isPaper
					? `在看论文「${shortTitle}」？要我帮你提炼核心方法和实验结论吗？`
					: isVideo
						? `在看「${shortTitle}」，要我结合画面帮你做重点速记吗？`
						: `看到你在看「${shortTitle}」，要我帮你速读总结或看画面讲重点吗？`;
			return make(
				"low",
				"reading",
				badge,
				isGithub ? "浏览 GitHub 页面" : isPaper ? "正在读论文" : "正在看这个网页",
				whisper,
				url
					? {
							label: isGithub ? "📄 拆解要点" : isPaper ? "📑 论文速读" : "📄 总结网页",
							prompt: `请读取并帮我精炼总结我正在看的这个网页（${title || url}）的核心内容、关键结论和值得关注的点。`,
						}
					: {
							label: "👁️ 看屏讲重点",
							prompt: "看看我现在浏览器屏幕上的画面，帮我提炼重点和建议。",
							attachScreen: true,
						},
				{
					label: "👁️ 看画面分析",
					prompt: "直接看看我现在浏览器屏幕上的当前画面，告诉我核心重点和值得注意的地方。",
					attachScreen: true,
				},
			);
		}
		case "app_context_enter": {
			const appLabel = ctx.appName || "当前应用";
			const win = clamp(ctx.windowTitle || "", 24);
			const isDev = DEV_APP_RE.test(appLabel);
			const isPdf = /preview|预览/i.test(appLabel) || /\.pdf\b/i.test(ctx.windowTitle || "");
			return make(
				"low",
				isPdf ? "reading" : "thinking",
				`${isDev ? "💻" : isPdf ? "📑" : "🖥️"} ${clamp(appLabel, 12)}`,
				isPdf ? "正在看文档/PDF" : isDev ? `切到了 ${clamp(appLabel, 12)}` : `正在用 ${clamp(appLabel, 12)}`,
				isPdf
					? `看到你在看「${win || "文档"}」，需要我帮你看画面提炼重点吗？`
					: isDev
						? `在 ${appLabel}${win ? `（${win}）` : ""} 里忙，需要我直接看屏帮查代码或终端输出吗？`
						: `看到你切到了 ${appLabel}${win ? `（${win}）` : ""}，需要我帮看看眼前内容吗？`,
				{
					label: isPdf ? "📑 提炼重点" : isDev ? "👁️ 看代码/终端" : "👁️ 看屏协助",
					prompt: isDev
						? `我现在在 ${appLabel}${win ? `（${win}）` : ""}，请看看我当前屏幕上的代码或终端输出，直接给出关键发现或下一步建议。`
						: `我现在在 ${appLabel}${win ? `（${win}）` : ""}，请看看我当前屏幕内容，帮我提炼重点或给出实用建议。`,
					attachScreen: true,
				},
			);
		}
		case "selection_spotlight": {
			const sel = (candidate.selectionText ?? ctx.appState?.selectedText ?? "").trim();
			if (!sel) return null;
			const kind = candidate.selectionKind ?? ctx.appState?.selectedTextKind ?? classifyClipboardText(sel);
			if (kind === "error") {
				const firstLine = sel.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 4) ?? sel;
				return make(
					"high",
					"surprised",
					`✨ 划选报错 · ${clamp(ctx.appName, 10)}`,
					"检测到你划选了一段报错",
					`看到「${clamp(firstLine, 28)}」，正在结合当前窗口帮你定位根因与修法…`,
					{
						label: "🩹 排查选中报错",
						prompt: `我在 ${ctx.appName} 中划选了以下报错信息，请直接定位根因并给出可执行修复步骤：\n\n\`\`\`\n${sel.slice(0, 1200)}\n\`\`\``,
					},
					{
						label: "👁️ 结合当前屏",
						prompt: `结合我当前 ${ctx.appName} 窗口画面和我划选的报错，给出完整排查方案：\n\n\`\`\`\n${sel.slice(0, 1000)}\n\`\`\``,
						attachScreen: true,
					},
				);
			}
			if (kind === "foreign") {
				return make(
					"medium",
					"reading",
					`✨ 划词速读 · ${clamp(ctx.appName, 10)}`,
					"划选了一段英文内容",
					`看到「${clamp(sel, 28)}」，正在直出地道译文与核心要点…`,
					{
						label: "🌐 翻译并划重点",
						prompt: `请将我在 ${ctx.appName} 中划选的这段英文翻译成自然流畅的中文，并提炼 2-3 条核心要点：\n\n${sel.slice(0, 1200)}`,
					},
					{
						label: "💡 深度解释",
						prompt: `请结合我当前上下文，用通俗中文解释我划选的这段英文内容：\n\n${sel.slice(0, 1200)}`,
					},
				);
			}
			return make(
				"medium",
				"thinking",
				`✨ 划选代码 · ${clamp(ctx.appName, 10)}`,
				"划选了一段代码片段",
				`看到「${clamp(sel, 26)}」，要我直接讲清逻辑还是查潜在风险？`,
				{
					label: "💡 解释并查漏",
					prompt: `我在 ${ctx.appName}${ctx.appState?.documentName ? `（${ctx.appState.documentName}）` : ""} 中划选了以下代码，请简明解释逻辑并指出潜在隐患：\n\n\`\`\`\n${sel.slice(0, 1200)}\n\`\`\``,
				},
				{
					label: "🛠️ 优化写法",
					prompt: `请帮我审查并优化我在 ${ctx.appName} 中划选的这段代码：\n\n\`\`\`\n${sel.slice(0, 1200)}\n\`\`\``,
				},
			);
		}
		case "app_modal_alert": {
			const alertText = (candidate.modalAlertText ?? ctx.appState?.modalAlertText ?? "").trim();
			if (!alertText) return null;
			return make(
				"high",
				"surprised",
				`⚠️ ${clamp(ctx.appName, 12)} 弹窗`,
				`${clamp(ctx.appName, 10)} 出现异常提示`,
				`捕获到弹窗「${clamp(alertText, 38)}」，正在分析原因与处理办法…`,
				{
					label: "🩹 帮我处理",
					prompt: `我在「${ctx.appName}」里遇到了以下弹窗/提示，请直接告诉我原因和最安全的处理步骤：\n\n${alertText}`,
					attachScreen: true,
				},
				{
					label: "💡 解释含义",
					prompt: `请用简明语言解释「${ctx.appName}」这个弹窗在说什么，点了会有什么影响：\n\n${alertText}`,
				},
			);
		}
		case "terminal_task_done": {
			const task = candidate.terminalTask;
			if (!task) return null;
			const cmdLabel = clamp(task.command, 26);
			return make(
				"high",
				"greeting",
				`⌨️ 终端任务结束`,
				`${clamp(task.appName, 10)} 命令已执行完`,
				`「${cmdLabel}」耗时约 ${task.durationSec}s 刚结束，正在看终端结果确认是否成功…`,
				{
					label: "👁️ 检查输出",
					prompt: `我在 ${task.appName}${task.cwd ? `（目录：${task.cwd}）` : ""} 里刚跑完命令「${task.command}」（耗时 ${task.durationSec}s）。请帮我看看当前终端画面，确认结果是否成功，如果有报错直接给出修法。`,
					attachScreen: true,
				},
				{
					label: `⌨️ 切回${clamp(task.appName, 8)}`,
					prompt: "",
					kind: "activate_app",
					appName: task.appName,
					bundleId: task.bundleId,
				},
			);
		}
		case "system_pressure": {
			const alert = candidate.systemAlert;
			if (!alert) return null;
			return make(
				"high",
				"surprised",
				"🩺 系统状态",
				alert.kind === "memory" ? "Mac 内存偏紧" : alert.kind === "battery" ? "电量偏低提醒" : "磁盘空间告急",
				alert.summary,
				{
					label: "🩺 立即诊断",
					prompt: alert.detail || `检测到系统预警：${alert.summary}。请帮我检查原因并给出安全建议。`,
				},
			);
		}
		default:
			return null;
	}
}

export interface ProactiveDetectorConfig {
	browserDwellMs?: number;
	appDwellMs?: number;
	selectionHoldMs?: number;
	highPriorityCooldownMs?: number;
	mediumPriorityCooldownMs?: number;
	passiveCooldownMs?: number;
	bounceWindowMs?: number;
	bounceThreshold?: number;
	dismissBackoffMs?: number;
	dedupeWindowMs?: number;
}

export class ProactiveTriggerDetector {
	private enabled = true;
	private snoozeUntil = 0;
	private dismissedUntil = 0;
	private lastNudgeAt = 0;
	private lastPassiveNudgeAt = 0;
	private baselineSeeded = false;

	private lastClipboardHash = "";
	private lastClipboardImageKey = "";
	private lastSelectionHash = "";
	private selectionFirstSeenAt = 0;
	private evaluatedSelectionHash = "";
	private lastModalHash = "";

	private currentSurfaceKey = "";
	private surfaceEnteredAt = 0;
	private evaluatedSurfaceKey = "";

	private lastCategory: "dev" | "browser" | "self" | "other" | "" = "";
	private categorySwitches: Array<{ from: string; to: string; at: number }> = [];
	private recentTrail: string[] = [];
	private episodicEvents: Array<{ at: number; text: string }> = [];
	private seenFingerprints = new Map<string, number>();

	private readonly browserDwellMs: number;
	private readonly appDwellMs: number;
	private readonly selectionHoldMs: number;
	private readonly highCooldownMs: number;
	private readonly mediumCooldownMs: number;
	private readonly passiveCooldownMs: number;
	private readonly bounceWindowMs: number;
	private readonly bounceThreshold: number;
	private readonly dismissBackoffMs: number;
	private readonly dedupeWindowMs: number;

	constructor(config: ProactiveDetectorConfig = {}) {
		this.browserDwellMs = config.browserDwellMs ?? 2_000;
		this.appDwellMs = config.appDwellMs ?? 2_500;
		this.selectionHoldMs = config.selectionHoldMs ?? 1_100;
		this.highCooldownMs = config.highPriorityCooldownMs ?? 3_500;
		this.mediumCooldownMs = config.mediumPriorityCooldownMs ?? 4_500;
		this.passiveCooldownMs = config.passiveCooldownMs ?? 12_000;
		this.bounceWindowMs = config.bounceWindowMs ?? 60_000;
		this.bounceThreshold = config.bounceThreshold ?? 3;
		this.dismissBackoffMs = config.dismissBackoffMs ?? 90_000;
		this.dedupeWindowMs = config.dedupeWindowMs ?? 10 * 60_000;
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	snooze(minutes: number, now = Date.now()): number {
		this.snoozeUntil = minutes <= 0 ? 0 : now + minutes * 60_000;
		return this.snoozeUntil;
	}

	getSnoozeUntil(): number {
		return this.snoozeUntil;
	}

	markUserDismissed(now = Date.now()): void {
		this.dismissedUntil = now + this.dismissBackoffMs;
	}

	/** Ignore text written to clipboard by AetherOS itself so we never self-trigger on our own deliverable. */
	acknowledgeOwnClipboardWrite(text: string): void {
		const trimmed = text.trim();
		this.lastClipboardHash = trimmed ? shortHash(trimmed) : "";
	}

	markNudgeDelivered(candidate: ProactiveTriggerCandidate, now = Date.now()): void {
		this.lastNudgeAt = now;
		if (candidate.priority === "passive" || candidate.triggerKind === "context_bounce") {
			this.lastPassiveNudgeAt = now;
		}
		this.seenFingerprints.set(candidate.fingerprint, now);
		this.pruneSeen(now);
	}

	getRecentTrail(): string[] {
		return [...this.recentTrail];
	}

	getEpisodicStory(now = Date.now()): string[] {
		const cutoff = now - 15 * 60_000;
		this.episodicEvents = this.episodicEvents.filter((ev) => ev.at >= cutoff);
		return this.episodicEvents.slice(-8).map((ev) => ev.text);
	}

	private recordEpisode(text: string, now: number): void {
		const d = new Date(now);
		const hh = String(d.getHours()).padStart(2, "0");
		const mm = String(d.getMinutes()).padStart(2, "0");
		const entry = `[${hh}:${mm}] ${text}`;
		if (this.episodicEvents.at(-1)?.text === entry) return;
		this.episodicEvents.push({ at: now, text: entry });
		if (this.episodicEvents.length > 16) this.episodicEvents.shift();
	}

	seedBaseline(snap: DesktopAmbientSnapshot, now = Date.now()): void {
		this.baselineSeeded = true;
		this.lastClipboardHash = snap.clipboardText ? shortHash(snap.clipboardText) : "";
		this.lastClipboardImageKey = snap.clipboardImageKey ?? "";
		this.lastSelectionHash = snap.appState?.selectedText ? shortHash(snap.appState.selectedText) : "";
		this.selectionFirstSeenAt = now;
		this.evaluatedSelectionHash = this.lastSelectionHash;
		this.lastModalHash = snap.appState?.modalAlertText ? shortHash(snap.appState.modalAlertText) : "";
		this.currentSurfaceKey = this.makeSurfaceKey(snap);
		this.surfaceEnteredAt = now;
		this.evaluatedSurfaceKey = this.currentSurfaceKey;
		this.lastCategory = appCategory(snap);
	}

	private makeSurfaceKey(snap: DesktopAmbientSnapshot): string {
		if (snap.isBrowser) {
			return `browser|${snap.appName}|${snap.browserUrl || ""}|${snap.browserTitle || snap.windowTitle || ""}`;
		}
		return `app|${snap.bundleId || snap.appName}`;
	}

	private pruneSeen(now: number): void {
		for (const [key, ts] of this.seenFingerprints.entries()) {
			if (now - ts > this.dedupeWindowMs) this.seenFingerprints.delete(key);
		}
	}

	private isSeenRecently(fingerprint: string, now: number, windowMs = this.dedupeWindowMs): boolean {
		const prev = this.seenFingerprints.get(fingerprint);
		return prev !== undefined && now - prev < windowMs;
	}

	private isActive(now: number): boolean {
		return this.enabled && now >= this.snoozeUntil;
	}

	observe(snap: DesktopAmbientSnapshot, now = Date.now()): ProactiveTriggerCandidate | null {
		if (!this.baselineSeeded) {
			this.seedBaseline(snap, now);
			return null;
		}

		// Track surface transitions & dev <-> browser bounces even when quiet
		const nextSurfaceKey = this.makeSurfaceKey(snap);
		if (nextSurfaceKey !== this.currentSurfaceKey) {
			this.currentSurfaceKey = nextSurfaceKey;
			this.surfaceEnteredAt = now;
			this.evaluatedSurfaceKey = "";
			if (!snap.isSelf && snap.appName) {
				const label = surfaceLabel(snap);
				if (this.recentTrail.at(-1) !== label) {
					this.recentTrail.push(label);
					if (this.recentTrail.length > 6) this.recentTrail.shift();
				}
				this.recordEpisode(`切到 ${label}`, now);
			}
		}

		const nextCat = appCategory(snap);
		if (nextCat !== "self" && this.lastCategory && this.lastCategory !== "self" && nextCat !== this.lastCategory) {
			if ((this.lastCategory === "dev" && nextCat === "browser") || (this.lastCategory === "browser" && nextCat === "dev")) {
				this.categorySwitches.push({ from: this.lastCategory, to: nextCat, at: now });
			}
		}
		if (nextCat !== "self") this.lastCategory = nextCat;
		this.categorySwitches = this.categorySwitches.filter((sw) => now - sw.at <= this.bounceWindowMs);

		// Compute clipboard deltas unconditionally so old clipboard never fires retroactively
		const nextClipHash = snap.clipboardText ? shortHash(snap.clipboardText) : "";
		const clipboardChanged = Boolean(nextClipHash) && nextClipHash !== this.lastClipboardHash;
		if (nextClipHash !== this.lastClipboardHash) {
			this.lastClipboardHash = nextClipHash;
			if (clipboardChanged && snap.clipboardText && !isSensitiveSnapshot(snap)) {
				this.recordEpisode(`复制(${snap.clipboardKind ?? "text"}): ${clamp(snap.clipboardText, 28)}`, now);
			}
		}

		const nextImgKey = snap.clipboardImageKey ?? "";
		const imageChanged = Boolean(nextImgKey) && nextImgKey !== this.lastClipboardImageKey;
		if (nextImgKey !== this.lastClipboardImageKey) {
			this.lastClipboardImageKey = nextImgKey;
			if (imageChanged) this.recordEpisode("复制了一张截图", now);
		}

		// Track foreground selection stability & modal alerts even while quiet
		const rawSel = !snap.isSelf && snap.appState?.selectedText ? snap.appState.selectedText.trim() : "";
		const nextSelHash = rawSel.length >= 4 ? shortHash(rawSel) : "";
		if (nextSelHash !== this.lastSelectionHash) {
			this.lastSelectionHash = nextSelHash;
			this.selectionFirstSeenAt = now;
			if (!nextSelHash) this.evaluatedSelectionHash = "";
		}

		const rawModal = !snap.isSelf && snap.appState?.modalAlertText ? snap.appState.modalAlertText.trim() : "";
		const nextModalHash = isActionableModalAlert(rawModal) ? shortHash(`${snap.appName}:${rawModal}`) : "";
		const modalAppeared = Boolean(nextModalHash) && nextModalHash !== this.lastModalHash;
		if (nextModalHash !== this.lastModalHash) {
			this.lastModalHash = nextModalHash;
			if (modalAppeared) this.recordEpisode(`${snap.appName}弹窗: ${clamp(rawModal, 24)}`, now);
		}

		if (!this.isActive(now)) return null;
		if (isSensitiveSnapshot(snap)) return null;

		const flow = snap.appState?.flowProtection ?? "normal";
		const isDndShield = flow === "meeting_dnd" || flow === "media_dnd";
		const isTypingShield = flow === "typing_shield";
		const trail = [...this.recentTrail];

		// 1. Explicit high-signal: Clipboard error stack trace
		if (
			clipboardChanged
			&& !snap.isSelf
			&& snap.clipboardText
			&& snap.clipboardText.length >= 12
			&& snap.clipboardKind === "error"
		) {
			const fp = `clip-error:${nextClipHash}`;
			if (now - this.lastNudgeAt >= this.highCooldownMs && !this.isSeenRecently(fp, now)) {
				return {
					triggerKind: "clipboard_error",
					fingerprint: fp,
					priority: "high",
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// 2. Explicit high-signal: Fresh screenshot copied into clipboard
		if (imageChanged && !snap.isSelf && snap.clipboardHasImage) {
			const fp = `clip-image:${nextImgKey}`;
			if (now - this.lastNudgeAt >= this.highCooldownMs && !this.isSeenRecently(fp, now)) {
				return {
					triggerKind: "clipboard_image",
					fingerprint: fp,
					priority: "high",
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// 2b. High-signal foreground state: Actionable modal error/warning dialog inside active app
		if (modalAppeared && !isDndShield && rawModal) {
			const fp = `modal:${nextModalHash}`;
			if (now - this.lastNudgeAt >= this.highCooldownMs && !this.isSeenRecently(fp, now, 3 * 60_000)) {
				return {
					triggerKind: "app_modal_alert",
					fingerprint: fp,
					priority: "high",
					modalAlertText: rawModal,
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// Meeting & fullscreen media DND shield suppresses medium and passive nudges automatically
		if (isDndShield) return null;

		// Respect user's polite dismissal backoff for medium & passive nudges
		if (now < this.dismissedUntil) return null;

		// 3. Explicit medium-signal: Foreign passage copied
		if (clipboardChanged && !snap.isSelf && snap.clipboardText && snap.clipboardKind === "foreign") {
			const fp = `clip-foreign:${nextClipHash}`;
			if (now - this.lastNudgeAt >= this.mediumCooldownMs && !this.isSeenRecently(fp, now)) {
				return {
					triggerKind: "clipboard_foreign",
					fingerprint: fp,
					priority: "medium",
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// 4. Explicit medium-signal: Code snippet copied
		if (
			clipboardChanged
			&& !snap.isSelf
			&& snap.clipboardText
			&& snap.clipboardText.length >= 36
			&& snap.clipboardKind === "code"
		) {
			const fp = `clip-code:${nextClipHash}`;
			if (now - this.lastNudgeAt >= this.mediumCooldownMs && !this.isSeenRecently(fp, now)) {
				return {
					triggerKind: "clipboard_code",
					fingerprint: fp,
					priority: "medium",
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// 5. Explicit medium-signal: URL copied from outside current browser URL (pure URL or short shared text containing URL)
		const extractedClipboardUrl = snap.clipboardKind === "url" ? extractClipboardUrl(snap.clipboardText) : "";
		if (
			clipboardChanged
			&& !snap.isSelf
			&& extractedClipboardUrl
			&& extractedClipboardUrl !== snap.browserUrl
			&& !SENSITIVE_URL_RE.test(extractedClipboardUrl)
			&& !TRIVIAL_BROWSER_URL_RE.test(extractedClipboardUrl)
		) {
			const fp = `clip-url:${shortHash(extractedClipboardUrl)}`;
			if (now - this.lastNudgeAt >= this.mediumCooldownMs && !this.isSeenRecently(fp, now)) {
				return {
					triggerKind: "clipboard_url",
					fingerprint: fp,
					priority: "medium",
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// 6. Explicit medium-signal: Substantive Chinese/mixed text copied (>= 24 chars)
		if (
			clipboardChanged
			&& !snap.isSelf
			&& snap.clipboardText
			&& snap.clipboardKind === "text"
			&& snap.clipboardText.length >= 24
		) {
			const fp = `clip-text:${nextClipHash}`;
			if (now - this.lastNudgeAt >= this.mediumCooldownMs && !this.isSeenRecently(fp, now)) {
				return {
					triggerKind: "clipboard_text",
					fingerprint: fp,
					priority: "medium",
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// Never interrupt active typing with selection spotlight, context bounce, or passive nudges!
		if (isTypingShield) return null;

		// 6b. Selection spotlight (without ⌘C): gentle nudge ONLY for high-signal error / foreign / code
		// selections held steady >= selectionHoldMs; ordinary selections stay silently mounted in appState!
		if (
			nextSelHash
			&& nextSelHash !== this.evaluatedSelectionHash
			&& nextSelHash !== this.lastClipboardHash
			&& rawSel.length >= 12
			&& now - this.selectionFirstSeenAt >= this.selectionHoldMs
		) {
			const selKind = snap.appState?.selectedTextKind ?? classifyClipboardText(rawSel);
			const isHighSignalSelection =
				selKind === "error"
				|| selKind === "foreign"
				|| (selKind === "code" && rawSel.length >= 28);
			if (isHighSignalSelection) {
				const fp = `selection:${nextSelHash}`;
				this.evaluatedSelectionHash = nextSelHash;
				const cd = selKind === "error" ? this.highCooldownMs : this.mediumCooldownMs;
				if (now - this.lastNudgeAt >= cd && !this.isSeenRecently(fp, now)) {
					this.recordEpisode(`划选(${selKind}): ${clamp(rawSel, 24)}`, now);
					return {
						triggerKind: "selection_spotlight",
						fingerprint: fp,
						priority: selKind === "error" ? "high" : "medium",
						selectionText: rawSel,
						selectionKind: selKind,
						recentTrail: trail,
						context: snap,
					};
				}
			}
		}

		// 7. Behavioral signal: Repeated dev <-> browser bouncing (debugging / stuck)
		if (
			!snap.isSelf
			&& this.categorySwitches.length >= this.bounceThreshold
			&& now - this.lastPassiveNudgeAt >= 30_000
			&& now - this.lastNudgeAt >= this.mediumCooldownMs
		) {
			const bucket = Math.floor(now / (2 * 60_000));
			const fp = `context-bounce:${bucket}`;
			if (!this.isSeenRecently(fp, now, 2 * 60_000)) {
				const count = this.categorySwitches.length;
				this.categorySwitches = [];
				return {
					triggerKind: "context_bounce",
					fingerprint: fp,
					priority: "medium",
					bounceCount: count,
					recentTrail: trail,
					context: snap,
				};
			}
		}

		// 8. Passive ambient signal: Dwelling on a substantive webpage (>= 2s)
		if (
			snap.isBrowser
			&& !snap.isSelf
			&& this.evaluatedSurfaceKey !== this.currentSurfaceKey
		) {
			const dwellMs = now - this.surfaceEnteredAt;
			const url = (snap.browserUrl ?? "").trim();
			const title = (snap.browserTitle || snap.windowTitle || "").trim();
			const hasSubstantiveUrl = Boolean(url) && !TRIVIAL_BROWSER_URL_RE.test(url);
			const hasSubstantiveTitle = title.length >= 4 && !GENERIC_BROWSER_TITLE_RE.test(title);
			if (
				dwellMs >= this.browserDwellMs
				&& (hasSubstantiveUrl || hasSubstantiveTitle)
				&& now - this.lastPassiveNudgeAt >= this.passiveCooldownMs
				&& now - this.lastNudgeAt >= this.mediumCooldownMs
			) {
				const fp = `browser-dwell:${shortHash(url || title)}`;
				this.evaluatedSurfaceKey = this.currentSurfaceKey;
				if (!this.isSeenRecently(fp, now, 10 * 60_000)) {
					return {
						triggerKind: "browser_dwell",
						fingerprint: fp,
						priority: "passive",
						dwellSec: Math.max(1, Math.round(dwellMs / 1000)),
						recentTrail: trail,
						context: snap,
					};
				}
			}
		}

		// 9. Passive ambient signal: Entering a work/reading app (>= 2.5s)
		if (
			!snap.isBrowser
			&& !snap.isSelf
			&& WORK_APP_RE.test(snap.appName)
			&& this.evaluatedSurfaceKey !== this.currentSurfaceKey
		) {
			const dwellMs = now - this.surfaceEnteredAt;
			if (
				dwellMs >= this.appDwellMs
				&& now - this.lastPassiveNudgeAt >= this.passiveCooldownMs
				&& now - this.lastNudgeAt >= this.mediumCooldownMs
			) {
				const keyTarget = snap.bundleId || snap.appName;
				const fp = `app-enter:${shortHash(keyTarget)}`;
				this.evaluatedSurfaceKey = this.currentSurfaceKey;
				if (!this.isSeenRecently(fp, now, 10 * 60_000)) {
					return {
						triggerKind: "app_context_enter",
						fingerprint: fp,
						priority: "passive",
						dwellSec: Math.max(1, Math.round(dwellMs / 1000)),
						recentTrail: trail,
						context: snap,
					};
				}
			}
		}

		return null;
	}

	observeDownload(
		file: { name: string; path: string; sizeBytes: number },
		context: DesktopAmbientSnapshot,
		now = Date.now(),
	): ProactiveTriggerCandidate | null {
		if (!this.isActive(now)) return null;
		const ext = extname(file.name).toLowerCase();
		if (!DOWNLOAD_INTERESTING_EXTS.has(ext)) return null;
		const fp = `download:${shortHash(`${file.name}:${file.sizeBytes}`)}`;
		if (now - this.lastNudgeAt < 3_000 || this.isSeenRecently(fp, now, 30 * 60_000)) return null;
		return {
			triggerKind: "download_arrived",
			fingerprint: fp,
			priority: "high",
			recentTrail: [...this.recentTrail],
			downloadFile: { name: file.name, path: file.path, ext, sizeBytes: file.sizeBytes },
			context,
		};
	}

	observeSystemAlert(
		alert: { kind: "memory" | "battery" | "disk"; summary: string; detail?: string },
		context: DesktopAmbientSnapshot,
		now = Date.now(),
	): ProactiveTriggerCandidate | null {
		if (!this.isActive(now)) return null;
		const fp = `system:${alert.kind}`;
		if (this.isSeenRecently(fp, now, 15 * 60_000)) return null;
		return {
			triggerKind: "system_pressure",
			fingerprint: fp,
			priority: "high",
			recentTrail: [...this.recentTrail],
			systemAlert: alert,
			context,
		};
	}

	observeTerminalTaskDone(
		task: TerminalTaskDoneSignal,
		context: DesktopAmbientSnapshot,
		now = Date.now(),
	): ProactiveTriggerCandidate | null {
		if (!this.isActive(now)) return null;
		const flow = context.appState?.flowProtection ?? "normal";
		if (flow === "sensitive_shield" || flow === "meeting_dnd") return null;
		const fp = `term-done:${shortHash(`${task.appName}:${task.command}:${Math.floor(task.finishedAt / 15_000)}`)}`;
		if (now - this.lastNudgeAt < this.highCooldownMs || this.isSeenRecently(fp, now, 3 * 60_000)) return null;
		this.recordEpisode(`${task.appName}命令结束: ${clamp(task.command, 24)} (${task.durationSec}s)`, now);
		return {
			triggerKind: "terminal_task_done",
			fingerprint: fp,
			priority: "high",
			terminalTask: task,
			recentTrail: [...this.recentTrail],
			context,
		};
	}

	observeSocialNotification(
		signal: SocialNotificationSignal,
		context: DesktopAmbientSnapshot,
		now = Date.now(),
	): ProactiveTriggerCandidate | null {
		if (!this.isActive(now)) return null;
		// Never nudge to open a social app the user is ALREADY focused in!
		const activeBundle = (context.bundleId ?? "").trim().toLowerCase();
		const activeName = (context.appName ?? "").trim().toLowerCase();
		const matchedActive = matchSocialApp(activeBundle || activeName);
		if (
			(activeBundle && activeBundle === signal.bundleId.toLowerCase())
			|| (matchedActive && matchedActive.bundleId.toLowerCase() === signal.bundleId.toLowerCase())
			|| (activeName && (activeName === signal.appName.toLowerCase() || activeName === signal.displayName.toLowerCase()))
		) {
			return null;
		}

		const assessment = assessSocialNotificationImportance(signal);
		const enrichedSignal: SocialNotificationSignal = {
			...signal,
			importanceHint: signal.importanceHint ?? assessment.importance,
			shouldOpenHint: signal.shouldOpenHint ?? assessment.shouldOpen,
			reasonHint: signal.reasonHint ?? assessment.reason,
		};

		// Suppress low-importance ads/marketing notifications automatically
		if (enrichedSignal.importanceHint === "low") return null;

		// Respect polite dismissal backoff for non-urgent notifications
		if (enrichedSignal.importanceHint !== "high" && now < this.dismissedUntil) return null;

		const cooldownMs = enrichedSignal.importanceHint === "high" ? this.highCooldownMs : this.mediumCooldownMs;
		if (now - this.lastNudgeAt < cooldownMs) return null;

		const fpPayload = signal.body
			? `${signal.bundleId}:${signal.sender ?? ""}:${signal.body.slice(0, 80)}`
			: `${signal.bundleId}:badge:${signal.unreadCount ?? ""}:${Math.floor(now / 60_000)}`;
		const fp = `social:${shortHash(fpPayload)}`;
		if (this.isSeenRecently(fp, now, 5 * 60_000)) return null;

		this.recordEpisode(
			`${signal.displayName}新通知${signal.sender ? `(${clamp(signal.sender, 12)})` : ""}${signal.body ? `: ${clamp(signal.body, 24)}` : signal.unreadDelta ? ` (+${signal.unreadDelta})` : ""}`,
			now,
		);

		return {
			triggerKind: "social_notification",
			fingerprint: fp,
			priority: enrichedSignal.importanceHint === "high" ? "high" : "medium",
			recentTrail: [...this.recentTrail],
			socialNotification: enrichedSignal,
			context,
		};
	}
}

export interface AmbientCaptureDeps {
	getAppName: () => string;
	readClipboardText: () => string;
	readClipboardImageKey: () => { hasImage: boolean; imageKey?: string };
	inspectForegroundApp?: () => Promise<MacRawForegroundInspection | null>;
	onTerminalTaskDone?: (task: TerminalTaskDoneSignal, context: DesktopAmbientSnapshot) => void;
}

const COMBINED_MAC_APPLESCRIPT = [
	'tell application "System Events"',
	"set frontApp to first application process whose frontmost is true",
	"set appName to name of frontApp",
	'set appBundle to ""',
	"try",
	"set appBundle to bundle identifier of frontApp",
	"end try",
	'set winTitle to ""',
	"try",
	"set winTitle to name of front window of frontApp",
	"end try",
	"end tell",
	'set tabUrl to ""',
	'set tabTitle to ""',
	'set authErr to ""',
	'if appName is in {"Google Chrome", "Google Chrome Canary", "Brave Browser", "Microsoft Edge", "Arc", "Chromium", "Opera", "Vivaldi", "Dia", "Comet"} then',
	"try",
	"tell application appName",
	"if (count of windows) > 0 then",
	"set tabUrl to URL of active tab of front window",
	"set tabTitle to title of active tab of front window",
	"end if",
	"end tell",
	"on error errMsg number errNum",
	"if errNum is -1743 then set authErr to appName",
	"end try",
	'else if appName is in {"Safari", "Safari Technology Preview"} then',
	"try",
	"tell application appName",
	"if (count of windows) > 0 then",
	"set tabUrl to URL of current tab of front window",
	"set tabTitle to name of current tab of front window",
	"end if",
	"end tell",
	"on error errMsg number errNum",
	"if errNum is -1743 then set authErr to appName",
	"end try",
	"end if",
	'return appName & "|||" & winTitle & "|||" & tabUrl & "|||" & tabTitle & "|||" & authErr & "|||" & appBundle',
].join("\n");

export function createMacAmbientCapturer(deps: AmbientCaptureDeps) {
	let systemEventsDenied = false;
	const deniedAutomationApps = new Set<string>();
	let lastAmbientContext: DesktopAmbientSnapshot | undefined;
	let lastExternalAmbientContext: DesktopAmbientSnapshot | undefined;
	const stateTracker = new ForegroundAppStateTracker();

	async function readFrontmostViaLsappinfo(): Promise<{ appName: string; bundleId?: string }> {
		try {
			const front = await execFile("/usr/bin/lsappinfo", ["front"], { encoding: "utf8", timeout: 800 });
			const asn = front.stdout.trim();
			if (!asn) return { appName: "" };
			const info = await execFile("/usr/bin/lsappinfo", ["info", "-only", "name", "-only", "bundleID", asn], {
				encoding: "utf8",
				timeout: 800,
			});
			const nameMatch = /"LSDisplayName"\s*=\s*"([^"]+)"/.exec(info.stdout);
			const bundleMatch = /"CFBundleIdentifier"\s*=\s*"([^"]+)"/.exec(info.stdout);
			return {
				appName: nameMatch?.[1]?.trim() ?? "",
				...(bundleMatch?.[1]?.trim() ? { bundleId: bundleMatch[1].trim() } : {}),
			};
		} catch {
			return { appName: "" };
		}
	}

	async function readBrowserTabDirectly(appName: string): Promise<{ url?: string; title?: string; denied?: boolean }> {
		if (deniedAutomationApps.has(appName)) return {};
		let script = "";
		if (CHROMIUM_BROWSERS.has(appName)) {
			script = `tell application "${appName}" to if (count of windows) > 0 then return (URL of active tab of front window) & "|||" & (title of active tab of front window)`;
		} else if (SAFARI_BROWSERS.has(appName)) {
			script = `tell application "${appName}" to if (count of windows) > 0 then return (URL of current tab of front window) & "|||" & (name of current tab of front window)`;
		} else {
			return {};
		}
		try {
			const { stdout } = await execFile("osascript", ["-e", script], { encoding: "utf8", timeout: 900 });
			const trimmed = stdout.trim();
			if (!trimmed) return {};
			const [url, title] = trimmed.split("|||");
			return { ...(url?.trim() ? { url: url.trim() } : {}), ...(title?.trim() ? { title: title.trim() } : {}) };
		} catch (err) {
			const errText = String((err as { stderr?: unknown; message?: unknown })?.stderr ?? (err as Error)?.message ?? "");
			if (/not authorized|-1743/i.test(errText)) {
				deniedAutomationApps.add(appName);
				return { denied: true };
			}
			return {};
		}
	}

	async function capture(options: { forceRetryPermissions?: boolean } = {}): Promise<DesktopAmbientSnapshot> {
		const now = Date.now();
		if (options.forceRetryPermissions) {
			systemEventsDenied = false;
			deniedAutomationApps.clear();
		}

		let appName = "";
		let bundleId: string | undefined;
		let windowTitle = "";
		let browserUrl: string | undefined;
		let browserTitle: string | undefined;
		let permissionHint: string | undefined;
		let nativeInfo: MacRawForegroundInspection | null = null;

		if (process.platform === "darwin") {
			// Primary fast path: compiled native Swift inspector (JSON output, bounded AX inspection and terminal probe)
			if (deps.inspectForegroundApp) {
				try {
					nativeInfo = await deps.inspectForegroundApp();
				} catch {
					nativeInfo = null;
				}
			}

			if (nativeInfo && nativeInfo.appName) {
				appName = nativeInfo.appName;
				bundleId = nativeInfo.bundleId;
				windowTitle = nativeInfo.windowTitle;
				if (nativeInfo.axTrusted && (CHROMIUM_BROWSERS.has(appName) || SAFARI_BROWSERS.has(appName))) {
					const tab = await readBrowserTabDirectly(appName);
					browserUrl = tab.url;
					browserTitle = tab.title;
					if (tab.denied) {
						permissionHint = `请在「系统设置 → 隐私与安全性 → 自动化」允许 AetherOS 读取 ${appName} 标签页`;
					}
				}
				if (!nativeInfo.axTrusted && !permissionHint) {
					permissionHint = "开启「系统设置 → 隐私与安全性 → 辅助功能」可解锁划词即懂、当前文件与输入防打扰感知";
				}
			} else if (nativeInfo?.axTrusted !== false && !systemEventsDenied && deniedAutomationApps.size === 0) {
				// Legacy fallback while native inspector compiles on cold start
				try {
					const { stdout } = await execFile("osascript", ["-e", COMBINED_MAC_APPLESCRIPT], {
						encoding: "utf8",
						timeout: 1100,
					});
					const [rawApp, rawTitle, rawUrl, rawTabTitle, rawAuthErr, rawBundle] = stdout.trim().split("|||");
					appName = (rawApp ?? "").trim();
					windowTitle = (rawTitle ?? "").trim();
					if (rawBundle?.trim() && rawBundle.trim() !== "missing value") bundleId = rawBundle.trim();
					if (rawUrl?.trim()) browserUrl = rawUrl.trim();
					if (rawTabTitle?.trim()) browserTitle = rawTabTitle.trim();
					if (rawAuthErr?.trim()) {
						deniedAutomationApps.add(rawAuthErr.trim());
						permissionHint = `请在「系统设置 → 隐私与安全性 → 自动化」允许 AetherOS 读取 ${rawAuthErr.trim()} 标签页`;
					}
				} catch (err) {
					const errText = String((err as { stderr?: unknown; message?: unknown })?.stderr ?? (err as Error)?.message ?? "");
					if (/not authorized|not allowed|-1743|-25211|assistive/i.test(errText)) {
						systemEventsDenied = true;
						permissionHint = "请在「系统设置 → 隐私与安全性 → 辅助功能 / 自动化」允许 AetherOS 读取当前窗口与网页";
					}
					const front = await readFrontmostViaLsappinfo();
					appName = front.appName;
					bundleId = front.bundleId;
					if (appName) {
						const tab = await readBrowserTabDirectly(appName);
						browserUrl = tab.url;
						browserTitle = tab.title;
						if (tab.denied) {
							permissionHint = `请在「系统设置 → 隐私与安全性 → 自动化」允许 AetherOS 读取 ${appName} 标签页`;
						}
					}
				}
			} else {
				const front = await readFrontmostViaLsappinfo();
				appName = front.appName;
				bundleId = front.bundleId;
				if (appName) {
					const tab = await readBrowserTabDirectly(appName);
					browserUrl = tab.url;
					browserTitle = tab.title;
					if (tab.denied) {
						permissionHint = `请在「系统设置 → 隐私与安全性 → 自动化」允许 AetherOS 读取 ${appName} 标签页`;
					}
				}
				if (systemEventsDenied && !permissionHint) {
					permissionHint = "请在「系统设置 → 隐私与安全性 → 辅助功能 / 自动化」允许 AetherOS 读取当前窗口与网页";
				}
			}
		}

		const rawClip = (() => {
			try {
				return deps.readClipboardText().trim();
			} catch {
				return "";
			}
		})();
		const clipImg = (() => {
			try {
				return deps.readClipboardImageKey();
			} catch {
				return { hasImage: false };
			}
		})();

		const clipboardText = rawClip ? rawClip.slice(0, 2000) : undefined;
		const clipboardKind = clipboardText ? classifyClipboardText(clipboardText) : undefined;
		const isSelf = !appName || /^(AetherOS|Electron)$/i.test(appName) || bundleId === "com.aetheros.desktop";
		const isBrowser =
			CHROMIUM_BROWSERS.has(appName)
			|| SAFARI_BROWSERS.has(appName)
			|| /Firefox|Zen|Orion/i.test(appName);

		const { appState, completedTerminalTask } = stateTracker.update(
			{
				appName: appName || deps.getAppName(),
				bundleId,
				pid: nativeInfo?.pid,
				axTrusted: nativeInfo?.axTrusted,
				windowId: nativeInfo?.windowId,
				windowTitle,
				windowSubrole: nativeInfo?.windowSubrole,
				windowBounds: nativeInfo?.windowBounds,
				windowCount: nativeInfo?.windowCount,
				isFullscreen: nativeInfo?.isFullscreen,
				isSecureField: nativeInfo?.isSecureField,
				isBrowser,
				isSelf,
				browserUrl,
				browserTitle,
				documentPath: nativeInfo?.documentPath,
				focusedRole: nativeInfo?.focusedRole,
				focusedLabel: nativeInfo?.focusedLabel,
				selectedText: nativeInfo?.selectedText,
				focusedValueSnippet: nativeInfo?.focusedValueSnippet,
				focusedTextLength: nativeInfo?.focusedTextLength,
				cursorOffset: nativeInfo?.cursorOffset,
				modalAlertText: nativeInfo?.modalAlertText,
				visibleHeadings: nativeInfo?.visibleHeadings,
				terminalCommand: nativeInfo?.terminalCommand,
				terminalProbeStatus: nativeInfo?.terminalProbeStatus,
				terminalCwd: nativeInfo?.terminalCwd,
			},
			now,
		);

		const fresh: DesktopAmbientSnapshot = {
			capturedAt: now,
			appName: appName || deps.getAppName(),
			...(bundleId ? { bundleId } : {}),
			windowTitle,
			...(browserUrl ? { browserUrl } : {}),
			...(browserTitle ? { browserTitle } : {}),
			isBrowser,
			isSelf,
			...(clipboardText ? { clipboardText, clipboardKind } : {}),
			clipboardHasImage: clipImg.hasImage,
			...(clipImg.imageKey ? { clipboardImageKey: clipImg.imageKey } : {}),
			...(permissionHint ? { permissionHint } : {}),
			appState,
		};

		if (completedTerminalTask && deps.onTerminalTaskDone) {
			try {
				deps.onTerminalTaskDone(completedTerminalTask, fresh);
			} catch { /* resilient callback */ }
		}

		if (!isSelf) {
			lastExternalAmbientContext = fresh;
			lastAmbientContext = fresh;
			return fresh;
		}

		if (lastExternalAmbientContext && now - lastExternalAmbientContext.capturedAt < 5 * 60_000) {
			const merged: DesktopAmbientSnapshot = {
				...lastExternalAmbientContext,
				capturedAt: now,
				isSelf: false,
				...(clipboardText ? { clipboardText, clipboardKind } : { clipboardText: undefined, clipboardKind: undefined }),
				clipboardHasImage: clipImg.hasImage,
				...(clipImg.imageKey ? { clipboardImageKey: clipImg.imageKey } : {}),
			};
			lastAmbientContext = merged;
			return fresh;
		}

		lastAmbientContext = fresh;
		return fresh;
	}

	return {
		capture,
		captureForCompanion: async (options?: { forceRetryPermissions?: boolean }) => {
			const fresh = await capture(options);
			return lastAmbientContext ?? fresh;
		},
		getLastForCompanion: () => lastAmbientContext,
		getLastExternal: () => lastExternalAmbientContext,
	};
}

export function startDownloadsProactiveWatcher(
	onNewFile: (file: { name: string; path: string; sizeBytes: number }) => void,
	downloadsDir = join(homedir(), "Downloads"),
): () => void {
	if (!existsSync(downloadsDir)) return () => {};
	const knownFiles = new Set<string>();
	let initialized = false;
	let watcher: FSWatcher | undefined;
	let debounceTimer: NodeJS.Timeout | undefined;

	const scan = async () => {
		try {
			const entries = await readdir(downloadsDir, { withFileTypes: true });
			const now = Date.now();
			for (const entry of entries) {
				if (!entry.name || entry.name.startsWith(".")) continue;
				const lower = entry.name.toLowerCase();
				if (IGNORED_DOWNLOAD_SUFFIXES.some((s) => lower.endsWith(s))) continue;
				const fullPath = join(downloadsDir, entry.name);
				if (!initialized) {
					knownFiles.add(entry.name);
					continue;
				}
				if (knownFiles.has(entry.name)) continue;
				try {
					const info = await stat(fullPath);
					if (!info.isFile() || info.size <= 0) continue;
					knownFiles.add(entry.name);
					if (now - info.mtimeMs <= 60_000) {
						onNewFile({ name: entry.name, path: fullPath, sizeBytes: info.size });
					}
				} catch {
					// Transient file vanished
				}
			}
			initialized = true;
		} catch {
			initialized = true;
		}
	};

	void scan();
	try {
		watcher = watch(downloadsDir, { persistent: false }, (_event, filename) => {
			if (typeof filename === "string" && filename.startsWith(".")) return;
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				debounceTimer = undefined;
				void scan();
			}, 450);
			debounceTimer.unref();
		});
		watcher.on("error", () => { /* resilient watcher */ });
	} catch {
		return () => {};
	}

	return () => {
		if (debounceTimer) clearTimeout(debounceTimer);
		watcher?.close();
	};
}

export interface RunningSocialAppInfo {
	bundleId: string;
	appName: string;
	displayName: string;
}

/** Parse `lsappinfo list` output to find currently running foreground social / messaging apps. */
export function parseLsappinfoRunningSocialApps(stdout: string): RunningSocialAppInfo[] {
	const found = new Map<string, RunningSocialAppInfo>();
	const blocks = stdout.split(/\n(?=\s*\d+\)\s+")/);
	for (const block of blocks) {
		if (!/type="Foreground"/i.test(block)) continue;
		const bundleMatch = /bundleID="([^"]+)"/.exec(block);
		const bundleId = bundleMatch?.[1]?.trim();
		if (!bundleId) continue;
		const descriptor = matchSocialApp(bundleId);
		if (!descriptor) continue;
		if (!found.has(descriptor.bundleId)) {
			found.set(descriptor.bundleId, {
				bundleId: descriptor.bundleId,
				appName: descriptor.appName,
				displayName: descriptor.displayName,
			});
		}
	}
	return [...found.values()];
}

/** Parse `lsappinfo info -only name -only bundleID -only StatusLabel <bundleId>` into a numeric or dot badge label. */
export function parseLsappinfoStatusLabel(stdout: string): { rawLabel: string; count: number | null } {
	const match = /"StatusLabel"\s*=\s*\{\s*"label"\s*=\s*"([^"]*)"\s*\}/.exec(stdout);
	const rawLabel = match?.[1]?.trim() ?? "";
	if (!rawLabel) return { rawLabel: "", count: 0 };
	const numeric = Number.parseInt(rawLabel.replace(/[+,]/g, ""), 10);
	if (Number.isFinite(numeric) && numeric >= 0) {
		return { rawLabel, count: numeric };
	}
	// Non-numeric indicator such as "•" or "New"
	return { rawLabel, count: null };
}

/** Parse extracted banner lines (from NotificationCenter Accessibility or top-right Vision OCR) into sender + message preview. */
export function parseNotificationBannerText(
	rawLines: string[],
	fallbackApp?: SocialAppDescriptor,
): { app?: SocialAppDescriptor; sender?: string; title?: string; body?: string } | null {
	const cleaned = rawLines
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line.length > 0 && !/^(?:现在|刚刚|now|\d+\s*[smhd分秒时]前?|关闭|选项|回复|显示更多|clear|options|reply|close)$/i.test(line))
		// Filter macOS menu bar clock/battery noise that might appear near top-right OCR
		.filter((line) => !/^(?:\d{1,2}:\d{2}(?::\d{2})?|\d{1,3}%|周[一二三四五六日天]\s*\d{1,2}:\d{2}|[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2})$/.test(line));
	if (cleaned.length === 0) return null;

	let detectedApp = fallbackApp;
	const contentLines: string[] = [];
	for (const line of cleaned) {
		const matched = matchSocialApp(line);
		if (!detectedApp && matched && line.length <= 24) {
			detectedApp = matched;
			continue;
		}
		if (detectedApp && (line.toLowerCase() === detectedApp.displayName.toLowerCase() || line.toLowerCase() === detectedApp.appName.toLowerCase())) {
			continue;
		}
		contentLines.push(line);
	}
	if (!detectedApp && !fallbackApp) return null;
	if (contentLines.length === 0) return { app: detectedApp };

	const sender = clamp(contentLines[0]!, 48);
	const body = contentLines.length > 1
		? clamp(contentLines.slice(1).join(" · "), 240)
		: undefined;
	return {
		app: detectedApp,
		sender,
		title: sender,
		...(body ? { body } : {}),
	};
}

const MAC_NOTIFICATION_BANNER_AX_SCRIPT = [
	'tell application "System Events"',
	'if not (exists process "NotificationCenter") then return ""',
	'tell process "NotificationCenter"',
	"if (count of windows) is 0 then return \"\"",
	"set outLines to {}",
	"repeat with w in windows",
	"try",
	"set wName to name of w",
	'if wName is not "" and wName is not missing value then set end of outLines to (wName as text)',
	"end try",
	"try",
	"set uiItems to entire contents of w",
	"repeat with elem in uiItems",
	"try",
	"set elemRole to role of elem",
	'if elemRole is "AXStaticText" then',
	"set val to value of elem",
	'if val is not "" and val is not missing value then set end of outLines to (val as text)',
	"end if",
	"end try",
	"end repeat",
	"end try",
	"end repeat",
	'set AppleScript\'s text item delimiters to linefeed',
	"return outLines as text",
	"end tell",
	"end tell",
].join("\n");

export interface SocialNotificationObserverDeps {
	isAccessibilityTrusted: () => boolean;
	captureBannerOcr?: () => Promise<string>;
}

/**
 * Lightweight macOS social-app notification observer:
 * 1) Watches running social apps' Dock unread `StatusLabel` deltas via `lsappinfo` (zero extra permissions).
 * 2) When Accessibility is granted, reads active `NotificationCenter` banner text (sender + message preview).
 * 3) When a badge increases without AX banner text and Screen Recording is granted, runs targeted top-right Vision OCR!
 */
export function createMacSocialNotificationObserver(deps: SocialNotificationObserverDeps) {
	let runningAppsCache: RunningSocialAppInfo[] = [];
	let lastAppsScanAt = 0;
	let badgeBaselineSeeded = false;
	const lastBadgeState = new Map<string, { rawLabel: string; count: number | null }>();
	let lastBannerFingerprint = "";
	let lastBannerAt = 0;

	async function refreshRunningSocialApps(now: number): Promise<RunningSocialAppInfo[]> {
		if (runningAppsCache.length > 0 && now - lastAppsScanAt < 20_000) {
			return runningAppsCache;
		}
		try {
			const { stdout } = await execFile("/usr/bin/lsappinfo", ["list"], {
				encoding: "utf8",
				timeout: 1_200,
				maxBuffer: 1024 * 1024,
			});
			runningAppsCache = parseLsappinfoRunningSocialApps(stdout);
			lastAppsScanAt = now;
		} catch {
			// Keep previous cache on transient error
		}
		return runningAppsCache;
	}

	async function readActiveNotificationBannerAx(): Promise<{
		app?: SocialAppDescriptor;
		sender?: string;
		title?: string;
		body?: string;
	} | null> {
		if (process.platform !== "darwin" || !deps.isAccessibilityTrusted()) return null;
		try {
			const { stdout } = await execFile("osascript", ["-e", MAC_NOTIFICATION_BANNER_AX_SCRIPT], {
				encoding: "utf8",
				timeout: 900,
				maxBuffer: 64 * 1024,
			});
			const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
			if (lines.length === 0) return null;
			return parseNotificationBannerText(lines);
		} catch {
			return null;
		}
	}

	async function poll(now = Date.now()): Promise<SocialNotificationSignal | null> {
		if (process.platform !== "darwin") return null;

		// 1. Check live NotificationCenter banner via Accessibility first (carries exact sender + message preview!)
		const axBanner = await readActiveNotificationBannerAx();
		if (axBanner?.app && (axBanner.body || axBanner.sender)) {
			const fp = `${axBanner.app.bundleId}|${axBanner.sender ?? ""}|${axBanner.body ?? ""}`;
			if (fp !== lastBannerFingerprint || now - lastBannerAt > 20_000) {
				lastBannerFingerprint = fp;
				lastBannerAt = now;
				// Also update badge baseline quietly so the same message doesn't fire twice via Dock badge
				void execFile("/usr/bin/lsappinfo", ["info", "-only", "StatusLabel", axBanner.app.bundleId], {
					encoding: "utf8",
					timeout: 700,
				}).then(({ stdout }) => {
					lastBadgeState.set(axBanner.app!.bundleId, parseLsappinfoStatusLabel(stdout));
				}).catch(() => {});
				return {
					appName: axBanner.app.appName,
					displayName: axBanner.app.displayName,
					bundleId: axBanner.app.bundleId,
					...(axBanner.sender ? { sender: axBanner.sender } : {}),
					...(axBanner.title ? { title: axBanner.title } : {}),
					...(axBanner.body ? { body: axBanner.body } : {}),
					source: "banner_ax",
					observedAt: now,
				};
			}
		}

		// 2. Check Dock unread badge increments for running social apps via `lsappinfo` (~15ms/app, zero permissions)
		const running = await refreshRunningSocialApps(now);
		if (running.length === 0) return null;

		let detected: {
			app: RunningSocialAppInfo;
			unreadCount?: number;
			unreadDelta: number;
		} | null = null;

		await Promise.all(
			running.map(async (socialApp) => {
				try {
					const { stdout } = await execFile(
						"/usr/bin/lsappinfo",
						["info", "-only", "StatusLabel", socialApp.bundleId],
						{ encoding: "utf8", timeout: 700 },
					);
					const next = parseLsappinfoStatusLabel(stdout);
					const prev = lastBadgeState.get(socialApp.bundleId);
					lastBadgeState.set(socialApp.bundleId, next);

					if (!badgeBaselineSeeded || !prev) return;

					let delta = 0;
					if (next.count !== null && prev.count !== null && next.count > prev.count) {
						delta = next.count - prev.count;
					} else if (next.rawLabel && next.rawLabel !== prev.rawLabel && (next.count === null || next.count > 0)) {
						delta = 1;
					}
					if (delta > 0 && (!detected || delta > detected.unreadDelta)) {
						detected = {
							app: socialApp,
							...(next.count !== null ? { unreadCount: next.count } : {}),
							unreadDelta: delta,
						};
					}
				} catch {
					// App may have just exited
				}
			}),
		);

		if (!badgeBaselineSeeded) {
			badgeBaselineSeeded = true;
			return null;
		}
		if (!detected) return null;

		const hit = detected as { app: RunningSocialAppInfo; unreadCount?: number; unreadDelta: number };

		// 3. Optional top-right corner Vision OCR to read the live notification banner text if Screen Recording is granted!
		let ocrParsed: { sender?: string; title?: string; body?: string } | null = null;
		if (deps.captureBannerOcr) {
			try {
				const rawOcr = await deps.captureBannerOcr();
				const lines = rawOcr.split(/\r?\n/);
				const app = matchSocialApp(hit.app.bundleId);
				const hasMatchingAppHeader = app && lines.slice(0, 3).some((line) => {
					const matched = matchSocialApp(line);
					return matched?.bundleId === app.bundleId || matched?.appName === app.appName;
				});
				if (hasMatchingAppHeader) {
					const parsed = parseNotificationBannerText(lines, app);
					if (parsed && (parsed.body || parsed.sender)) {
						ocrParsed = parsed;
					}
				}
			} catch {
				// Best-effort banner OCR
			}
		}

		return {
			appName: hit.app.appName,
			displayName: hit.app.displayName,
			bundleId: hit.app.bundleId,
			...(ocrParsed?.sender ? { sender: ocrParsed.sender } : {}),
			...(ocrParsed?.title ? { title: ocrParsed.title } : {}),
			...(ocrParsed?.body ? { body: ocrParsed.body } : {}),
			...(typeof hit.unreadCount === "number" ? { unreadCount: hit.unreadCount } : {}),
			unreadDelta: hit.unreadDelta,
			source: ocrParsed ? "banner_ocr" : "dock_badge",
			observedAt: now,
		};
	}

	return {
		poll,
		resetBaseline: () => {
			badgeBaselineSeeded = false;
			lastBadgeState.clear();
		},
	};
}
