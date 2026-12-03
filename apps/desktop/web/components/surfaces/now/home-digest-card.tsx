import { Bell, CalendarClock, Github, Mail } from "../../icons.tsx";
import type { HomeDigest, HomeDigestItem } from "../../../types.ts";

const KIND_ICONS = { mail: Mail, github: Github, calendar: CalendarClock } as const;

const KIND_LABELS: Record<HomeDigestItem["kind"], string> = {
	mail: "邮件",
	github: "GitHub",
	calendar: "日程",
};

export function elapsedShort(iso?: string): string {
	if (!iso) return "";
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return "";
	const minutes = Math.round((Date.now() - at) / 60_000);
	if (minutes < 1) return "刚刚";
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.round(hours / 24)} 天前`;
}

interface HomeDigestCardProps {
	digest: HomeDigest | null;
	loading: boolean;
	error?: string;
	onRefresh: () => void;
	onOpenUrl: (url: string) => void;
	onComposePrompt: (prompt: string) => void;
}

export function HomeDigestCard({ digest, loading, error, onRefresh, onOpenUrl, onComposePrompt }: HomeDigestCardProps) {
	const items = digest?.items ?? [];
	const unreadCount = digest?.unreadCount ?? 0;
	const errors = Object.entries(digest?.errors ?? {});
	const allFailed = !items.length && errors.length > 0;
	const rowClick = (item: HomeDigestItem) => {
		if (item.kind === "mail") {
			onComposePrompt(`帮我看一下这封邮件并总结要点：${item.title}${item.from ? `（来自 ${item.from}）` : ""}`);
			return;
		}
		if (item.url) onOpenUrl(item.url);
		else onComposePrompt(`帮我安排一下：${item.title}`);
	};
	return (
		<section className="now-card now-digest-section" aria-labelledby="now-digest-title">
			<div className="now-card-head">
				<h2 id="now-digest-title">
					<Bell size={14} />
					消息
					{unreadCount > 0 && <span className="now-count is-accent">{unreadCount}</span>}
				</h2>
				<button
					type="button"
					className="now-inline-icon"
					aria-label="刷新消息"
					title="刷新消息"
					disabled={loading}
					onClick={onRefresh}
				>
					<RefreshIcon spinning={loading} />
				</button>
			</div>

			{error && !items.length ? (
				<div className="now-empty-state">
					<p className="now-empty">消息暂不可用：{error}</p>
					<button type="button" className="now-link" onClick={onRefresh}>重试</button>
				</div>
			) : allFailed ? (
				<div className="now-empty-state">
					<p className="now-empty">{Object.values(digest?.errors ?? {})[0]}</p>
				</div>
			) : items.length > 0 ? (
				<ul className="now-digest-list">
					{items.slice(0, 8).map((item) => {
						const Icon = KIND_ICONS[item.kind] ?? Bell;
						const meta = [item.from ?? item.source, elapsedShort(item.at)].filter(Boolean).join(" · ");
						return (
							<li key={item.id} className="now-digest-row">
								<button
									type="button"
									className="now-digest-link"
									title={item.title}
									onClick={() => rowClick(item)}
								>
									<span className={`now-digest-icon${item.unread ? " is-unread" : ""}`}>
										<Icon size={12} />
									</span>
									<span className="now-digest-body">
										<span className="now-digest-title">
											{item.unread && <span className="now-digest-dot" aria-label="未读" />}
											{item.title}
										</span>
										<span className="now-digest-meta">
											{KIND_LABELS[item.kind]} · {meta}
										</span>
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			) : (
				<p className="now-empty now-digest-empty">
					{loading ? "正在拉取邮件、GitHub 通知与日程…" : "暂无新消息；已连接的服务有新内容时会出现在这里。"}
				</p>
			)}

			{items.length > 0 && errors.length > 0 && (
				<p className="now-digest-warn">部分来源未取到：{errors.map(([name]) => name).join("、")}</p>
			)}
		</section>
	);
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
	return (
		<svg
			width="11"
			height="11"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2.4"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={spinning ? "spin" : undefined}
			aria-hidden
		>
			<path d="M21 12a9 9 0 1 1-2.64-6.36" />
			<polyline points="21 3 21 9 15 9" />
		</svg>
	);
}
