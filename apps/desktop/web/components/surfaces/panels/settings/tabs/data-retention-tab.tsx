import { type FC, type FormEvent, useCallback, useEffect, useState } from "react";
import { desktopApi, type WorldRetentionPolicy } from "../../../../../api";
import { AlertCircle, Database, Plus, RefreshCw, Trash } from "../../../../icons";

const DAY_MS = 24 * 60 * 60 * 1000;

function retentionLabel(retentionMs: number): string {
	if (retentionMs === 0) return "由用户手动删除";
	const days = retentionMs / DAY_MS;
	return Number.isInteger(days) ? `${days} 天` : `${Math.round(retentionMs / (60 * 60 * 1000))} 小时`;
}

export const DataRetentionTab: FC = () => {
	const [policies, setPolicies] = useState<WorldRetentionPolicy[]>([]);
	const [entityType, setEntityType] = useState("*");
	const [authorizationScope, setAuthorizationScope] = useState("*");
	const [retentionDays, setRetentionDays] = useState("90");
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<string>();

	const loadPolicies = useCallback(async () => {
		setLoading(true);
		setError(undefined);
		try {
			setPolicies(await desktopApi.listWorldRetentionPolicies());
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => { void loadPolicies(); }, [loadPolicies]);

	const savePolicy = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const days = Number(retentionDays);
		if (!Number.isFinite(days) || days < 0 || days > 3650) {
			setError("保留天数必须在 0 到 3650 之间；0 表示不按策略自动过期。");
			return;
		}
		setSaving(true);
		setError(undefined);
		setNotice(undefined);
		try {
			await desktopApi.upsertWorldRetentionPolicy({
				entityType: entityType.trim() || "*",
				authorizationScope: authorizationScope.trim() || "*",
				retentionMs: Math.trunc(days * DAY_MS),
			});
			setNotice("保留策略已保存；更短的期限已同步应用到现有记录。");
			await loadPolicies();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setSaving(false);
		}
	};

	const removePolicy = async (policy: WorldRetentionPolicy) => {
		setSaving(true);
		setError(undefined);
		setNotice(undefined);
		try {
			const result = await desktopApi.deleteWorldRetentionPolicy(policy.entityType, policy.authorizationScope);
			if (!result.deleted) throw new Error("策略已不存在，请刷新列表。");
			setNotice("策略已删除；后续记录将使用更宽泛的匹配策略。已有记录的到期时间不会延长。");
			await loadPolicies();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="settings-tab-pane">
			<div className="settings-view-header"><h2>World Model 数据保留</h2></div>
			<p style={{ color: "var(--text-secondary)", lineHeight: 1.6 }}>
				按实体类型与授权范围设置 Observation 的保留期限。精确规则优先于范围族规则，范围族优先于全局规则；新策略缩短期限时也会收紧已有记录。
			</p>
			{error && <div role="alert" className="settings-save-notice" style={{ color: "var(--danger)" }}><AlertCircle size={14} />{error}</div>}
			{notice && <div role="status" className="settings-save-notice"><Database size={14} />{notice}</div>}

			<section className="settings-section-card" aria-label="保留策略">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon" style={{ color: "var(--accent)" }}><Database size={18} /></div>
						<div className="settings-section-card-title"><h3>策略列表</h3><span>授权范围支持精确值、全局 * 或形如 workspace:* 的范围族。</span></div>
					</div>
					<button type="button" className="icon-button quiet" aria-label="刷新保留策略" disabled={loading || saving} onClick={() => void loadPolicies()}><RefreshCw size={14} className={loading ? "spin" : ""} /></button>
				</div>
				<div className="settings-section-card-body" style={{ display: "grid", gap: 10 }}>
					{loading ? <div className="product-empty"><RefreshCw size={18} className="spin" /><span>正在读取策略…</span></div>
						: policies.length === 0 ? <p style={{ color: "var(--text-muted)" }}>暂无策略。创建策略前，daemon 使用 90 天默认保留期。</p>
							: policies.map((policy) => (
								<div key={`${policy.entityType}:${policy.authorizationScope}`} style={{ display: "grid", gridTemplateColumns: "minmax(100px, 0.8fr) minmax(160px, 1.4fr) minmax(90px, 0.7fr) auto", alignItems: "center", gap: 12, padding: "10px 12px", border: "1px solid var(--border-subtle)", borderRadius: 8 }}>
									<code>{policy.entityType}</code><code style={{ overflowWrap: "anywhere" }}>{policy.authorizationScope}</code><span>{retentionLabel(policy.retentionMs)}</span>
									<button type="button" className="icon-button quiet" aria-label={`删除 ${policy.entityType} / ${policy.authorizationScope} 策略`} title={policy.entityType === "*" && policy.authorizationScope === "*" ? "默认策略不可删除，但可以修改" : "删除策略"} disabled={saving || (policy.entityType === "*" && policy.authorizationScope === "*")} onClick={() => void removePolicy(policy)}><Trash size={14} /></button>
								</div>
							))}
				</div>
			</section>

			<section className="settings-section-card" aria-label="新增或更新策略">
				<div className="settings-section-card-header"><div className="settings-section-card-title"><h3>新增或更新策略</h3><span>相同实体类型和授权范围会更新现有规则。</span></div></div>
				<form className="settings-section-card-body" onSubmit={(event) => void savePolicy(event)} style={{ display: "grid", gap: 12 }}>
					<label className="setting-item-row"><span className="setting-item-meta"><strong>实体类型</strong><small>* 匹配所有类型，例如 workspace、repository。</small></span><input aria-label="保留策略实体类型" value={entityType} maxLength={100} onChange={(event) => setEntityType(event.target.value)} /></label>
					<label className="setting-item-row"><span className="setting-item-meta"><strong>授权范围</strong><small>* 匹配所有范围；也可用 workspace:* 匹配该范围族。</small></span><input aria-label="保留策略授权范围" value={authorizationScope} maxLength={1000} onChange={(event) => setAuthorizationScope(event.target.value)} /></label>
					<label className="setting-item-row"><span className="setting-item-meta"><strong>保留天数</strong><small>0 表示只在 observation 自带到期时间时清理。</small></span><input aria-label="保留天数" type="number" min={0} max={3650} step={1} value={retentionDays} onChange={(event) => setRetentionDays(event.target.value)} /></label>
					<div style={{ display: "flex", justifyContent: "flex-end" }}><button type="submit" className="button primary" disabled={saving}><Plus size={14} />{saving ? "保存中…" : "保存策略"}</button></div>
				</form>
			</section>
		</div>
	);
};
