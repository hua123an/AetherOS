import { type FC, type ReactNode, useCallback, useEffect, useState } from "react";
import { desktopApi } from "../../../../../api";
import { desktopCapabilities } from "../../../../../lib/platform";
import { normalizeHttpProxy } from "../../../../../lib/frontend-fixes";
import { Check, RefreshCw } from "../../../../icons";
import type { AppSettings } from "../../../../../lib/app-types";
import { useTheme, THEME_PRESETS, type ThemeMode } from "../../../../../lib/theme-manager";

interface GeneralTabProps {
	instanceId?: string;
	onReload?: () => Promise<void>;
}

function SettingRow({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
	return <div className="setting-item-row">
		<div className="setting-item-meta"><strong>{title}</strong>{description && <span>{description}</span>}</div>
		<div className="setting-item-control">{children}</div>
	</div>;
}

function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
	return <label className="modern-switch">
		<input type="checkbox" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
		<span className="modern-slider" />
	</label>;
}

export const GeneralTab: FC<GeneralTabProps> = () => {
	const { mode: themeMode, flavor: themeFlavor, effectiveMode, setMode: setThemeMode, setTheme } = useTheme();
	const [settings, setSettings] = useState<AppSettings>({});
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveToast, setSaveToast] = useState<string | null>(null);
	const [autoCompact, setAutoCompact] = useState(true);
	const [reserveTokens, setReserveTokens] = useState(16384);
	const [autoMemory, setAutoMemory] = useState(true);
	const [desktopNotifications, setDesktopNotifications] = useState(true);
	const [notificationThresholdSec, setNotificationThresholdSec] = useState(5);
	const [httpProxy, setHttpProxy] = useState("");

	const loadSettings = useCallback(async () => {
		setLoading(true);
		try {
			const s = await desktopApi.getAppSettings();
			setSettings(s);
			if (s.autoCompact !== undefined) setAutoCompact(Boolean(s.autoCompact));
			if (s.reserveTokens) setReserveTokens(s.reserveTokens);
			if (s.autoMemory !== undefined) setAutoMemory(Boolean(s.autoMemory));
			if (s.desktopNotifications !== undefined) setDesktopNotifications(Boolean(s.desktopNotifications));
			if (s.notificationThresholdSec) setNotificationThresholdSec(s.notificationThresholdSec);
			setHttpProxy(normalizeHttpProxy(s.httpProxy));
		} catch (err) {
			console.error("Failed to load settings", err);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => { void loadSettings(); }, [loadSettings]);

	const handleSave = async (overrides: Partial<AppSettings>) => {
		setSaving(true);
		try {
			// Preserve unrelated settings and unsaved proxy edits when a switch changes.
			const payload: AppSettings = { ...settings, ...overrides };
			await desktopApi.updateAppSettings(payload);
			setSettings(payload);
			setSaveToast("设置已保存");
			setTimeout(() => setSaveToast(null), 2500);
			window.dispatchEvent(new Event("openpi:app-settings-changed"));
		} catch (err) {
			setSaveToast(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSaving(false);
		}
	};

	if (loading) return <div className="product-empty"><RefreshCw size={24} className="spin" /><strong>加载设置中…</strong></div>;

	return (
		<div className="settings-scroll-wrapper settings-general">
			<div className="settings-view-header"><h2>常规</h2></div>
			{saveToast && <div className="settings-save-notice" role="status"><Check size={14} /><span>{saveToast}</span></div>}

			<section className="settings-section-card" aria-label="外观">
				<div className="settings-section-card-header"><div className="settings-section-card-title"><h3>外观</h3></div></div>
				<div className="settings-section-card-body">
					<SettingRow title="显示模式">
						<div className="segmented-pill-group" role="group" aria-label="显示模式">
							{([{ id: "system", label: "跟随系统" }, { id: "light", label: "浅色" }, { id: "dark", label: "深色" }] as { id: ThemeMode; label: string }[]).map((item) =>
								<button key={item.id} type="button" className={`segmented-pill-btn ${themeMode === item.id ? "active" : ""}`} aria-pressed={themeMode === item.id} onClick={() => setThemeMode(item.id)}>{item.label}</button>
							)}
						</div>
					</SettingRow>
					<details className="settings-disclosure settings-theme-picker">
						<summary>主题配色<span className="settings-summary-value">{THEME_PRESETS.find((p) => p.id === themeFlavor)?.name.split(" (")[0]}</span></summary>
						<div className="settings-disclosure-content">
							{(["light", "dark"] as const).map((mode) => <div key={mode} className="settings-palette-group">
								<span className="settings-field-label">{mode === "light" ? "浅色" : "深色"}</span>
								<div className="settings-palette-grid">{THEME_PRESETS.filter((p) => p.mode === mode).map((preset) =>
									<button key={preset.id} type="button" className="settings-palette-option" aria-pressed={effectiveMode === mode && themeFlavor === preset.id} onClick={() => setTheme({ mode: preset.mode, flavor: preset.id })}>
										<span className="settings-palette-swatch" style={{ background: preset.swatches.bg, borderColor: preset.swatches.accent }}><span style={{ background: preset.swatches.accent }} /></span>
										{preset.name.split(" (")[0]}
									</button>
								)}</div>
							</div>)}
						</div>
					</details>
				</div>
			</section>

			<section className="settings-section-card" aria-label="会话与通知">
				<div className="settings-section-card-header"><div className="settings-section-card-title"><h3>会话与通知</h3></div></div>
				<div className="settings-section-card-body">
					<SettingRow title="自动压缩长会话" description="接近上下文上限时总结历史，保留后续对话空间。">
						<Toggle label="自动压缩长会话" checked={autoCompact} disabled={saving} onChange={(value) => { setAutoCompact(value); void handleSave({ autoCompact: value }); }} />
					</SettingRow>
					<SettingRow title="自动记忆" description="提取偏好和重要背景，供后续会话使用。">
						<Toggle label="自动记忆" checked={autoMemory} disabled={saving} onChange={(value) => { setAutoMemory(value); void handleSave({ autoMemory: value }); }} />
					</SettingRow>
					<SettingRow title="任务完成通知" description={desktopCapabilities.desktopNotifications ? "后台任务完成时发送桌面通知。" : "当前平台暂不支持桌面通知。"}>
						<Toggle label="任务完成通知" checked={desktopCapabilities.desktopNotifications && desktopNotifications} disabled={saving || !desktopCapabilities.desktopNotifications} onChange={(value) => { setDesktopNotifications(value); void handleSave({ desktopNotifications: value }); }} />
					</SettingRow>
					{desktopCapabilities.desktopNotifications && desktopNotifications && <SettingRow title="仅通知超过此时长的任务">
						<select aria-label="通知时长阈值" value={notificationThresholdSec} disabled={saving} onChange={(e) => { const value = Number(e.target.value); setNotificationThresholdSec(value); void handleSave({ notificationThresholdSec: value }); }}>
							{[3, 5, 10, 30].map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒{seconds === 5 ? "（默认）" : ""}</option>)}
						</select>
					</SettingRow>}
				</div>
			</section>

			<details className="settings-section-card settings-disclosure" data-testid="general-advanced">
				<summary>高级设置<span className="settings-summary-value">上下文配额 · 网络代理</span></summary>
				<div className="settings-section-card-body">
					<SettingRow title="上下文预留配额" description="为模型输出与系统提示预留的 token 数。">
						<select aria-label="上下文预留配额" value={reserveTokens} disabled={saving} onChange={(e) => { const value = Number(e.target.value); setReserveTokens(value); void handleSave({ reserveTokens: value }); }}>
							{[8192, 16384, 32768, 65536].map((tokens) => <option key={tokens} value={tokens}>{tokens / 1024}K{tokens === 16384 ? "（推荐）" : ""}</option>)}
						</select>
					</SettingRow>
					<div className="settings-proxy-field">
						<label htmlFor="settings-http-proxy">网络代理</label>
						<p>用于模型接口与扩展市场；留空则直连。支持 HTTP / SOCKS。</p>
						<div className="settings-proxy-control">
							<input id="settings-http-proxy" type="text" placeholder="http://127.0.0.1:7890" value={httpProxy} onChange={(e) => setHttpProxy(e.target.value)} />
							<button type="button" className="button primary" disabled={saving} onClick={() => void handleSave({ httpProxy: httpProxy.trim() })}>{saving ? "保存中…" : "保存代理"}</button>
						</div>
					</div>
				</div>
			</details>
		</div>
	);
};
