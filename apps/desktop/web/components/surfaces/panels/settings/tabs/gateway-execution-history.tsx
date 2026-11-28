import type { CapabilitySecurityRecords, GatewayExecutionHistoryRecord } from "../../../../../api";

const statusLabels: Record<GatewayExecutionHistoryRecord["status"], string> = {
	running: "执行中", succeeded: "已完成", failed: "执行失败", cancelled: "已取消", interrupted: "已中断，待核验",
};

function relatedActions(mandateId: string | null, records: CapabilitySecurityRecords | null) {
	if (!mandateId || !records) return [];
	const mandateIds = new Set([mandateId]);
	const pending = [mandateId];
	while (pending.length) {
		const parentId = pending.pop();
		for (const mandate of records.mandates) {
			if (mandate.parentMandateId === parentId && !mandateIds.has(mandate.id)) {
				mandateIds.add(mandate.id);
				pending.push(mandate.id);
			}
		}
	}
	return records.actions.filter((action) => mandateIds.has(action.mandateId));
}

export function GatewayExecutionHistoryPanel({ executions, records, error }: {
	executions: GatewayExecutionHistoryRecord[];
	records: CapabilitySecurityRecords | null;
	error: string | null;
}) {
	return <section className="settings-section-card" aria-label="网关执行记录">
		<div className="settings-section-card-header"><h3>网关执行记录</h3></div>
		<div className="settings-section-card-body" style={{ display: "grid", gap: 10 }}>
			{error ? <p role="alert">{error}</p> : executions.length === 0 ? <p>暂无网关执行记录。</p> : executions.map((execution) => {
				const actions = relatedActions(execution.mandateId, records);
				return <details key={execution.id} style={{ border: "1px solid var(--border-subtle)", borderRadius: 8, padding: 12, overflowWrap: "anywhere" }}>
					<summary style={{ cursor: "pointer" }}>
						<strong>{statusLabels[execution.status]}</strong> · {new Date(execution.createdAt).toLocaleString()} · {execution.id}
					</summary>
					{execution.status === "interrupted" && <p role="status">执行期间发生重启。核对下面的动作结果和工作区变化，再决定是否发起新的执行。</p>}
					<dl>
						<dt>工作区</dt><dd>{execution.workspaceRoot ?? "未关联工作区"}</dd>
						<dt>会话</dt><dd>{execution.sessionId ?? "独立执行"}</dd>
						<dt>授权记录</dt><dd>{execution.mandateId ?? "未关联授权记录"}</dd>
					</dl>
					{execution.result && <pre style={{ whiteSpace: "pre-wrap", maxHeight: 280, overflow: "auto" }}>{execution.result.message}</pre>}
					{execution.mandateId && <div>
						<strong>关联的最近动作</strong>
						{actions.length === 0 ? <p>最近动作列表中没有关联记录，请核对工作区和完整执行日志。</p> : <ul>{actions.map((action) => <li key={action.id}>
							<strong>{action.action}</strong> · {action.state}<br />{action.resource}<br />{action.decisionReason}
						</li>)}</ul>}
					</div>}
				</details>;
			})}
		</div>
	</section>;
}
