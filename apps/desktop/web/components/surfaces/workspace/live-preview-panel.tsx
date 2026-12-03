import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	AlertCircle,
	Camera,
	Check,
	CircleStop,
	Copy,
	ExternalLink,
	Globe,
	Monitor,
	MousePointer,
	Play,
	RefreshCw,
	Share2,
	Smartphone,
	Sparkles,
	Tablet,
	Terminal,
	X,
} from "../../icons";
import { desktopApi } from "../../../api";
import type { ProjectPreviewDetection, ProjectPreviewState } from "../../../types";

export type DeviceViewport = "desktop" | "tablet" | "mobile";

export interface ElementPickedData {
	selector: string;
	tagName: string;
	className?: string;
	id?: string;
	text?: string;
}

export interface PreviewRuntimeError {
	id: string;
	ts: number;
	kind: string;
	message: string;
	source?: string;
	line?: number;
	col?: number;
	stack?: string;
}

export interface PreviewScreenshotPayload {
	mimeType: string;
	data: string;
	url?: string;
}

export function buildSandboxHtmlDocument(rawHtml?: string): string {
	const raw = rawHtml || "";
	if (raw.includes("<!DOCTYPE html>") || raw.includes("<html")) {
		return raw;
	}
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #ffffff;
      color: #0f172a;
    }
    .aether-inspector-highlight {
      outline: 2px solid #3b82f6 !important;
      outline-offset: 1px !important;
      background-color: rgba(59, 130, 246, 0.1) !important;
      cursor: crosshair !important;
    }
  </style>
</head>
<body>
  ${raw}
  <script>
    window.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'AETHER_SET_INSPECTOR') {
        window.__aether_inspector = Boolean(e.data.active);
      }
    });

    document.addEventListener('mouseover', (e) => {
      if (!window.__aether_inspector) return;
      const el = e.target;
      if (!el || el === document.body) return;
      el.classList.add('aether-inspector-highlight');
    }, true);

    document.addEventListener('mouseout', (e) => {
      if (!window.__aether_inspector) return;
      const el = e.target;
      if (el) el.classList.remove('aether-inspector-highlight');
    }, true);

    document.addEventListener('click', (e) => {
      if (!window.__aether_inspector) return;
      e.preventDefault();
      e.stopPropagation();
      const el = e.target;
      if (!el) return;
      el.classList.remove('aether-inspector-highlight');

      let selector = el.tagName.toLowerCase();
      if (el.id) selector += '#' + el.id;
      else if (el.className && typeof el.className === 'string') {
        const cls = el.className.split(/\\s+/).filter(c => c && !c.includes('aether')).slice(0, 2).join('.');
        if (cls) selector += '.' + cls;
      }

      window.parent.postMessage({
        type: 'AETHER_ELEMENT_PICKED',
        tagName: el.tagName.toLowerCase(),
        selector,
        className: el.className || '',
        id: el.id || '',
        text: (el.innerText || el.textContent || '').trim().slice(0, 60),
      }, '*');
    }, true);

    (function() {
      const postErr = (kind, msg, source, line, col, stack) => {
        try {
          window.parent.postMessage({
            type: 'AETHER_PREVIEW_ERROR',
            kind,
            message: String(msg || 'Unknown error').slice(0, 600),
            source: source ? String(source).slice(0, 240) : '',
            line: typeof line === 'number' ? line : undefined,
            col: typeof col === 'number' ? col : undefined,
            stack: stack ? String(stack).slice(0, 1200) : '',
          }, '*');
        } catch {}
      };
      window.addEventListener('error', (ev) => {
        if (!ev) return;
        postErr('error', ev.message || ev.error?.message || 'Script error', ev.filename, ev.lineno, ev.colno, ev.error?.stack);
      });
      window.addEventListener('unhandledrejection', (ev) => {
        const reason = ev?.reason;
        postErr('unhandledrejection', reason?.message || String(reason || 'Unhandled Promise Rejection'), '', undefined, undefined, reason?.stack);
      });
      const origErr = console.error;
      console.error = function(...args) {
        try {
          postErr('console.error', args.map((a) => (a instanceof Error ? (a.stack || a.message) : typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' '));
        } catch {}
        return origErr.apply(console, args);
      };
    })();
  </script>
</body>
</html>`;
}

export function LivePreviewPanel({
	workspaceCwd,
	defaultHtml,
	defaultUrl,
	detectedLocalUrls = [],
	initialMode,
	autoStartRequest,
	isOpen,
	onClose,
	onInspectElement,
	onSendErrorToAi,
	onCaptureScreenshot,
	onPreviewStateChange,
}: {
	workspaceCwd?: string;
	defaultHtml?: string;
	defaultUrl?: string;
	detectedLocalUrls?: string[];
	initialMode?: "sandbox" | "url";
	autoStartRequest?: { entryFile: string; nonce: number };
	isOpen: boolean;
	onClose(): void;
	onInspectElement?(info: ElementPickedData): void;
	onSendErrorToAi?(prompt: string): void;
	onCaptureScreenshot?(shot: PreviewScreenshotPayload): void;
	onPreviewStateChange?(state: ProjectPreviewState | null): void;
}) {
	const [mode, setMode] = useState<"sandbox" | "url">(
		initialMode ?? (defaultUrl ? "url" : defaultHtml ? "sandbox" : "url"),
	);
	const [currentUrl, setCurrentUrl] = useState(defaultUrl ?? "");
	const [inputUrl, setInputUrl] = useState(defaultUrl ?? "");
	const [viewport, setViewport] = useState<DeviceViewport>("desktop");
	const [inspectorActive, setInspectorActive] = useState(false);
	const [pickedElement, setPickedElement] = useState<ElementPickedData | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);
	const [runtimeErrors, setRuntimeErrors] = useState<PreviewRuntimeError[]>([]);
	const [runtimeErrorsOpen, setRuntimeErrorsOpen] = useState(false);
	const [capturingShot, setCapturingShot] = useState(false);
	const [shotCaptured, setShotCaptured] = useState(false);

	// Managed Project Preview Server + Public Share Tunnel state
	const [detection, setDetection] = useState<ProjectPreviewDetection | null>(null);
	const [previewState, setPreviewState] = useState<ProjectPreviewState | null>(null);
	const [selectedPreset, setSelectedPreset] = useState<string>("auto");
	const [customCommand, setCustomCommand] = useState<string>("");
	const [busyAction, setBusyAction] = useState<"start" | "stop" | "tunnel" | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [logsOpen, setLogsOpen] = useState(false);
	const [copiedShare, setCopiedShare] = useState(false);

	// Resizable split pane width
	const [panelWidth, setPanelWidth] = useState<number>(540);
	const [dragging, setDragging] = useState(false);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const lastAutoNonceRef = useRef<number | undefined>(undefined);

	useEffect(() => {
		if (initialMode) setMode(initialMode);
	}, [initialMode]);

	useEffect(() => {
		if (defaultUrl) {
			setMode("url");
			setCurrentUrl(defaultUrl);
			setInputUrl(defaultUrl);
			setRefreshKey((k) => k + 1);
		}
	}, [defaultUrl]);

	useEffect(() => {
		onPreviewStateChange?.(previewState);
	}, [previewState, onPreviewStateChange]);

	// Detect workspace project type & check if a managed preview server is already running
	useEffect(() => {
		if (!isOpen || !workspaceCwd) return;
		let cancelled = false;
		void Promise.all([
			desktopApi.previewDetect(workspaceCwd).catch(() => null),
			desktopApi.previewStatus(workspaceCwd).catch(() => null),
		]).then(([det, status]) => {
			if (cancelled) return;
			if (det) {
				setDetection(det);
				if (det.suggestedCommand) setCustomCommand((prev) => prev || det.suggestedCommand || "");
			}
			if (status) {
				setPreviewState(status);
				if (status.url && !defaultUrl) {
					setCurrentUrl((prev) => prev || status.url || "");
					setInputUrl((prev) => prev || status.url || "");
				}
			}
		});
		return () => { cancelled = true; };
	}, [isOpen, workspaceCwd, defaultUrl]);

	// Poll status while starting, running, or establishing a tunnel
	useEffect(() => {
		if (!isOpen || !workspaceCwd) return;
		const shouldPoll =
			previewState?.status === "starting" ||
			previewState?.status === "running" ||
			previewState?.tunnel?.status === "starting" ||
			previewState?.tunnel?.status === "running";
		if (!shouldPoll) return;
		const intervalMs = previewState?.status === "starting" || previewState?.tunnel?.status === "starting" ? 800 : 3000;
		const timer = window.setInterval(() => {
			void desktopApi
				.previewStatus(workspaceCwd)
				.then((next) => {
					setPreviewState(next);
					if (next.url && !currentUrl) {
						setCurrentUrl(next.url);
						setInputUrl(next.url);
					}
				})
				.catch(() => undefined);
		}, intervalMs);
		return () => window.clearInterval(timer);
	}, [isOpen, workspaceCwd, previewState?.status, previewState?.tunnel?.status, currentUrl]);

	const handleStartProject = useCallback(
		async (override?: { preset?: string; mode?: "static" | "command"; entryFile?: string; command?: string }) => {
			if (!workspaceCwd) return;
			setBusyAction("start");
			setActionError(null);
			setMode("url");
			try {
				const preset = override?.preset ?? selectedPreset;
				let reqMode: "static" | "command" | undefined = override?.mode;
				let reqCommand: string | undefined = override?.command;
				let reqEntryFile: string | undefined = override?.entryFile;
				if (!reqMode) {
					if (preset === "static") {
						reqMode = "static";
						reqEntryFile = detection?.entryFile || "index.html";
					} else if (preset.startsWith("html:")) {
						reqMode = "static";
						reqEntryFile = preset.slice(5);
					} else if (preset.startsWith("cmd:")) {
						reqMode = "command";
						reqCommand = preset.slice(4);
					} else if (preset === "custom") {
						reqMode = "command";
						reqCommand = customCommand.trim();
					} else if (detection) {
						reqMode = detection.suggestedMode;
						reqCommand = detection.suggestedCommand;
						reqEntryFile = detection.entryFile;
					}
				}
				const next = await desktopApi.previewStart({
					cwd: workspaceCwd,
					mode: reqMode,
					command: reqCommand,
					entryFile: reqEntryFile,
				});
				setPreviewState(next);
				if (next.mode === "static" && next.entryFile && override?.entryFile) {
					setSelectedPreset(`html:${next.entryFile}`);
				}
				if (next.url) {
					setCurrentUrl(next.url);
					setInputUrl(next.url);
					setRefreshKey((k) => k + 1);
				} else if (next.status === "starting") {
					setLogsOpen(true);
				}
			} catch (err) {
				setActionError(err instanceof Error ? err.message : String(err));
			} finally {
				setBusyAction(null);
			}
		},
		[workspaceCwd, selectedPreset, customCommand, detection],
	);

	// Auto-start static server whenever user clicks "在线预览" on a specific changed HTML file
	useEffect(() => {
		if (!isOpen || !workspaceCwd || !autoStartRequest) return;
		if (lastAutoNonceRef.current === autoStartRequest.nonce) return;
		lastAutoNonceRef.current = autoStartRequest.nonce;
		void desktopApi.previewDetect(workspaceCwd).then((det) => {
			if (det) setDetection(det);
		}).catch(() => undefined);
		void handleStartProject({ mode: "static", entryFile: autoStartRequest.entryFile });
	}, [isOpen, workspaceCwd, autoStartRequest, handleStartProject]);

	const handleStopProject = async () => {
		if (!workspaceCwd) return;
		setBusyAction("stop");
		setActionError(null);
		try {
			const next = await desktopApi.previewStop(workspaceCwd);
			setPreviewState(next);
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusyAction(null);
		}
	};

	const handleToggleTunnel = async () => {
		if (!workspaceCwd) return;
		setActionError(null);
		const tunnelActive =
			previewState?.tunnel?.status === "running" || previewState?.tunnel?.status === "starting";
		setBusyAction("tunnel");
		try {
			if (tunnelActive) {
				const next = await desktopApi.previewTunnelStop(workspaceCwd);
				setPreviewState(next);
			} else {
				const targetUrl = currentUrl.trim() || previewState?.url || inputUrl.trim();
				if (!targetUrl) {
					setActionError("请先启动本地预览服务或填入本地预览地址（如 http://127.0.0.1:5173）");
					return;
				}
				const next = await desktopApi.previewTunnelStart({ cwd: workspaceCwd, targetUrl });
				setPreviewState(next);
				if (next.tunnel?.error) setActionError(next.tunnel.error);
			}
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusyAction(null);
		}
	};

	// Drag-to-resize handler
	useEffect(() => {
		if (!dragging) return;
		const onMove = (e: MouseEvent) => {
			const maxWidth = Math.max(420, Math.floor(window.innerWidth * 0.72));
			const next = Math.min(maxWidth, Math.max(340, window.innerWidth - e.clientX));
			setPanelWidth(next);
		};
		const onUp = () => setDragging(false);
		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", onUp);
		return () => {
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", onUp);
		};
	}, [dragging]);

	const sandboxDoc = useMemo(() => buildSandboxHtmlDocument(defaultHtml), [defaultHtml]);

	// Listen for element inspection & runtime error events from iframe (HTML sandbox & built-in static preview)
	useEffect(() => {
		const handleMessage = (e: MessageEvent) => {
			if (e.data?.type === "AETHER_ELEMENT_PICKED") {
				const picked: ElementPickedData = {
					selector: e.data.selector,
					tagName: e.data.tagName,
					className: e.data.className,
					id: e.data.id,
					text: e.data.text,
				};
				setPickedElement(picked);
				setInspectorActive(false);
				onInspectElement?.(picked);
			} else if (e.data?.type === "AETHER_PREVIEW_ERROR") {
				const message = String(e.data.message || "Unknown runtime error").trim();
				if (!message) return;
				const nextErr: PreviewRuntimeError = {
					id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					ts: Date.now(),
					kind: String(e.data.kind || "error"),
					message,
					source: typeof e.data.source === "string" && e.data.source ? e.data.source : undefined,
					line: typeof e.data.line === "number" ? e.data.line : undefined,
					col: typeof e.data.col === "number" ? e.data.col : undefined,
					stack: typeof e.data.stack === "string" && e.data.stack ? e.data.stack : undefined,
				};
				setRuntimeErrors((prev) => {
					const last = prev[prev.length - 1];
					if (last && last.message === nextErr.message && Date.now() - last.ts < 800) {
						return prev;
					}
					return [...prev.slice(-29), nextErr];
				});
			}
		};
		window.addEventListener("message", handleMessage);
		return () => window.removeEventListener("message", handleMessage);
	}, [onInspectElement]);

	// Clear stale runtime errors whenever the preview URL or refresh key changes
	useEffect(() => {
		setRuntimeErrors([]);
		setRuntimeErrorsOpen(false);
	}, [currentUrl, refreshKey, mode]);

	const handleCapturePreviewScreenshot = useCallback(async () => {
		if (!iframeRef.current || !onCaptureScreenshot || capturingShot) return;
		const rect = iframeRef.current.getBoundingClientRect();
		if (rect.width < 20 || rect.height < 20) return;
		setCapturingShot(true);
		setActionError(null);
		try {
			const res = await desktopApi.capturePreviewRegion({
				x: rect.x,
				y: rect.y,
				width: rect.width,
				height: rect.height,
			});
			onCaptureScreenshot({
				mimeType: res.mimeType,
				data: res.data,
				url: mode === "url" ? currentUrl || previewState?.url : undefined,
			});
			setShotCaptured(true);
			window.setTimeout(() => setShotCaptured(false), 1600);
		} catch (err) {
			setActionError(err instanceof Error ? err.message : "截取预览画面失败");
		} finally {
			setCapturingShot(false);
		}
	}, [onCaptureScreenshot, capturingShot, mode, currentUrl, previewState?.url]);

	const handleSendRuntimeErrorsToAi = useCallback(() => {
		if (!onSendErrorToAi || runtimeErrors.length === 0) return;
		const formatted = runtimeErrors
			.slice(-8)
			.map((err, idx) => {
				const loc = err.source ? ` (${err.source}${err.line ? `:${err.line}${err.col ? `:${err.col}` : ""}` : ""})` : "";
				return `${idx + 1}. [${err.kind}] ${err.message}${loc}${err.stack ? `\n${err.stack}` : ""}`;
			})
			.join("\n\n");
		const target = mode === "url" && (previewState?.entryFile || currentUrl)
			? `（页面：${previewState?.entryFile || currentUrl}）`
			: "";
		onSendErrorToAi(`实时预览页面运行出现以下前端报错${target}，请帮我排查并修复：\n\`\`\`\n${formatted}\n\`\`\``);
	}, [onSendErrorToAi, runtimeErrors, mode, previewState?.entryFile, currentUrl]);

	// Sync inspector toggle into iframe
	useEffect(() => {
		if (iframeRef.current?.contentWindow) {
			iframeRef.current.contentWindow.postMessage(
				{ type: "AETHER_SET_INSPECTOR", active: inspectorActive },
				"*",
			);
		}
	}, [inspectorActive]);

	const handleRefresh = useCallback(() => {
		setRefreshKey((k) => k + 1);
		if (mode === "url") {
			const trimmed = inputUrl.trim();
			if (trimmed) {
				const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
				setCurrentUrl(normalized);
				setInputUrl(normalized);
			}
		}
	}, [mode, inputUrl]);

	const handleOpenExternal = () => {
		const url = mode === "url" ? (currentUrl || previewState?.url) : undefined;
		if (url) void desktopApi.openExternal(url);
	};

	const handleCopyShareUrl = () => {
		const pub = previewState?.tunnel?.publicUrl;
		if (!pub) return;
		void navigator.clipboard.writeText(pub).then(() => {
			setCopiedShare(true);
			window.setTimeout(() => setCopiedShare(false), 1800);
		});
	};

	if (!isOpen) return null;

	const viewportWidth = viewport === "mobile" ? "375px" : viewport === "tablet" ? "768px" : "100%";
	const serverRunning = previewState?.status === "running";
	const serverStarting = previewState?.status === "starting" || busyAction === "start";
	const tunnelStatus = previewState?.tunnel?.status ?? "idle";
	const publicUrl = previewState?.tunnel?.publicUrl;
	const canPickElement = mode === "sandbox" || (mode === "url" && previewState?.mode === "static" && serverRunning);
	const stderrLogs = (previewState?.logs ?? []).filter((l) => l.stream === "stderr");

	return (
		<div
			className={`live-preview-panel${dragging ? " is-dragging" : ""}`}
			style={{ width: `${panelWidth}px`, maxWidth: "74vw" }}
			role="region"
			aria-label="实时项目预览"
		>
			<div
				className="live-preview-resize-handle"
				role="separator"
				aria-orientation="vertical"
				aria-label="拖动调整预览宽度"
				onMouseDown={() => setDragging(true)}
			/>

			{/* Row 1: Mode + URL + Device & Action Controls */}
			<div className="live-preview-toolbar">
				<div className="preview-mode-switch">
					<button
						type="button"
						className={`preview-mode-btn ${mode === "url" ? "active" : ""}`}
						onClick={() => setMode("url")}
						title="预览本地项目服务或静态站点"
					>
						项目
					</button>
					<button
						type="button"
						className={`preview-mode-btn ${mode === "sandbox" ? "active" : ""}`}
						onClick={() => setMode("sandbox")}
						title="渲染当前会话生成的内联 HTML/SVG"
					>
						沙箱
					</button>
				</div>

				{mode === "url" && (
					<div className="preview-url-bar">
						<Globe size={12} className="url-icon" />
						<input
							type="text"
							className="preview-url-input"
							value={inputUrl}
							onChange={(e) => setInputUrl(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") handleRefresh();
							}}
							placeholder="输入或启动本地预览地址 (http://127.0.0.1:xxxx)"
						/>
					</div>
				)}

				<div className="preview-controls">
					{canPickElement && (
						<button
							type="button"
							className={`preview-tool-btn ${inspectorActive ? "active" : ""}`}
							onClick={() => setInspectorActive((v) => !v)}
							title={inspectorActive ? "退出元素拾取（点击页面元素即可填入输入框）" : "点击拾取页面元素并填入对话输入框"}
							aria-label={inspectorActive ? "退出元素拾取" : "拾取页面元素"}
							aria-pressed={inspectorActive}
						>
							<MousePointer size={12} />
						</button>
					)}

					<div className="viewport-segmented">
						<button
							type="button"
							className={`viewport-btn ${viewport === "desktop" ? "active" : ""}`}
							onClick={() => setViewport("desktop")}
							title="桌面全宽"
						>
							<Monitor size={12} />
						</button>
						<button
							type="button"
							className={`viewport-btn ${viewport === "tablet" ? "active" : ""}`}
							onClick={() => setViewport("tablet")}
							title="平板 (768px)"
						>
							<Tablet size={12} />
						</button>
						<button
							type="button"
							className={`viewport-btn ${viewport === "mobile" ? "active" : ""}`}
							onClick={() => setViewport("mobile")}
							title="手机 (375px)"
						>
							<Smartphone size={12} />
						</button>
					</div>

					<button type="button" className="preview-tool-btn" onClick={handleRefresh} title="刷新预览">
						<RefreshCw size={12} />
					</button>

					{onCaptureScreenshot && (mode === "sandbox" || Boolean(currentUrl)) && (
						<button
							type="button"
							className={`preview-tool-btn${shotCaptured ? " active" : ""}`}
							disabled={capturingShot}
							onClick={() => void handleCapturePreviewScreenshot()}
							title="截图当前预览画面并附带到对话输入框（直接让 AI 按图修改）"
							aria-label="截图预览发给 AI"
						>
							{shotCaptured ? <Check size={12} /> : <Camera size={12} />}
						</button>
					)}

					{mode === "url" && currentUrl && (
						<button
							type="button"
							className="preview-tool-btn"
							onClick={handleOpenExternal}
							title="在系统默认浏览器中打开"
						>
							<ExternalLink size={12} />
						</button>
					)}

					<button type="button" className="preview-close-btn" onClick={onClose} title="关闭预览面板">
						<X size={14} />
					</button>
				</div>
			</div>

			{/* Row 2: Project Server Lifecycle & Public Share Tunnel Strip */}
			{mode === "url" && workspaceCwd && (
				<div className="preview-project-strip">
					<div className="preview-server-controls">
						<span className={`preview-status-dot is-${previewState?.status ?? "idle"}`} aria-hidden="true" />
						<select
							className="preview-preset-select"
							value={selectedPreset}
							onChange={(e) => {
								const nextPreset = e.target.value;
								setSelectedPreset(nextPreset);
								if (serverRunning && nextPreset !== "custom") {
									void handleStartProject({ preset: nextPreset });
								}
							}}
							aria-label="预览启动方式"
						>
							<option value="auto">
								自动：{detection?.suggestedMode === "command" && detection.suggestedCommand
									? `${detection.framework} (${detection.suggestedCommand})`
									: `静态服务 (${detection?.entryFile ?? "index.html"})`}
							</option>
							{(detection?.htmlFiles ?? []).map((f) => (
								<option key={`html:${f}`} value={`html:${f}`}>
									静态热刷新：{f}
								</option>
							))}
							{previewState?.mode === "static" &&
								previewState.entryFile &&
								!(detection?.htmlFiles ?? []).includes(previewState.entryFile) && (
									<option key={`html:${previewState.entryFile}`} value={`html:${previewState.entryFile}`}>
										静态热刷新：{previewState.entryFile}
									</option>
								)}
							{(detection?.packageScripts ?? []).map((s) => (
								<option key={`cmd:${s.command}`} value={`cmd:${s.command}`}>
									脚本：{s.command}
								</option>
							))}
							<option value="custom">自定义启动命令…</option>
						</select>

						{selectedPreset === "custom" && (
							<input
								type="text"
								className="preview-custom-cmd"
								value={customCommand}
								onChange={(e) => setCustomCommand(e.target.value)}
								placeholder="如 yarn dev / python3 app.py"
								onKeyDown={(e) => {
									if (e.key === "Enter") void handleStartProject();
								}}
							/>
						)}

						{serverRunning || serverStarting ? (
							<button
								type="button"
								className="preview-action-chip danger"
								disabled={busyAction === "stop"}
								onClick={() => void handleStopProject()}
								title="停止当前本地预览服务（同时关闭公网隧道）"
							>
								<CircleStop size={11} />
								<span>{busyAction === "stop" ? "停止中…" : "停止"}</span>
							</button>
						) : (
							<button
								type="button"
								className="preview-action-chip primary"
								disabled={busyAction !== null}
								onClick={() => void handleStartProject()}
								title="在当前工作区一键启动本地预览服务"
							>
								<Play size={11} />
								<span>启动预览</span>
							</button>
						)}
					</div>

					<div className="preview-share-controls">
						<button
							type="button"
							className={`preview-action-chip${tunnelStatus === "running" ? " success" : ""}`}
							disabled={busyAction === "tunnel" || (!currentUrl && !previewState?.url)}
							onClick={() => void handleToggleTunnel()}
							title={
								tunnelStatus === "running"
									? "关闭公网临时隧道"
									: "为当前本地预览生成临时公网 HTTPS 链接（仅暴露本机预览端口，可随时关闭）"
							}
						>
							<Share2 size={11} />
							<span>
								{busyAction === "tunnel" || tunnelStatus === "starting"
									? "建链中…"
									: tunnelStatus === "running"
										? "停止分享"
										: "公网链接"}
							</span>
						</button>

						{runtimeErrors.length > 0 && (
							<button
								type="button"
								className={`preview-action-chip error-pill${runtimeErrorsOpen ? " active" : ""}`}
								onClick={() => setRuntimeErrorsOpen((v) => !v)}
								title="查看页面前端运行时报错并一键发给 AI 修复"
							>
								<AlertCircle size={11} />
								<span>报错 {runtimeErrors.length}</span>
							</button>
						)}

						<button
							type="button"
							className={`preview-action-chip${logsOpen ? " active" : ""}`}
							onClick={() => setLogsOpen((v) => !v)}
							title="展开/收起服务控制台日志"
						>
							<Terminal size={11} />
							<span>日志</span>
							{stderrLogs.length > 0 && <span className="preview-log-err-dot" aria-label="存在报错日志" />}
						</button>
					</div>
				</div>
			)}

			{/* Active Public Share URL Banner */}
			{publicUrl && (
				<div className="preview-public-banner">
					<span className="preview-public-dot" aria-hidden="true" />
					<span className="preview-public-label">公网在线预览</span>
					<a
						href={publicUrl}
						className="preview-public-link"
						onClick={(e) => {
							e.preventDefault();
							void desktopApi.openExternal(publicUrl);
						}}
						title={publicUrl}
					>
						{publicUrl}
					</a>
					<button type="button" className="preview-mini-btn" onClick={handleCopyShareUrl} title="复制公网链接">
						{copiedShare ? <Check size={11} /> : <Copy size={11} />}
						<span>{copiedShare ? "已复制" : "复制"}</span>
					</button>
					<button
						type="button"
						className="preview-mini-btn"
						onClick={() => void desktopApi.openExternal(publicUrl)}
						title="在浏览器中打开公网链接"
					>
						<ExternalLink size={11} />
					</button>
				</div>
			)}

			{/* Frontend Runtime Errors Strip / Drawer (sandbox or static preview) */}
			{runtimeErrors.length > 0 && (mode === "sandbox" || runtimeErrorsOpen) && (
				<div className="preview-runtime-errors-drawer" role="alert">
					<div className="preview-runtime-errors-head">
						<span className="preview-runtime-errors-title">
							<AlertCircle size={12} />
							<span>页面前端报错 ({runtimeErrors.length})</span>
						</span>
						<div className="preview-runtime-errors-actions">
							{onSendErrorToAi && (
								<button
									type="button"
									className="preview-mini-btn accent"
									onClick={handleSendRuntimeErrorsToAi}
								>
									<Sparkles size={11} />
									<span>把页面报错发给 AI 修</span>
								</button>
							)}
							<button
								type="button"
								className="preview-mini-btn"
								onClick={() => {
									setRuntimeErrors([]);
									setRuntimeErrorsOpen(false);
								}}
								title="清空前端报错"
							>
								清空
							</button>
							<button
								type="button"
								className="preview-mini-btn"
								onClick={() => setRuntimeErrorsOpen(false)}
								aria-label="收起报错面板"
							>
								<X size={11} />
							</button>
						</div>
					</div>
					<div className="preview-runtime-errors-list">
						{runtimeErrors.slice(-6).map((err) => (
							<div key={err.id} className="preview-runtime-error-item">
								<span className="preview-runtime-error-kind">{err.kind}</span>
								<span className="preview-runtime-error-msg">
									{err.message}
									{err.line ? ` (L${err.line}${err.col ? `:${err.col}` : ""})` : ""}
								</span>
							</div>
						))}
					</div>
				</div>
			)}

			{/* Error Banner */}
			{(actionError || previewState?.error || previewState?.tunnel?.error) && (
				<div className="preview-error-banner">
					<span>{actionError || previewState?.error || previewState?.tunnel?.error}</span>
					<button
						type="button"
						className="preview-mini-btn"
						onClick={() => setActionError(null)}
						aria-label="关闭错误提示"
					>
						<X size={11} />
					</button>
				</div>
			)}

			{/* Inspector Element Banner */}
			{pickedElement && (
				<div className="picked-element-banner">
					<span>
						已选元素: <code>{pickedElement.selector}</code>
						{pickedElement.text ? ` (${pickedElement.text})` : ""}
					</span>
					<button type="button" className="btn-clear-picked" onClick={() => setPickedElement(null)}>
						清除
					</button>
				</div>
			)}

			{/* Viewport / Empty Launcher */}
			<div className="live-preview-viewport-container">
				{mode === "url" && !currentUrl ? (
					<div className="preview-empty-launcher">
						<div className="preview-empty-icon">
							<Globe size={24} />
						</div>
						<h3>项目在线实时预览</h3>
						<p>
							{detection?.detectedKind === "node-dev"
								? `检测到 ${detection.framework} 项目（${detection.suggestedCommand}），一键启动即可在此分屏实时预览，并可生成临时公网 HTTPS 分享链接。`
								: detection?.detectedKind === "static-html"
									? `检测到静态页面 ${detection.entryFile}，内置零依赖本地服务并支持文件保存自动热刷新与元素拾取。`
									: "一键启动当前工作区的开发服务 / 静态页面，或在上方输入任意 http://localhost 端口地址。"}
						</p>
						<div className="preview-empty-actions">
							{workspaceCwd && (
								<button
									type="button"
									className="preview-launch-btn"
									disabled={busyAction === "start"}
									onClick={() => void handleStartProject()}
								>
									<Play size={13} />
									<span>{busyAction === "start" ? "正在启动…" : "一键启动实时预览"}</span>
								</button>
							)}
							{defaultHtml && (
								<button
									type="button"
									className="preview-secondary-btn"
									onClick={() => setMode("sandbox")}
								>
									<Sparkles size={13} />
									<span>打开会话 HTML 沙箱</span>
								</button>
							)}
						</div>
						{detectedLocalUrls.length > 0 && (
							<div className="preview-detected-urls">
								<span className="preview-detected-label">会话中提到的本地地址：</span>
								{detectedLocalUrls.map((u) => (
									<button
										key={u}
										type="button"
										className="preview-detected-chip"
										onClick={() => {
											setCurrentUrl(u);
											setInputUrl(u);
											setRefreshKey((k) => k + 1);
										}}
									>
										<Globe size={11} />
										<span>{u}</span>
									</button>
								))}
							</div>
						)}
					</div>
				) : (
					<div className="live-preview-viewport-frame" style={{ width: viewportWidth }}>
						{mode === "sandbox" ? (
							<iframe
								ref={iframeRef}
								key={`sandbox-${refreshKey}`}
								title="AetherOS Live Artifact Sandbox"
								srcDoc={sandboxDoc}
								sandbox="allow-scripts allow-modals"
								className="live-preview-iframe"
								style={dragging ? { pointerEvents: "none" } : undefined}
							/>
						) : (
							<iframe
								ref={iframeRef}
								key={`url-${currentUrl}-${refreshKey}`}
								title="AetherOS Live URL Webview"
								src={currentUrl}
								className="live-preview-iframe"
								style={dragging ? { pointerEvents: "none" } : undefined}
							/>
						)}
					</div>
				)}
			</div>

			{/* Collapsible Live Server Console Logs */}
			{logsOpen && (
				<div className="preview-console-drawer">
					<div className="preview-console-head">
						<span className="preview-console-title">
							<Terminal size={12} />
							<span>预览服务日志 ({previewState?.logs?.length ?? 0})</span>
						</span>
						<div className="preview-console-actions">
							{stderrLogs.length > 0 && onSendErrorToAi && (
								<button
									type="button"
									className="preview-mini-btn accent"
									onClick={() => {
										const tail = stderrLogs.slice(-12).map((l) => l.text).join("\n");
										onSendErrorToAi(`本地预览服务出现以下报错，请帮我排查并修复：\n\`\`\`\n${tail}\n\`\`\``);
									}}
								>
									<Sparkles size={11} />
									<span>把报错发给 AI 修</span>
								</button>
							)}
							<button type="button" className="preview-mini-btn" onClick={() => setLogsOpen(false)}>
								<X size={11} />
							</button>
						</div>
					</div>
					<div className="preview-console-body">
						{(previewState?.logs ?? []).length === 0 ? (
							<div className="preview-console-empty">暂无服务输出，点击「启动预览」查看实时日志。</div>
						) : (
							(previewState?.logs ?? []).map((entry, idx) => (
								<div key={`${entry.ts}-${idx}`} className={`preview-console-line is-${entry.stream}`}>
									{entry.text}
								</div>
							))
						)}
					</div>
				</div>
			)}
		</div>
	);
}
