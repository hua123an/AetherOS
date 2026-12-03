import { describe, expect, it } from "vitest";
import {
	assessSocialNotificationImportance,
	buildInstantProactiveNudge,
	classifyClipboardText,
	extractClipboardUrl,
	inferClipboardUrlIntent,
	parseLsappinfoRunningSocialApps,
	parseLsappinfoStatusLabel,
	parseNotificationBannerText,
	ProactivePreferenceLearner,
	ProactiveTriggerDetector,
	type DesktopAmbientSnapshot,
} from "./proactive-observer.js";
import { cleanAndRedactOcrText } from "./vision-ocr.js";

function makeSnap(partial: Partial<DesktopAmbientSnapshot> = {}): DesktopAmbientSnapshot {
	return {
		capturedAt: 1_000,
		appName: "Google Chrome",
		windowTitle: "GitHub PR #42",
		browserUrl: "https://github.com/org/repo/pull/42",
		browserTitle: "Fix race condition · PR #42",
		isBrowser: true,
		isSelf: false,
		clipboardHasImage: false,
		...partial,
	};
}

describe("ProactiveTriggerDetector", () => {
	it("classifies errors, code, URLs, and English foreign prose", () => {
		expect(classifyClipboardText("TypeError: cannot read properties of undefined\n  at app.ts:42:11")).toBe("error");
		expect(classifyClipboardText("export function computeScore(items: number[]) { return items.length; }")).toBe("code");
		expect(classifyClipboardText("https://arxiv.org/abs/2501.12345")).toBe("url");
		expect(
			classifyClipboardText(
				"Proactive agents continuously observe user workflows and surface concise assistance at high-leverage moments without stealing window focus.",
			),
		).toBe("foreign");
	});

	it("does not trigger on baseline clipboard at startup, then fires immediately on new error copy and dedupes", () => {
		const detector = new ProactiveTriggerDetector({ highPriorityCooldownMs: 10_000 });
		const t0 = 100_000;
		// Startup baseline with existing error text should NOT trigger
		expect(
			detector.observe(
				makeSnap({
					appName: "Terminal",
					isBrowser: false,
					browserUrl: undefined,
					browserTitle: undefined,
					clipboardText: "Error: old startup error",
					clipboardKind: "error",
				}),
				t0,
			),
		).toBeNull();

		// User copies a fresh error stack
		const errSnap = makeSnap({
			appName: "Terminal",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
			clipboardText: "Error: ECONNREFUSED 127.0.0.1:5180 at TCPConnectWrap",
			clipboardKind: "error",
		});
		const trigger = detector.observe(errSnap, t0 + 2_000);
		expect(trigger?.triggerKind).toBe("clipboard_error");
		expect(trigger?.priority).toBe("high");
		detector.markNudgeDelivered(trigger!, t0 + 2_000);

		// Same error does not re-trigger
		expect(detector.observe(errSnap, t0 + 20_000)).toBeNull();
	});

	it("triggers clipboard_image and clipboard_foreign, while blocking secrets and sensitive apps", () => {
		const detector = new ProactiveTriggerDetector({ highPriorityCooldownMs: 5_000, mediumPriorityCooldownMs: 5_000 });
		const t0 = 200_000;
		detector.seedBaseline(makeSnap({ appName: "Cursor", isBrowser: false, browserUrl: undefined, browserTitle: undefined }), t0);

		// Secret key must be silently ignored
		expect(
			detector.observe(
				makeSnap({
					appName: "Cursor",
					isBrowser: false,
					browserUrl: undefined,
					clipboardText: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
					clipboardKind: "code",
				}),
				t0 + 6_000,
			),
		).toBeNull();

		// Fresh screenshot triggers immediately
		const imgTrigger = detector.observe(
			makeSnap({
				appName: "Cursor",
				isBrowser: false,
				browserUrl: undefined,
				clipboardHasImage: true,
				clipboardImageKey: "img-abc123",
			}),
			t0 + 7_000,
		);
		expect(imgTrigger?.triggerKind).toBe("clipboard_image");
		detector.markNudgeDelivered(imgTrigger!, t0 + 7_000);

		// English passage copied after cooldown
		const foreignTrigger = detector.observe(
			makeSnap({
				appName: "Preview",
				isBrowser: false,
				browserUrl: undefined,
				clipboardText:
					"Modern desktop assistants should observe ambient context politely and propose one-click actions rather than waiting for manual copy-pasting.",
				clipboardKind: "foreign",
			}),
			t0 + 15_000,
		);
		expect(foreignTrigger?.triggerKind).toBe("clipboard_foreign");
	});

	it("fires browser_dwell only after dwelling >= 6s on substantive pages, not rapid tab switches", () => {
		const detector = new ProactiveTriggerDetector({ browserDwellMs: 6_000 });
		const t0 = 300_000;
		detector.seedBaseline(makeSnap({ appName: "Cursor", isBrowser: false, browserUrl: undefined, browserTitle: undefined }), t0);

		const pageA = makeSnap({ browserUrl: "https://github.com/org/repo/pull/101", browserTitle: "PR 101" });
		const pageB = makeSnap({ browserUrl: "https://arxiv.org/abs/2501.00001", browserTitle: "Proactive AI Agents" });

		// Switch to page A for only 3s -> no trigger
		expect(detector.observe(pageA, t0 + 1_000)).toBeNull();
		expect(detector.observe(pageA, t0 + 4_000)).toBeNull();

		// Switch to page B and dwell 6.5s -> triggers browser_dwell
		expect(detector.observe(pageB, t0 + 5_000)).toBeNull();
		const dwell = detector.observe(pageB, t0 + 11_500);
		expect(dwell?.triggerKind).toBe("browser_dwell");
		expect(dwell?.dwellSec).toBeGreaterThanOrEqual(6);
		detector.markNudgeDelivered(dwell!, t0 + 11_500);

		// Continuing to dwell on same page does not re-trigger
		expect(detector.observe(pageB, t0 + 90_000)).toBeNull();
	});

	it("detects dev <-> browser context bouncing and respects user dismiss & snooze", () => {
		const detector = new ProactiveTriggerDetector({ bounceThreshold: 4, browserDwellMs: 60_000 });
		const t0 = 400_000;
		const ide = makeSnap({ appName: "Cursor", windowTitle: "main.ts", isBrowser: false, browserUrl: undefined, browserTitle: undefined });
		const web = makeSnap({ appName: "Google Chrome", browserUrl: "https://stackoverflow.com/questions/123", browserTitle: "Electron focus" });

		detector.seedBaseline(ide, t0);
		expect(detector.observe(web, t0 + 2_000)).toBeNull(); // switch 1
		expect(detector.observe(ide, t0 + 5_000)).toBeNull(); // switch 2
		expect(detector.observe(web, t0 + 8_000)).toBeNull(); // switch 3
		const bounce = detector.observe(ide, t0 + 11_000); // switch 4 -> trigger!
		expect(bounce?.triggerKind).toBe("context_bounce");
		expect(bounce?.bounceCount).toBe(4);

		// User dismissal pauses passive triggers
		detector.markUserDismissed(t0 + 12_000);
		expect(detector.observe(makeSnap({ appName: "Preview", isBrowser: false, browserUrl: undefined, clipboardText: "This is a long enough English paragraph copied right after the user dismissed a proactive bubble so it should stay politely quiet.", clipboardKind: "foreign" }), t0 + 20_000)).toBeNull();

		// Snooze pauses even downloads
		detector.snooze(30, t0 + 25_000);
		expect(
			detector.observeDownload({ name: "report.pdf", path: "/tmp/report.pdf", sizeBytes: 1024 }, ide, t0 + 30_000),
		).toBeNull();

		// Un-snooze allows downloads
		detector.snooze(0, t0 + 31_000);
		const dl = detector.observeDownload({ name: "report.pdf", path: "/tmp/report.pdf", sizeBytes: 1024 }, ide, t0 + 32_000);
		expect(dl?.triggerKind).toBe("download_arrived");
		expect(dl?.downloadFile?.name).toBe("report.pdf");
	});

	it("supports fast 2s browser dwell, clipboard_text, app_context_enter, and zero-latency instant nudges", () => {
		const detector = new ProactiveTriggerDetector();
		const t0 = 500_000;
		const finder = makeSnap({ appName: "Finder", windowTitle: "Desktop", isBrowser: false, browserUrl: undefined, browserTitle: undefined });
		detector.seedBaseline(finder, t0);

		// Copying a 28-char Chinese question immediately fires clipboard_text
		const textSnap = makeSnap({
			appName: "WeChat",
			windowTitle: "产品讨论群",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
			clipboardText: "为什么 Electron 透明浮窗在 macOS 上切换焦点后容易闪一下？",
			clipboardKind: "text",
		});
		const textTrigger = detector.observe(textSnap, t0 + 500);
		expect(textTrigger?.triggerKind).toBe("clipboard_text");
		const instantText = buildInstantProactiveNudge(textTrigger!, t0 + 500);
		expect(instantText?.source).toBe("instant");
		expect(instantText?.refining).toBe(true);
		expect(instantText?.primaryAction.attachClipboard).toBe(true);
		detector.markNudgeDelivered(textTrigger!, t0 + 500);

		// Switching to Preview with a PDF fires app_context_enter after 2.5s dwell
		const pdfSnap = makeSnap({
			appName: "Preview",
			windowTitle: "系统架构设计.pdf",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
			clipboardText: textSnap.clipboardText,
			clipboardKind: "text",
		});
		expect(detector.observe(pdfSnap, t0 + 13_000)).toBeNull();
		const appTrigger = detector.observe(pdfSnap, t0 + 15_600);
		expect(appTrigger?.triggerKind).toBe("app_context_enter");
		const instantPdf = buildInstantProactiveNudge(appTrigger!, t0 + 15_600);
		expect(instantPdf?.pose).toBe("reading");
		expect(instantPdf?.primaryAction.attachScreen).toBe(true);
		detector.markNudgeDelivered(appTrigger!, t0 + 15_600);
		const otherDocument = { ...pdfSnap, windowTitle: "另一个文档.pdf" };
		expect(detector.observe(otherDocument, t0 + 80_000)).toBeNull();
		expect(detector.observe(otherDocument, t0 + 83_000)).toBeNull();
	});

	it("tracks episodic storyline, prevents self-trigger on own clipboard copy, learns habits, and redacts OCR secrets", () => {
		const detector = new ProactiveTriggerDetector();
		const t0 = 600_000;
		const term = makeSnap({ appName: "Terminal", windowTitle: "yarn build", isBrowser: false, browserUrl: undefined, browserTitle: undefined });
		detector.seedBaseline(term, t0);

		const web = makeSnap({
			appName: "Google Chrome",
			browserUrl: "https://github.com/org/repo/issues/7",
			browserTitle: "Issue #7: OCR pipeline",
		});
		detector.observe(web, t0 + 1_000);
		const story = detector.getEpisodicStory(t0 + 2_000).join("\n");
		expect(story).toContain("Google Chrome");
		expect(story).toContain("Issue #7");

		// Writing our own deliverable to clipboard must NOT trigger clipboard_text/clipboard_foreign
		const deliverable = "Proactive desktop intelligence should never re-trigger itself when the user copies an AI-prepared translation directly from the bubble.";
		detector.acknowledgeOwnClipboardWrite(deliverable);
		const selfCopySnap = makeSnap({
			appName: "Terminal",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
			clipboardText: deliverable,
			clipboardKind: "foreign",
		});
		expect(detector.observe(selfCopySnap, t0 + 2_500)).toBeNull();

		// Adaptive habit learner suppresses repeatedly dismissed passive domains/apps and summarizes preferences
		const learner = new ProactivePreferenceLearner();
		const noisyCtx = makeSnap({ appName: "Google Chrome", browserUrl: "https://news.ycombinator.com/item?id=1" });
		learner.record("browser_dwell", "dismissed", noisyCtx);
		learner.record("browser_dwell", "dismissed", noisyCtx);
		expect(learner.shouldSuppressPassive("browser_dwell", noisyCtx)).toBe(false);
		learner.record("browser_dwell", "dismissed", noisyCtx);
		expect(learner.shouldSuppressPassive("browser_dwell", noisyCtx)).toBe(true);
		expect(learner.shouldSuppressPassive("clipboard_error", noisyCtx)).toBe(false);

		learner.record("clipboard_error", "accepted", term);
		learner.record("clipboard_error", "accepted", term);
		const summary = learner.summarizeForPrompt();
		expect(summary).toContain("clipboard_error");
		expect(summary).toContain("news.ycombinator.com");

		// Local Apple Vision OCR redactor removes API keys, JWTs, and password lines while keeping real errors
		const ocr = cleanAndRedactOcrText(
			[
				"TypeError: Cannot read properties of undefined",
				"TypeError: Cannot read properties of undefined",
				"OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
				"password: super-secret-value",
				"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
				"at apps/desktop/electron/main.ts:142:9",
			].join("\n"),
		);
		expect(ocr).toContain("TypeError: Cannot read properties of undefined");
		expect(ocr).toContain("at apps/desktop/electron/main.ts:142:9");
		expect(ocr).not.toContain("sk-proj-1234567890");
		expect(ocr).not.toContain("super-secret-value");
		expect(ocr).not.toContain("eyJhbGciOi");
	});

	it("detects embedded shared URLs, infers browser-open vs agent-analyze dual intents, and learns user URL habits", () => {
		expect(extractClipboardUrl("看看这个 PR https://github.com/org/repo/pull/42。")).toBe("https://github.com/org/repo/pull/42");
		expect(classifyClipboardText("群里发了个会议 https://meeting.tencent.com/dm/abc123")).toBe("url");
		// Error stack containing a URL still classifies as error, not URL
		expect(classifyClipboardText("TypeError: fetch failed at https://api.example.com/v1\n  at app.ts:12:3")).toBe("error");

		const detector = new ProactiveTriggerDetector({ mediumPriorityCooldownMs: 1_000 });
		const t0 = 700_000;
		const wechatSnap = makeSnap({
			appName: "微信",
			bundleId: "com.tencent.xinWeChat",
			windowTitle: "产品群",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
		});
		detector.seedBaseline(wechatSnap, t0);

		// 1. Meeting/video link copied in WeChat -> prefers opening in browser, STILL offers Agent analyze
		const meetingSnap = makeSnap({
			...wechatSnap,
			clipboardText: "快进会 https://meeting.tencent.com/dm/xyz999",
			clipboardKind: "url",
		});
		const meetingTrigger = detector.observe(meetingSnap, t0 + 2_000);
		expect(meetingTrigger?.triggerKind).toBe("clipboard_url");
		const meetingNudge = buildInstantProactiveNudge(meetingTrigger!, t0 + 2_000);
		expect(meetingNudge?.primaryAction.kind).toBe("open_url");
		expect(meetingNudge?.primaryAction.url).toBe("https://meeting.tencent.com/dm/xyz999");
		expect(meetingNudge?.secondaryAction?.kind).toBe("agent_prompt");
		expect(meetingNudge?.secondaryAction?.attachClipboard).toBe(true);
		detector.markNudgeDelivered(meetingTrigger!, t0 + 2_000);

		// 2. GitHub PR link -> prefers Agent analysis first, STILL offers 1-click browser open!
		const prIntent = inferClipboardUrlIntent("https://github.com/org/repo/pull/88", wechatSnap);
		expect(prIntent.prefer).toBe("agent_prompt");

		// 3. Learner adapts primary intent when user repeatedly opens links from a host in browser
		const learner = new ProactivePreferenceLearner();
		learner.recordUrlIntent("open_url", "https://github.com/org/repo/pull/88");
		learner.recordUrlIntent("open_url", "https://github.com/org/repo/pull/89");
		expect(learner.getPreferredUrlIntent("https://github.com/org/repo/pull/90")).toBe("open_url");
		expect(inferClipboardUrlIntent("https://github.com/org/repo/pull/90", wechatSnap, "open_url").prefer).toBe("open_url");
	});

	it("parses macOS social app badges/banners, triages message importance, suppresses noise & frontmost app, and emits 1-click open-app actions", () => {
		const running = parseLsappinfoRunningSocialApps(`
 63) "微信" ASN:0x0-0x83083:
    bundleID="com.tencent.xinWeChat"
    pid = 3127 type="Foreground" flavor=3
 64) "微信 Helper" ASN:0x0-0x84084:
    bundleID="com.tencent.xinWeChat.xplayer"
    pid = 3276 type="UIElement" flavor=3
 89) "QQ" ASN:0x0-0x1a31a3:
    bundleID="com.tencent.qq"
    pid = 52889 type="Foreground" flavor=3
`);
		expect(running.map((r) => r.bundleId)).toEqual(["com.tencent.xinWeChat", "com.tencent.qq"]);

		expect(parseLsappinfoStatusLabel('"StatusLabel"={ "label"="66" }')).toEqual({ rawLabel: "66", count: 66 });
		expect(parseLsappinfoStatusLabel('"StatusLabel"=[ NULL ]')).toEqual({ rawLabel: "", count: 0 });
		expect(parseLsappinfoStatusLabel('"StatusLabel"={ "label"="•" }')).toEqual({ rawLabel: "•", count: null });

		const banner = parseNotificationBannerText(["微信", "现在", "产品经理张三", "[有人@我] 线上接口报错了，马上看一下", "23:41"]);
		expect(banner?.app?.bundleId).toBe("com.tencent.xinWeChat");
		expect(banner?.sender).toBe("产品经理张三");
		expect(banner?.body).toContain("线上接口报错");

		expect(assessSocialNotificationImportance({ sender: "张三", body: "[有人@我] 线上报错快看" }).importance).toBe("high");
		expect(assessSocialNotificationImportance({ sender: "品牌特卖", body: "限时促销优惠券抽奖活动推送" }).importance).toBe("low");
		expect(assessSocialNotificationImportance({ unreadDelta: 4 }).importance).toBe("high");

		const detector = new ProactiveTriggerDetector({ highPriorityCooldownMs: 1_000, mediumPriorityCooldownMs: 1_000 });
		const t0 = 800_000;
		const cursorSnap = makeSnap({
			appName: "Cursor",
			bundleId: "com.todesktop.230313mzl4w4u92",
			windowTitle: "main.ts",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
		});
		detector.seedBaseline(cursorSnap, t0);

		// Low-importance ad notification must NOT disturb
		expect(
			detector.observeSocialNotification(
				{
					appName: "WeChat",
					displayName: "微信",
					bundleId: "com.tencent.xinWeChat",
					sender: "某公众号订阅号",
					body: "双十一限时促销优惠券抽奖",
					source: "banner_ax",
					observedAt: t0 + 2_000,
				},
				cursorSnap,
				t0 + 2_000,
			),
		).toBeNull();

		// Already inside WeChat -> must NOT nudge to open WeChat
		const inWechatSnap = makeSnap({
			appName: "微信",
			bundleId: "com.tencent.xinWeChat",
			windowTitle: "微信",
			isBrowser: false,
			browserUrl: undefined,
			browserTitle: undefined,
		});
		expect(
			detector.observeSocialNotification(
				{
					appName: "WeChat",
					displayName: "微信",
					bundleId: "com.tencent.xinWeChat",
					sender: "张三",
					body: "[有人@我] 紧急确认一下",
					source: "banner_ax",
					observedAt: t0 + 3_000,
				},
				inWechatSnap,
				t0 + 3_000,
			),
		).toBeNull();

		// Urgent @mention while user is in Cursor -> fires high-priority nudge with 1-click open WeChat + analyze/draft reply!
		const urgentTrigger = detector.observeSocialNotification(
			{
				appName: "WeChat",
				displayName: "微信",
				bundleId: "com.tencent.xinWeChat",
				sender: "张三",
				body: "[有人@我] 线上接口报错了，马上看一下",
				source: "banner_ax",
				observedAt: t0 + 4_000,
			},
			cursorSnap,
			t0 + 4_000,
		);
		expect(urgentTrigger?.triggerKind).toBe("social_notification");
		expect(urgentTrigger?.priority).toBe("high");
		const instant = buildInstantProactiveNudge(urgentTrigger!, t0 + 4_000);
		expect(instant?.urgency).toBe("high");
		expect(instant?.primaryAction.kind).toBe("activate_app");
		expect(instant?.primaryAction.bundleId).toBe("com.tencent.xinWeChat");
		expect(instant?.secondaryAction?.kind).toBe("agent_prompt");
	});
});
