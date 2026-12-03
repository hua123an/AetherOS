import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export interface MacWindowBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface MacRawForegroundInspection {
	appName: string;
	bundleId?: string;
	pid?: number;
	axTrusted: boolean;
	windowId?: number;
	windowTitle: string;
	windowSubrole?: string;
	windowBounds?: MacWindowBounds;
	windowCount?: number;
	isFullscreen?: boolean;
	isSecureField?: boolean;
	documentPath?: string;
	focusedRole?: string;
	focusedSubrole?: string;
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

const SECRET_TOKEN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b|\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,}\b/g;
const PASSWORD_LINE_RE = /^(\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*)\S+/gim;
const SENSITIVE_FIELD_RE = /(?:password|passwd|passcode|pin\b|cvv|cvc|secret|api.?key|private.?key|access.?token|密码|口令|密钥|支付密码|银行卡|身份证)/i;
const SENSITIVE_APP_RE = /\b(1password|keychain|bitwarden|keepass|lastpass|dashlane|passwords|loginwindow|securityagent|system settings|system preferences)\b|钥匙串|系统设置|密码/i;
const TERMINAL_BUNDLE_RE = /(?:com\.apple\.Terminal|com\.googlecode\.iterm2|dev\.warp\.Warp|com\.mitchellh\.ghostty|org\.alacritty|net\.kovidgoyal\.kitty|com\.github\.wez\.wezterm|co\.zeit\.hyper)/i;
const TERMINAL_NAME_RE = /^(?:Terminal|终端|iTerm2|iTerm|Warp|Ghostty|Alacritty|kitty|WezTerm|Hyper)$/i;
const SHELL_COMM_RE = /^(?:-?(?:zsh|bash|fish|sh|csh|tcsh|ksh|nu|pwsh|login|tmux|screen|sshd|sudo))$/i;

export function redactInspectorText(raw: unknown, maxChars: number): string {
	if (typeof raw !== "string") return "";
	const cleaned = raw
		.replace(SECRET_TOKEN_RE, "[REDACTED_SECRET]")
		.replace(PASSWORD_LINE_RE, "$1[REDACTED]")
		.replace(/((?:^|\s)(?:[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[A-Z0-9_]*|--?[pu])(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s]+)/g, "$1[REDACTED]")
		.replace(/(authorization\s*[:=]\s*)(?:Bearer\s+|Basic\s+)?[^\s"\']+/gi, "$1[REDACTED]")
		.replace(/((?:--?|\b)(?:password|passwd|token|api[-_]?key|secret|authorization|access[-_]?token)(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s]+)/gi, "$1[REDACTED]")
		.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
		.replace(/\r\n/g, "\n")
		.replace(/\u0000/g, "")
		.trim();
	if (!cleaned) return "";
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

export function normalizeAxDocumentPath(raw?: string): string | undefined {
	if (!raw || typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/^file:\/\//i.test(trimmed)) {
		try {
			const url = new URL(trimmed);
			const decoded = decodeURIComponent(url.pathname);
			return decoded.startsWith("/") ? decoded : undefined;
		} catch {
			return undefined;
		}
	}
	return trimmed.startsWith("/") ? trimmed : undefined;
}

export function isTerminalApp(appName?: string, bundleId?: string): boolean {
	if (bundleId && TERMINAL_BUNDLE_RE.test(bundleId)) return true;
	if (appName && TERMINAL_NAME_RE.test(appName.trim())) return true;
	return false;
}

/**
 * Parse `ps -eo pid=,ppid=,stat=,args=` output to find the active foreground non-shell command
 * running inside a terminal app PID (and the shell PID to query its active working directory).
 */
export function parseTerminalProcessTree(
	psStdout: string,
	terminalPid: number,
): { command?: string; targetPid?: number; shellPid?: number; status?: "busy" | "idle" } {
	if (!psStdout || !Number.isFinite(terminalPid) || terminalPid <= 1) return {};
	type ProcRow = { pid: number; ppid: number; stat: string; args: string; comm: string };
	const byParent = new Map<number, ProcRow[]>();
	for (const line of psStdout.split(/\r?\n/)) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
		if (!m) continue;
		const pid = Number.parseInt(m[1]!, 10);
		const ppid = Number.parseInt(m[2]!, 10);
		const stat = m[3]!;
		const args = m[4]!.trim();
		if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !args) continue;
		const firstToken = args.split(/\s+/)[0] ?? "";
		const comm = basename(firstToken).replace(/^-/, "");
		const arr = byParent.get(ppid) ?? [];
		arr.push({ pid, ppid, stat, args, comm });
		byParent.set(ppid, arr);
	}

	// BFS descendants of terminalPid
	const descendants: ProcRow[] = [];
	const queue: number[] = [terminalPid];
	const visited = new Set<number>([terminalPid]);
	while (queue.length > 0 && descendants.length < 120) {
		const cur = queue.shift()!;
		for (const child of byParent.get(cur) ?? []) {
			if (visited.has(child.pid)) continue;
			visited.add(child.pid);
			descendants.push(child);
			queue.push(child.pid);
		}
	}
	if (descendants.length === 0) return {};

	// STAT '+' identifies a foreground process group per TTY, not the selected tab.
	// Without a selected-TTY identifier, multiple shell trees are ambiguous.
	const shells = descendants.filter((p) => SHELL_COMM_RE.test(p.comm) && !/^(?:login|sudo|sshd)$/.test(p.comm));
	if (shells.length !== 1) return {};
	const shell = shells[0]!;
	const foreground = descendants.filter((p) => p.stat.includes("+") && !SHELL_COMM_RE.test(p.comm) && !/[TZ]/.test(p.stat));
	if (foreground.length > 1) return {};
	const chosen = foreground[0];
	if (!chosen && !shell.stat.includes("+")) return {};

	const cleanCommand = chosen
		? redactInspectorText(
			chosen.args
				.replace(/^\/(?:usr|opt|System|Applications)[^\s]*\/([^\s/]+)/, "$1")
				.replace(/\s+/g, " "),
			120,
		)
		: undefined;

	return {
		status: chosen ? "busy" : "idle",
		...(cleanCommand ? { command: cleanCommand } : {}),
		...(chosen ? { targetPid: chosen.pid } : {}),
		...(shell ? { shellPid: shell.pid } : {}),
	};
}

export function parseLsofCwdOutput(stdout: string): string | undefined {
	if (!stdout) return undefined;
	for (const line of stdout.split(/\r?\n/)) {
		if (line.startsWith("n/")) {
			const dir = line.slice(1).trim();
			if (dir && dir !== "/") return dir;
		}
	}
	return undefined;
}

const APP_OBSERVER_SWIFT = `import Foundation
import AppKit
import CoreGraphics
import ApplicationServices

func axAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
  var value: AnyObject?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  if err == .success { return value }
  return nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
  if let s = axAttr(el, attr) as? String {
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
  }
  return nil
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
  if let n = axAttr(el, attr) as? NSNumber { return n.boolValue }
  return nil
}

func axInt(_ el: AXUIElement, _ attr: String) -> Int? {
  if let n = axAttr(el, attr) as? NSNumber { return n.intValue }
  return nil
}

func axPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
  guard let raw = axAttr(el, attr), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  if AXValueGetValue(raw as! AXValue, .cgPoint, &pt) { return pt }
  return nil
}

func axSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
  guard let raw = axAttr(el, attr), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var sz = CGSize.zero
  if AXValueGetValue(raw as! AXValue, .cgSize, &sz) { return sz }
  return nil
}

func axRange(_ el: AXUIElement, _ attr: String) -> CFRange? {
  guard let raw = axAttr(el, attr), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var r = CFRange(location: 0, length: 0)
  if AXValueGetValue(raw as! AXValue, .cfRange, &r) { return r }
  return nil
}

func isSensitiveApp(_ name: String, _ bundleId: String) -> Bool {
  let hay = (name + " " + bundleId).lowercased()
  let needles = ["1password", "keychain", "bitwarden", "keepass", "lastpass", "dashlane", "com.apple.passwords", "loginwindow", "securityagent", "systempreferences", "system settings", "钥匙串", "系统设置"]
  return needles.contains { hay.contains($0) }
}

func isSensitiveLabel(_ text: String) -> Bool {
  let hay = text.lowercased()
  let needles = ["password", "passwd", "passcode", "cvv", "cvc", "secret", "api key", "apikey", "token", "密码", "口令", "密钥"]
  return needles.contains { hay.contains($0) }
}

func clampStr(_ s: String, _ maxLen: Int) -> String {
  if s.count <= maxLen { return s }
  return String(s.prefix(maxLen))
}

func snippetAround(_ text: String, cursor: Int?, maxLen: Int) -> String {
  if text.count <= maxLen { return text }
  let chars = Array(text)
  let center = max(0, min(chars.count, cursor ?? chars.count))
  let half = maxLen / 2
  let start = max(0, min(chars.count - maxLen, center - half))
  let end = min(chars.count, start + maxLen)
  return String(chars[start..<end])
}

var result: [String: Any] = [:]
let trusted = AXIsProcessTrusted()
result["axTrusted"] = trusted

guard let front = NSWorkspace.shared.frontmostApplication else {
  let data = try! JSONSerialization.data(withJSONObject: result)
  print(String(data: data, encoding: .utf8) ?? "{}")
  exit(0)
}

let appName = front.localizedName ?? ""
let bundleId = front.bundleIdentifier ?? ""
let pid = front.processIdentifier
result["appName"] = appName
if !bundleId.isEmpty { result["bundleId"] = bundleId }
result["pid"] = Int(pid)

// 1. Fast CoreGraphics onscreen window lookup (zero-cost bounds, windowId, layer, count)
let cgList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
var matchedWins: [[String: Any]] = []
for w in cgList {
  let ownerPid = (w[kCGWindowOwnerPID as String] as? Int32) ?? -1
  if ownerPid != pid { continue }
  let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
  if layer < 0 || layer > 25 { continue }
  if let bounds = w[kCGWindowBounds as String] as? [String: Any] {
    let bw = (bounds["Width"] as? Double) ?? 0
    let bh = (bounds["Height"] as? Double) ?? 0
    if bw < 60 || bh < 40 { continue }
  }
  matchedWins.append(w)
}
result["windowCount"] = matchedWins.count
if let primary = matchedWins.first {
  if let wid = primary[kCGWindowNumber as String] as? Int { result["windowId"] = wid }
  if let cgTitle = primary[kCGWindowName as String] as? String, !cgTitle.isEmpty {
    result["windowTitle"] = clampStr(cgTitle, 240)
  }
  if let b = primary[kCGWindowBounds as String] as? [String: Any] {
    let bx = Int((b["X"] as? Double) ?? 0)
    let by = Int((b["Y"] as? Double) ?? 0)
    let bw = Int((b["Width"] as? Double) ?? 0)
    let bh = Int((b["Height"] as? Double) ?? 0)
    result["windowBounds"] = ["x": bx, "y": by, "width": bw, "height": bh]
    if let scr = NSScreen.screens.first(where: { abs(Int($0.frame.width) - bw) <= 4 && abs(Int($0.frame.height) - bh) <= 4 }) {
      let _ = scr
      result["isFullscreen"] = true
    }
  }
}

let sensitiveApp = isSensitiveApp(appName, bundleId)
if !trusted || sensitiveApp {
  let data = try! JSONSerialization.data(withJSONObject: result)
  print(String(data: data, encoding: .utf8) ?? "{}")
  exit(0)
}

// 2. Bounded Accessibility (AXUIElement) deep state inspection
let appEl = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(appEl, 0.08)
let deadline = CFAbsoluteTimeGetCurrent() + 0.04

var focusedWin: AXUIElement? = nil
if let w = axAttr(appEl, kAXFocusedWindowAttribute) {
  focusedWin = (w as! AXUIElement)
} else if let w = axAttr(appEl, kAXMainWindowAttribute) {
  focusedWin = (w as! AXUIElement)
} else if let wins = axAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], let first = wins.first {
  focusedWin = first
}

if let win = focusedWin {
  // CoreGraphics primary ordering does not identify the AX focused window.
  result.removeValue(forKey: "windowId")
  result.removeValue(forKey: "windowBounds")
  if let title = axString(win, kAXTitleAttribute) {
    result["windowTitle"] = clampStr(title, 240)
  }
  if let subrole = axString(win, kAXSubroleAttribute) {
    result["windowSubrole"] = subrole
  }
  if let doc = axString(win, kAXDocumentAttribute) {
    result["documentPath"] = clampStr(doc, 500)
  }
  if let fs = axBool(win, "AXFullScreen") {
    result["isFullscreen"] = fs
  }
  if let pt = axPoint(win, kAXPositionAttribute), let sz = axSize(win, kAXSizeAttribute), sz.width >= 60, sz.height >= 40 {
    result["windowBounds"] = ["x": Int(pt.x), "y": Int(pt.y), "width": Int(sz.width), "height": Int(sz.height)]
  }
}

// Focused UI element (active editor, text box, web area, search bar, selection)
if let focusRaw = axAttr(appEl, kAXFocusedUIElementAttribute) {
  let focusEl = (focusRaw as! AXUIElement)
  let role = axString(focusEl, kAXRoleAttribute) ?? ""
  let subrole = axString(focusEl, kAXSubroleAttribute) ?? ""
  if !role.isEmpty { result["focusedRole"] = role }
  if !subrole.isEmpty { result["focusedSubrole"] = subrole }
  let labelParts = [
    axString(focusEl, kAXTitleAttribute),
    axString(focusEl, kAXDescriptionAttribute),
    axString(focusEl, kAXPlaceholderValueAttribute)
  ].compactMap { $0 }.filter { !$0.isEmpty }
  let focusedLabel = labelParts.first ?? ""
  if !focusedLabel.isEmpty { result["focusedLabel"] = clampStr(focusedLabel, 90) }

  let isSecure = role == "AXSecureTextField" || subrole == "AXSecureTextField" || isSensitiveLabel(focusedLabel)
  result["isSecureField"] = isSecure

  if !isSecure {
    if let sel = axString(focusEl, kAXSelectedTextAttribute), sel.count >= 2 {
      result["selectedText"] = clampStr(sel, 1400)
    }
    var cursorLoc: Int? = nil
    if let range = axRange(focusEl, kAXSelectedTextRangeAttribute) {
      cursorLoc = range.location
      result["cursorOffset"] = range.location
    }
    if let numChars = axInt(focusEl, kAXNumberOfCharactersAttribute) {
      result["focusedTextLength"] = numChars
    }
    let textInputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
    if textInputRoles.contains(role), let val = axString(focusEl, kAXValueAttribute) {
      if result["focusedTextLength"] == nil { result["focusedTextLength"] = val.count }
      result["focusedValueSnippet"] = snippetAround(val, cursor: cursorLoc, maxLen: 320)
    }
  }
}

// Shallow bounded BFS inside focused window for sheets/dialogs + visible headings
if result["isSecureField"] as? Bool != true, let win = focusedWin, CFAbsoluteTimeGetCurrent() < deadline {
  var modalTexts: [String] = []
  var headings: [String] = []
  var seenHeadings = Set<String>()

  let winSub = (result["windowSubrole"] as? String) ?? ""
  let winIsModal = (axBool(win, kAXModalAttribute) == true) || winSub == "AXDialog" || winSub == "AXSystemDialog" || winSub == "AXSheet"

  var queue: [(AXUIElement, Int, Bool)] = [(win, 0, winIsModal)]
  var visitedCount = 0

  while !queue.isEmpty && visitedCount < 42 && CFAbsoluteTimeGetCurrent() < deadline {
    let (node, depth, inModal) = queue.removeFirst()
    visitedCount += 1
    let role = axString(node, kAXRoleAttribute) ?? ""
    let subrole = axString(node, kAXSubroleAttribute) ?? ""
    let labels = [axString(node, kAXTitleAttribute), axString(node, kAXDescriptionAttribute), axString(node, kAXPlaceholderValueAttribute)].compactMap { $0 }
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" || labels.contains(where: isSensitiveLabel) { continue }
    let nodeInModal = inModal || role == "AXSheet" || subrole == "AXDialog" || subrole == "AXSystemDialog" || subrole == "AXSheet"

    if nodeInModal {
      if role == "AXStaticText" || role == "AXHeading" {
        if let txt = axString(node, kAXValueAttribute) ?? axString(node, kAXTitleAttribute) ?? axString(node, kAXDescriptionAttribute),
           txt.count >= 2, !modalTexts.contains(txt) {
          modalTexts.append(clampStr(txt, 140))
        }
      }
    } else if headings.count < 4 {
      if role == "AXHeading" || (role == "AXStaticText" && depth <= 3) {
        if let txt = axString(node, kAXTitleAttribute) ?? axString(node, kAXValueAttribute),
           txt.count >= 2 && txt.count <= 80 && !seenHeadings.contains(txt) {
          seenHeadings.insert(txt)
          headings.append(txt)
        }
      } else if role == "AXRadioButton" && subrole == "AXTabButton" && (axInt(node, kAXValueAttribute) == 1) {
        if let txt = axString(node, kAXTitleAttribute), txt.count >= 2 && txt.count <= 60 && !seenHeadings.contains(txt) {
          seenHeadings.insert(txt)
          headings.append(txt)
        }
      }
    }

    if depth < 4, let children = axAttr(node, kAXChildrenAttribute) as? [AXUIElement] {
      for child in children.prefix(12) {
        queue.append((child, depth + 1, nodeInModal))
      }
    }
  }

  if !modalTexts.isEmpty {
    result["modalAlertText"] = clampStr(modalTexts.prefix(4).joined(separator: " | "), 380)
  }
  if !headings.isEmpty {
    result["visibleHeadings"] = headings
  }
}

let out = try! JSONSerialization.data(withJSONObject: result)
print(String(data: out, encoding: .utf8) ?? "{}")
`;

export function createMacAppInspector(cacheDir: string) {
	const binDir = join(cacheDir, "bin");
	const binPath = join(binDir, "aether-app-observer-v2");
	const srcPath = join(binDir, "aether-app-observer-v2.swift");
	let compilePromise: Promise<string | null> | null = null;
	let lastCompileFailAt = 0;
	const COMPILE_RETRY_BACKOFF_MS = 60_000;

	async function ensureCompiled(): Promise<string | null> {
		if (process.platform !== "darwin") return null;
		if (existsSync(binPath)) return binPath;
		if (lastCompileFailAt > 0 && Date.now() - lastCompileFailAt < COMPILE_RETRY_BACKOFF_MS) {
			return null;
		}
		if (compilePromise) return compilePromise;
		compilePromise = (async () => {
			const tmpBin = `${binPath}.tmp.${randomUUID().slice(0, 8)}`;
			try {
				await mkdir(binDir, { recursive: true, mode: 0o700 });
				await writeFile(srcPath, APP_OBSERVER_SWIFT, { encoding: "utf8", mode: 0o600 });
				await execFile("/usr/bin/swiftc", ["-O", srcPath, "-o", tmpBin], {
					timeout: 35_000,
					maxBuffer: 512 * 1024,
				});
				await rename(tmpBin, binPath);
				lastCompileFailAt = 0;
				return existsSync(binPath) ? binPath : null;
			} catch {
				lastCompileFailAt = Date.now();
				await unlink(tmpBin).catch(() => undefined);
				return null;
			} finally {
				compilePromise = null;
			}
		})();
		return compilePromise;
	}

	async function probeTerminalState(terminalPid: number): Promise<{ terminalCommand?: string; terminalCwd?: string; terminalProbeStatus?: "busy" | "idle" }> {
		try {
			const { stdout } = await execFile("/bin/ps", ["-eo", "pid=,ppid=,stat=,args="], {
				encoding: "utf8",
				timeout: 650,
				maxBuffer: 512 * 1024,
			});
			const parsed = parseTerminalProcessTree(stdout, terminalPid);
			let terminalCwd: string | undefined;
			const cwdPid = parsed.targetPid ?? parsed.shellPid;
			if (cwdPid) {
				try {
					const lsofOut = await execFile("/usr/sbin/lsof", ["-a", "-d", "cwd", "-Fn", "-p", String(cwdPid)], {
						encoding: "utf8",
						timeout: 550,
						maxBuffer: 64 * 1024,
					});
					terminalCwd = parseLsofCwdOutput(lsofOut.stdout);
				} catch {
					// lsof cwd lookup is best-effort
				}
			}
			return {
				...(parsed.status ? { terminalProbeStatus: parsed.status } : {}),
				...(parsed.command ? { terminalCommand: parsed.command } : {}),
				...(terminalCwd ? { terminalCwd } : {}),
			};
		} catch {
			return {};
		}
	}

	return {
		warmUp(): void {
			void ensureCompiled();
		},
		async inspect(): Promise<MacRawForegroundInspection | null> {
			if (process.platform !== "darwin") return null;
			const exe = await ensureCompiled();
			if (!exe) return null;
			try {
				const { stdout } = await execFile(exe, [], {
					encoding: "utf8",
					timeout: 1_200,
					maxBuffer: 256 * 1024,
				});
				const trimmed = stdout.trim();
				if (!trimmed) return null;
				const raw = JSON.parse(trimmed) as Record<string, unknown>;
				const appName = typeof raw.appName === "string" ? raw.appName.trim() : "";
				const bundleId = typeof raw.bundleId === "string" && raw.bundleId.trim() ? raw.bundleId.trim() : undefined;
				const pid = typeof raw.pid === "number" && Number.isFinite(raw.pid) ? Math.trunc(raw.pid) : undefined;
				const windowTitle = redactInspectorText(raw.windowTitle, 220);
				const isSecureField = raw.isSecureField === true;
				const focusedLabel = redactInspectorText(raw.focusedLabel, 90) || undefined;
				const sensitive =
					isSecureField
					|| SENSITIVE_APP_RE.test(appName)
					|| (bundleId ? SENSITIVE_APP_RE.test(bundleId) : false)
					|| (focusedLabel ? SENSITIVE_FIELD_RE.test(focusedLabel) : false);

				const rawBounds = raw.windowBounds && typeof raw.windowBounds === "object"
					? (raw.windowBounds as Record<string, unknown>)
					: undefined;
				const windowBounds: MacWindowBounds | undefined =
					rawBounds
					&& typeof rawBounds.x === "number"
					&& typeof rawBounds.y === "number"
					&& typeof rawBounds.width === "number"
					&& typeof rawBounds.height === "number"
					&& rawBounds.width >= 60
					&& rawBounds.height >= 40
						? {
								x: Math.round(rawBounds.x),
								y: Math.round(rawBounds.y),
								width: Math.round(rawBounds.width),
								height: Math.round(rawBounds.height),
							}
						: undefined;

				const documentPath = normalizeAxDocumentPath(typeof raw.documentPath === "string" ? raw.documentPath : undefined);
				const selectedText = sensitive ? undefined : (redactInspectorText(raw.selectedText, 1200) || undefined);
				const focusedValueSnippet = sensitive ? undefined : (redactInspectorText(raw.focusedValueSnippet, 320) || undefined);
				const modalAlertText = sensitive ? undefined : (redactInspectorText(raw.modalAlertText, 380) || undefined);
				const visibleHeadings = sensitive || !Array.isArray(raw.visibleHeadings)
					? undefined
					: raw.visibleHeadings
						.map((h) => redactInspectorText(h, 80))
						.filter(Boolean)
						.slice(0, 4);

				let terminalProbeStatus: "busy" | "idle" | undefined;
				let terminalCommand: string | undefined;
				let terminalCwd: string | undefined;
				if (raw.axTrusted === true && !sensitive && pid && isTerminalApp(appName, bundleId)) {
					const term = await probeTerminalState(pid);
					terminalCommand = term.terminalCommand;
					terminalProbeStatus = term.terminalProbeStatus;
					terminalCwd = term.terminalCwd;
				}

				return {
					appName,
					...(bundleId ? { bundleId } : {}),
					...(pid ? { pid } : {}),
					axTrusted: raw.axTrusted === true,
					...(typeof raw.windowId === "number" ? { windowId: Math.trunc(raw.windowId) } : {}),
					windowTitle,
					...(typeof raw.windowSubrole === "string" && raw.windowSubrole ? { windowSubrole: raw.windowSubrole } : {}),
					...(windowBounds ? { windowBounds } : {}),
					...(typeof raw.windowCount === "number" ? { windowCount: Math.trunc(raw.windowCount) } : {}),
					...(raw.isFullscreen === true ? { isFullscreen: true } : {}),
					...(isSecureField ? { isSecureField: true } : {}),
					...(documentPath ? { documentPath } : {}),
					...(typeof raw.focusedRole === "string" && raw.focusedRole ? { focusedRole: raw.focusedRole } : {}),
					...(typeof raw.focusedSubrole === "string" && raw.focusedSubrole ? { focusedSubrole: raw.focusedSubrole } : {}),
					...(focusedLabel ? { focusedLabel } : {}),
					...(selectedText ? { selectedText } : {}),
					...(focusedValueSnippet ? { focusedValueSnippet } : {}),
					...(typeof raw.focusedTextLength === "number" ? { focusedTextLength: Math.trunc(raw.focusedTextLength) } : {}),
					...(typeof raw.cursorOffset === "number" ? { cursorOffset: Math.trunc(raw.cursorOffset) } : {}),
					...(modalAlertText ? { modalAlertText } : {}),
					...(visibleHeadings && visibleHeadings.length > 0 ? { visibleHeadings } : {}),
					...(terminalProbeStatus ? { terminalProbeStatus } : {}),
					...(terminalCommand ? { terminalCommand } : {}),
					...(terminalCwd ? { terminalCwd } : {}),
				};
			} catch {
				return null;
			}
		},
	};
}
