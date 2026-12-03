export interface JevConfirmationRequest {
	requestId: string;
	sessionId: string;
	toolName: string;
	prompt: string;
	reasons: string[];
	arguments: unknown;
	riskScore: number;
	expiresAt: number;
	allowRemember?: boolean;
}

function formatArguments(value: unknown): string {
	try { return JSON.stringify(value ?? {}, null, 2) ?? "{}"; }
	catch { return String(value); }
}

export function JevConfirmationCard({ request, busy, now, onRespond }: {
	request: JevConfirmationRequest;
	busy: boolean;
	now: number;
	onRespond(approved: boolean, remember?: boolean): void;
}) {
	const args = formatArguments(request.arguments);
	const expired = request.expiresAt <= now;
	return <section className="jev-confirmation-card" role="alertdialog" aria-modal="false" aria-labelledby={`jev-title-${request.requestId}`}>
		<div className="jev-confirmation-heading">
			<strong id={`jev-title-${request.requestId}`}>Jev 安全确认</strong>
			<span>剩余 {Math.max(0, Math.ceil((request.expiresAt - now) / 1000))} 秒</span>
		</div>
		<p>{request.prompt}</p>
		<p><strong>工具：</strong>{request.toolName} · <strong>风险：</strong>{request.riskScore.toFixed(2)}</p>
		{request.reasons.length > 0 && <ul>{request.reasons.map((reason, index) => <li key={`${request.requestId}-${index}`}>{reason}</li>)}</ul>}
		<details><summary>查看本次操作参数</summary><pre>{args.length > 4000 ? `${args.slice(0, 4000)}\n…（已截断）` : args}</pre></details>
		<p>{request.allowRemember === false ? "此操作涉及磁盘、系统或项目外数据，需要本次明确确认。" : "长期允许按工具和发起操作的工作区保存，重启后继续生效。"}</p>
		<div className="jev-confirmation-actions">
			<button type="button" disabled={busy} onClick={() => onRespond(false)}>拒绝</button>
			<button type="button" className="primary" disabled={busy || expired} onClick={() => onRespond(true)}>允许这一次</button>
			{request.allowRemember !== false && <button type="button" disabled={busy || expired} onClick={() => onRespond(true, true)}>以后都允许此工具</button>}
		</div>
	</section>;
}
