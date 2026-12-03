import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../../../../../api";
import type { AppAuthState, AppCatalogEntry } from "../../../../../types";
import { AlertCircle, CheckCircle2, LogIn, RefreshCw, Shield, X } from "../../../../icons";

const STATE_LABELS: Record<AppAuthState, string> = {
	unconfigured: "未授权",
	authorizing: "等待浏览器授权",
	connected: "已连接",
	expired: "令牌过期",
	error: "授权失败",
};

const CATEGORY_LABELS: Record<AppCatalogEntry["category"], string> = {
	mail: "邮箱",
	productivity: "协作 / 效率",
	developer: "研发",
};

type SecretDraft = { clientId: string; clientSecret: string };

/**
 * 应用授权：每家应用要么走 OAuth（浏览器授权 + 回环回调），要么填邮箱授权码。
 * 授权成功后 daemon 会把该应用挂成一个普通 MCP 入口，Agent 直接可用。
 */
export function AppAuthSection() {
	const [apps, setApps] = useState<AppCatalogEntry[]>([]);
	const [redirectUri, setRedirectUri] = useState<string>("");
	const [pendingUrls, setPendingUrls] = useState<Record<string, string>>({});
	const [openFailures, setOpenFailures] = useState<Record<string, string>>({});
	/** Remote MCP apps waiting for the browser consent to come back. */
	const [awaiting, setAwaiting] = useState<Record<string, true>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [openAppId, setOpenAppId] = useState<string | null>(null);
	const [drafts, setDrafts] = useState<Record<string, SecretDraft>>({});
	const [mailbox, setMailbox] = useState<Record<string, { account: string; authCode: string }>>({});
	const [tokenDrafts, setTokenDrafts] = useState<Record<string, string>>({});
	const pollRef = useRef<number | undefined>(undefined);

	const load = useCallback(async () => {
		try {
			const result = await desktopApi.listAppCatalog();
			setApps(result.apps);
			if (result.redirectUri) setRedirectUri(result.redirectUri);
			setError(null);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	}, []);

	useEffect(() => {
		void load();
		return () => {
			if (pollRef.current !== undefined) window.clearInterval(pollRef.current);
		};
	}, [load]);

	// The settings header reload button dispatches this event; without a listener the
	// app list kept showing stale authorization states.
	useEffect(() => {
		const onReload = () => void load();
		window.addEventListener("aether:refresh-settings", onReload);
		return () => window.removeEventListener("aether:refresh-settings", onReload);
	}, [load]);

	const pendingIds = useMemo(() => apps.filter((app) => app.state === "authorizing").map((app) => app.id), [apps]);

	useEffect(() => {
		if (!pendingIds.length) {
			if (pollRef.current !== undefined) window.clearInterval(pollRef.current);
			pollRef.current = undefined;
			return;
		}
		if (pollRef.current !== undefined) return;
		pollRef.current = window.setInterval(() => {
			void (async () => {
				let settled = false;
				for (const appId of pendingIds) {
					try {
						const status = await desktopApi.appAuthorizationStatus(appId);
						if (status.state !== "authorizing") settled = true;
					} catch { /* keep polling */ }
				}
				if (settled) void load();
			})();
		}, 2000);
	}, [pendingIds, load]);

	const run = useCallback(async (action: () => Promise<{ apps: AppCatalogEntry[] } | unknown>) => {
		setBusy(true);
		setError(null);
		try {
			const result = await action();
			if (result && typeof result === "object" && "apps" in result) setApps((result as { apps: AppCatalogEntry[] }).apps);
			else await load();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}, [load]);

	const authorize = (app: AppCatalogEntry) => {
		const draft = drafts[app.id];
		void run(async () => {
			if (!app.hasCredentials && app.kind === "oauth") {
				if (!draft?.clientId?.trim()) throw new Error(`请先填写 ${app.name} 的 OAuth Client ID`);
				await desktopApi.saveAppCredentials(app.id, draft.clientId.trim(), draft.clientSecret?.trim() || undefined);
			}
			await desktopApi.authorizeApp(app.id);
			return { apps: await desktopApi.listAppCatalog().then((rows) => rows.apps) };
		});
	};

	const connectRemote = (app: AppCatalogEntry) => {
		void run(async () => {
			const started = await desktopApi.connectRemoteApp(app.id);
			// Keep the consent URL visible: if the browser never opened, the user can retry or copy it.
			if (started.status === "redirect") setAwaiting((prev) => ({ ...prev, [app.id]: true }));
			if (started.authorizeUrl) setPendingUrls((prev) => ({ ...prev, [app.id]: String(started.authorizeUrl) }));
			else setPendingUrls((prev) => ({ ...prev, [app.id]: "" }));
			setOpenFailures((prev) => ({
				...prev,
				[app.id]: started.opened === false ? (started.openError ?? "系统没有打开浏览器") : "",
			}));
			return desktopApi.listAppCatalog();
		});
	};

	const saveToken = (app: AppCatalogEntry) => {
		void run(() => desktopApi.saveAppToken(app.id, (tokenDrafts[app.id] ?? "").trim()));
	};

	const saveMailbox = (app: AppCatalogEntry) => {
		const draft = mailbox[app.id] ?? { account: "", authCode: "" };
		void run(() => desktopApi.saveAppMailbox(app.id, draft.account.trim(), draft.authCode.trim()));
	};

	// Consent happens in the browser: poll until the app flips to connected, then stop.
	useEffect(() => {
		const waitingIds = Object.keys(awaiting);
		if (!waitingIds.length) return;
		const timer = window.setInterval(() => void load(), 3000);
		return () => window.clearInterval(timer);
	}, [awaiting, load]);

	useEffect(() => {
		if (!Object.keys(awaiting).length) return;
		const settled = Object.keys(awaiting).filter((appId) => apps.some((app) => app.id === appId && app.state === "connected"));
		if (!settled.length) return;
		setAwaiting((prev) => {
			const next = { ...prev };
			for (const appId of settled) delete next[appId];
			return next;
		});
	}, [apps, awaiting]);

	const grouped = useMemo(() => {
		const order: Array<AppCatalogEntry["category"]> = ["mail", "productivity", "developer"];
		return order
			.map((category) => ({ category, rows: apps.filter((app) => app.category === category) }))
			.filter((group) => group.rows.length > 0);
	}, [apps]);

	return (
		<div
			style={{
				border: "1px solid var(--border-subtle)",
				borderRadius: 12,
				padding: "14px 16px",
				background: "var(--bg-base)",
				display: "flex",
				flexDirection: "column",
				gap: 14,
			}}
		>
			<div className="settings-section-card-header" style={{ padding: 0 }}>
				<div className="settings-section-card-header-left">
					<div className="settings-section-card-icon">
						<Shield size={18} />
					</div>
					<div className="settings-section-card-title">
						<h3>应用授权</h3>
						<span>
							Gmail / Outlook / Notion / Slack / GitHub / 飞书 与国内邮箱，授权一次即可作为 MCP 入口给 Agent 调用
							{redirectUri ? `（OAuth 回调地址：${redirectUri}，请登记到各平台应用里）` : ""}
						</span>
					</div>
				</div>
				<div style={{ display: "flex", gap: 8 }}>
					<button type="button" className="button secondary" disabled={busy} onClick={() => void load()}>
						<RefreshCw size={14} className={busy ? "spin" : ""} />刷新
					</button>
				</div>
			</div>
			<div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
				{error && (
					<div className="settings-inline-error" role="alert" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12.5 }}>
						<AlertCircle size={14} />
						<span>{error}</span>
					</div>
				)}
				{grouped.map((group) => (
					<div key={group.category} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						<strong style={{ fontSize: 11, letterSpacing: 0.4, color: "var(--text-secondary)", textTransform: "uppercase" }}>
							{CATEGORY_LABELS[group.category]}
						</strong>
						{group.rows.map((app) => {
							const draft = drafts[app.id] ?? { clientId: "", clientSecret: "" };
							const mailDraft = mailbox[app.id] ?? { account: "", authCode: "" };
							const open = openAppId === app.id;
							return (
								<div
									key={app.id}
									style={{
										border: "1px solid var(--border-subtle)",
										borderRadius: 10,
										padding: "12px 14px",
										display: "flex",
										flexDirection: "column",
										gap: 10,
										background: "var(--bg-muted)",
									}}
								>
									<div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
										<strong style={{ fontSize: 13 }}>{app.name}</strong>
										<span
											style={{
												fontSize: 11,
												padding: "2px 8px",
												borderRadius: 999,
												border: "1px solid var(--border-subtle)",
												color: app.state === "connected" ? "var(--accent)" : "var(--text-secondary)",
											}}
										>
											{app.state === "connected" ? <CheckCircle2 size={11} style={{ verticalAlign: -1, marginRight: 4 }} /> : null}
											{STATE_LABELS[app.state]}
										</span>
										<span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
											{app.via === "mcp-oauth" ? "远程 MCP 授权" : app.via === "token" ? "访问令牌" : app.via === "oauth" ? "OAuth 授权" : app.via === "imap" ? "IMAP 授权码" : app.authMode === "dcr" ? "远程 MCP 授权" : app.kind === "token" ? "访问令牌" : app.kind === "oauth" ? "OAuth 授权" : "邮箱授权码"}
											{app.account ? ` · ${app.account}` : ""}
											{app.mountedName ? ` · MCP: ${app.mountedName}` : app.mount ? ` · MCP: ${app.mount === "stdio-mail" ? `${app.id}-mail` : app.id}` : ""}
										</span>
										<div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
											{!app.available ? (
												<span style={{ fontSize: 11, color: "var(--text-secondary)", alignSelf: "center" }}>暂无适配器</span>
											) : app.authMode === "dcr" ? (
												<button type="button" className="button primary" disabled={busy} onClick={() => connectRemote(app)}>
													<LogIn size={13} />
													{app.state === "connected" ? "重新授权" : "一键接入并授权"}
												</button>
											) : (
												<button type="button" className="button secondary" onClick={() => setOpenAppId(open ? null : app.id)}>
													{open ? <X size={13} /> : <LogIn size={13} />}
													{open ? "收起" : app.kind === "token" ? "填写令牌" : app.kind === "oauth" ? "配置 / 授权" : "填写授权码"}
												</button>
											)}
											{app.state === "connected" && (
												<button type="button" className="button secondary" disabled={busy} onClick={() => void run(() => desktopApi.disconnectApp(app.id))}>
													断开
												</button>
											)}
										</div>
									</div>
									{app.accountHint && (
										<span style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>{app.accountHint}</span>
									)}
									{pendingUrls[app.id] && (
										<div style={{ fontSize: 11, color: "var(--text-secondary)", display: "flex", flexDirection: "column", gap: 4 }}>
											<span>
												{openFailures[app.id]
													? `没能自动打开浏览器（${openFailures[app.id]}），点下面的按钮重试，或复制链接：`
													: "授权页已尝试在浏览器打开；没看到页面就用下面的链接："}
											</span>
											<div style={{ display: "flex", gap: 8, alignItems: "center" }}>
												<button
													type="button"
													className="button secondary"
													style={{ padding: "3px 8px", fontSize: 11 }}
													onClick={() => void desktopApi.openExternalUrl(pendingUrls[app.id]).catch(() => undefined)}
												>
													在浏览器打开
												</button>
											</div>
											<code style={{ fontSize: 11, wordBreak: "break-all", background: "var(--bg-muted)", padding: "6px 8px", borderRadius: 6, userSelect: "all" }}>
												{pendingUrls[app.id]}
											</code>
										</div>
									)}
									{app.scopes.length > 0 && (
										<span style={{ fontSize: 11, color: "var(--text-secondary)", lineHeight: 1.5 }}>
											权限范围：{app.scopes.map((scope) => scope.split("/").pop()).join(" · ")}
										</span>
									)}
									{open && app.available && app.kind === "oauth" && (
										<div style={{ display: "grid", gap: 8 }}>
											<input
												aria-label={`${app.name} Client ID`}
												placeholder="OAuth Client ID"
												value={draft.clientId}
												onChange={(event) => setDrafts((prev) => ({ ...prev, [app.id]: { ...draft, clientId: event.target.value } }))}
												style={{ padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--bg-base)", fontSize: 12.5 }}
											/>
											<input
												aria-label={`${app.name} Client Secret`}
												placeholder="OAuth Client Secret（可留空，使用 PKCE）"
												value={draft.clientSecret}
												onChange={(event) => setDrafts((prev) => ({ ...prev, [app.id]: { ...draft, clientSecret: event.target.value } }))}
												style={{ padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--bg-base)", fontSize: 12.5 }}
											/>
											<button type="button" className="button primary" disabled={busy} onClick={() => authorize(app)} style={{ justifySelf: "start" }}>
												<LogIn size={13} />保存并授权
											</button>
										</div>
									)}
									{open && app.available && app.kind === "token" && (
										<div style={{ display: "grid", gap: 8 }}>
											<input
												aria-label={`${app.name} 访问令牌`}
												placeholder={app.id === "github" ? "ghp_… 或 github_pat_…（repo 权限）" : "访问令牌"}
												type="password"
												value={tokenDrafts[app.id] ?? ""}
												onChange={(event) => setTokenDrafts((prev) => ({ ...prev, [app.id]: event.target.value }))}
												style={{ padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--bg-base)", fontSize: 12.5 }}
											/>
											<button type="button" className="button primary" disabled={busy} onClick={() => saveToken(app)} style={{ justifySelf: "start" }}>
												<CheckCircle2 size={13} />保存并接入
											</button>
										</div>
									)}
									{open && app.available && app.kind === "password" && (
										<div style={{ display: "grid", gap: 8 }}>
											<input
												aria-label={`${app.name} 账号`}
												placeholder="邮箱账号，例如 name@qq.com"
												value={mailDraft.account}
												onChange={(event) => setMailbox((prev) => ({ ...prev, [app.id]: { ...mailDraft, account: event.target.value } }))}
												style={{ padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--bg-base)", fontSize: 12.5 }}
											/>
											<input
												aria-label={`${app.name} 授权码`}
												placeholder="客户端授权码"
												type="password"
												value={mailDraft.authCode}
												onChange={(event) => setMailbox((prev) => ({ ...prev, [app.id]: { ...mailDraft, authCode: event.target.value } }))}
												style={{ padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--bg-base)", fontSize: 12.5 }}
											/>
											<button type="button" className="button primary" disabled={busy} onClick={() => saveMailbox(app)} style={{ justifySelf: "start" }}>
												<CheckCircle2 size={13} />保存并启用
											</button>
										</div>
									)}
								</div>
							);
						})}
					</div>
				))}
			</div>
		</div>
	);
}
