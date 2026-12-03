import { useEffect, useState } from "react";
import {
	Activity,
	ChevronDown,
	ChevronUp,
	Cpu,
	Download,
	HardDrive,
	RefreshCw,
	Zap,
} from "../../icons.tsx";
import { desktopApi, type WorldLiveSnapshot } from "../../../api.ts";

interface WorldStateCardProps {
	onFillPrompt: (prompt: string) => void;
}

const SOURCE_LABELS: Record<string, string> = {
	"system-memory-sensor": "内存传感器",
	"system-disk-sensor": "磁盘传感器",
	"system-battery-sensor": "电源传感器",
	"macos-app-sensor": "前台应用",
	"downloads-sensor": "下载目录",
	"workspace-sensor": "工作区",
	"system-memory-tool": "内存工具",
};

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
	if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}

function formatRssMb(rssMb: number): string {
	if (rssMb >= 1024) return `${(rssMb / 1024).toFixed(1)} GB`;
	return `${Math.round(rssMb)} MB`;
}

function formatRelativeTime(iso?: string): string {
	if (!iso) return "—";
	const deltaMs = Math.max(0, Date.now() - Date.parse(iso));
	if (!Number.isFinite(deltaMs)) return "—";
	const sec = Math.floor(deltaMs / 1000);
	if (sec < 60) return "刚刚";
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min} 分钟前`;
	const hours = Math.floor(min / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.floor(hours / 24)} 天前`;
}

export function WorldStateCard({ onFillPrompt }: WorldStateCardProps) {
	const [snapshot, setSnapshot] = useState<WorldLiveSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [error, setError] = useState<string>();

	const loadSnapshot = async (refresh = false) => {
		setLoading(true);
		setError(undefined);
		try {
			const next = await desktopApi.getWorldLiveSnapshot({ refresh, limit: 8 });
			if (next && typeof next === "object") setSnapshot(next);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		let active = true;
		const run = async () => {
			if (!active) return;
			await loadSnapshot(false);
		};
		void run();
		const timer = setInterval(() => {
			if (active) void loadSnapshot(false);
		}, 30_000);
		return () => {
			active = false;
			clearInterval(timer);
		};
	}, []);

	const memory = snapshot?.memory ?? null;
	const disk = snapshot?.disk ?? null;
	const battery = snapshot?.battery ?? null;
	const frontmost = snapshot?.frontmostApp ?? null;
	const downloads = snapshot?.recentDownloads ?? null;
	const topProc = memory?.topProcesses?.[0];
	const latestDownload = downloads?.files?.[0];

	const memFreePct = memory ? Math.round(memory.freePercent) : null;
	const memUsedPct = memFreePct === null ? 0 : Math.max(0, Math.min(100, 100 - memFreePct));
	const memWarn = memFreePct !== null && memFreePct < 20;
	const diskWarn = disk !== null && disk.usedPercent >= 88;
	const totalMemGb = memory ? Math.round(memory.totalBytes / 1024 ** 3) : null;

	const batteryText = battery
		? battery.percent !== null
			? `${battery.percent}% · ${battery.charging ? "充电中" : battery.powerSource === "ac" ? "接通电源" : "使用电池"}`
			: battery.powerSource === "ac"
				? "接通电源"
				: "电源已连接"
		: "等待采样";

	const handleDiagnoseMemory = () => {
		const procHint = memory?.topProcesses?.length
			? `（当前占用最高：${memory.topProcesses.slice(0, 3).map((p) => `${p.name} ${formatRssMb(p.rssMb)}`).join("、")}）`
			: "";
		onFillPrompt(
			`帮我诊断当前 macOS 内存压力${procHint}，分析哪些应用或缓存可以安全释放，先给出清理方案等我确认再执行。`,
		);
	};

	return (
		<section className="now-card now-world-card" aria-labelledby="now-world-title">
			<div className="now-card-head">
				<h2 id="now-world-title">
					<Activity size={14} />
					世界状态
					{snapshot && snapshot.entityCount > 0 && (
						<span className="now-world-count">{snapshot.entityCount} 实体</span>
					)}
				</h2>
				<div className="now-world-controls">
					<button
						type="button"
						className="now-link"
						onClick={() => setExpanded((prev) => !prev)}
						aria-expanded={expanded}
					>
						{expanded ? "收起详情" : "观测详情"}
						{expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
					</button>
					<button
						type="button"
						className="now-inline-icon"
						aria-label="刷新世界状态"
						title="立即重新采样系统感知"
						disabled={loading}
						onClick={() => void loadSnapshot(true)}
					>
						<RefreshCw size={11} className={loading ? "spin" : undefined} />
					</button>
				</div>
			</div>

			{error && !snapshot ? (
				<p className="now-empty now-world-empty">世界状态暂不可用：{error}</p>
			) : (
				<>
					<div className="now-world-grid">
						{/* Tile 1: Memory */}
						<div className={`now-world-tile${memWarn ? " is-warn" : ""}`}>
							<div className="now-world-tile-head">
								<span className="now-world-tile-label">
									<Cpu size={12} />
									系统内存
								</span>
								<button
									type="button"
									className="now-world-action"
									onClick={handleDiagnoseMemory}
								>
									诊断
								</button>
							</div>
							<div className="now-world-tile-value">
								{memFreePct !== null ? `可用 ${memFreePct}%` : loading ? "采样中…" : "—"}
								{totalMemGb ? <em>{totalMemGb} GB</em> : null}
							</div>
							<div className="now-world-bar" aria-hidden="true">
								<span
									className={memWarn ? "is-warn" : undefined}
									style={{ width: `${memUsedPct}%` }}
								/>
							</div>
							<div className="now-world-tile-sub" title={topProc ? `${topProc.name} (${formatRssMb(topProc.rssMb)})` : undefined}>
								{topProc ? `最高：${topProc.name} · ${formatRssMb(topProc.rssMb)}` : "实时监测中"}
							</div>
						</div>

						{/* Tile 2: Disk */}
						<div className={`now-world-tile${diskWarn ? " is-warn" : ""}`}>
							<div className="now-world-tile-head">
								<span className="now-world-tile-label">
									<HardDrive size={12} />
									磁盘空间
								</span>
								{disk && <span className="now-world-meta">{disk.usedPercent}%</span>}
							</div>
							<div className="now-world-tile-value">
								{disk ? `余 ${disk.availableGb} GB` : loading ? "采样中…" : "—"}
								{disk ? <em>/ {disk.totalGb} GB</em> : null}
							</div>
							<div className="now-world-bar" aria-hidden="true">
								<span
									className={diskWarn ? "is-warn" : undefined}
									style={{ width: `${disk?.usedPercent ?? 0}%` }}
								/>
							</div>
							<div className="now-world-tile-sub">
								{disk ? `挂载 ${disk.mountPoint}` : "等待采样"}
							</div>
						</div>

						{/* Tile 3: Active App & Power */}
						<div className="now-world-tile">
							<div className="now-world-tile-head">
								<span className="now-world-tile-label">
									<Zap size={12} />
									当前环境
								</span>
								{frontmost && (
									<span className="now-world-meta">{formatRelativeTime(frontmost.observedAt)}</span>
								)}
							</div>
							<div className="now-world-tile-value" title={frontmost?.appName}>
								{frontmost?.appName || (loading ? "采样中…" : "macOS")}
							</div>
							<div className="now-world-tile-sub">{batteryText}</div>
						</div>

						{/* Tile 4: Recent Downloads */}
						<div className="now-world-tile">
							<div className="now-world-tile-head">
								<span className="now-world-tile-label">
									<Download size={12} />
									最近下载
								</span>
								{latestDownload && (
									<button
										type="button"
										className="now-world-action"
										onClick={() =>
											onFillPrompt(`帮我查看并整理刚下载的文件：${latestDownload.path}`)
										}
									>
										问助理
									</button>
								)}
							</div>
							<div className="now-world-tile-value" title={latestDownload?.name}>
								{latestDownload ? latestDownload.name : loading ? "扫描中…" : "暂无新文件"}
							</div>
							<div className="now-world-tile-sub">
								{latestDownload
									? `${formatBytes(latestDownload.sizeBytes)} · ${formatRelativeTime(latestDownload.modifiedAt)}`
									: "监听 ~/Downloads"}
							</div>
						</div>
					</div>

					{expanded && snapshot && (
						<div className="now-world-drawer">
							<div className="now-world-drawer-col">
								<div className="now-world-drawer-title">内存占用 Top 进程</div>
								{memory?.topProcesses?.length ? (
									<ul className="now-world-list">
										{memory.topProcesses.map((proc) => (
											<li key={`${proc.name}-${proc.pid}`}>
												<span className="now-world-list-name" title={proc.name}>
													{proc.name}
													{proc.processCount > 1 ? <em> ×{proc.processCount}</em> : null}
												</span>
												<span className="now-world-list-val">{formatRssMb(proc.rssMb)}</span>
											</li>
										))}
									</ul>
								) : (
									<p className="now-empty">暂无进程数据</p>
								)}

								{downloads?.files && downloads.files.length > 0 && (
									<>
										<div className="now-world-drawer-title now-world-drawer-title-spaced">
											下载目录最近文件
										</div>
										<ul className="now-world-list">
											{downloads.files.slice(0, 4).map((file) => (
												<li key={file.path}>
													<button
														type="button"
														className="now-world-file-btn"
														title={file.path}
														onClick={() =>
															onFillPrompt(`帮我查看这个文件的内容并总结重点：${file.path}`)
														}
													>
														<span className="now-world-list-name">{file.name}</span>
														<span className="now-world-list-val">
															{formatBytes(file.sizeBytes)}
														</span>
													</button>
												</li>
											))}
										</ul>
									</>
								)}
							</div>

							<div className="now-world-drawer-col">
								<div className="now-world-drawer-title">World Model 观测证据流</div>
								{snapshot.recentObservations.length > 0 ? (
									<ul className="now-world-list">
										{snapshot.recentObservations.slice(0, 6).map((obs) => (
											<li key={obs.id} title={`${obs.source} · ${obs.authorizationScope}`}>
												<span className="now-world-list-name">
													<span className="now-world-source-tag">
														{SOURCE_LABELS[obs.source] ?? obs.source}
													</span>
													{obs.displayName}
												</span>
												<span className="now-world-list-val">
													{formatRelativeTime(obs.observedAt)}
												</span>
											</li>
										))}
									</ul>
								) : (
									<p className="now-empty">暂无观测记录</p>
								)}
							</div>
						</div>
					)}
				</>
			)}
		</section>
	);
}
